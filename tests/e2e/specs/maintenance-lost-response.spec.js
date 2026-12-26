import { test, expect } from "@playwright/test";

import { apiAs } from "../helpers/api.js";
import { resetBackend } from "../helpers/backend.js";
import { hold } from "../helpers/hold.js";
import { loginAsAdmin } from "../helpers/login.js";
import { breakListReads, expectNotSaid, loseWriteResponse } from "../helpers/lost-response.js";

// 每條都要從種子資料的那一筆開始，前一條改過的內容不能留下來
test.beforeEach(resetBackend);

// 後端存好了、回應卻在路上斷掉：畫面不知道有沒有存成功，就不能說失敗，也不能留著舊清單。
// 說失敗會讓人再新增一次，變成兩筆；留著舊清單，再按編輯會把舊內容寫回去。

const DEVICE = "CH-01"; // 維護頁預設選的那台，demo 重灌後校驗與維護各有一筆
const OTHER = "CH-02";
const MAYBE_SAVED = "可能已經存好";
const RETRY_FIRST = "請先按「重試」";
const CHECK_LIST = "清單已經更新，請先關掉表單";

// text 是種子資料沒有的內容，cell 是它在表格裡的樣子，field 是它在 API 裡的欄位
const FORMS = [
  { title: "校驗紀錄", kind: "calibrations", placeholder: "365", field: "interval_days", text: "183", cell: "183天" },
  { title: "維護紀錄", kind: "maintenances", placeholder: "維護內容說明", field: "description", text: "E2E 斷線時存的", cell: "E2E 斷線時存的" },
];

const listPath = (kind) => `**/api/devices/*/${kind}`;
const itemPath = (kind) => `**/api/devices/*/${kind}/*`;

const section = (page, { title }) => page.getByText(title, { exact: true }).locator("../..");
const rows = (page, form) => section(page, form).locator("tbody tr");
const saved = (page, form) => rows(page, form).filter({ has: page.getByRole("cell", { name: form.cell, exact: true }) });
const editButton = (row) => row.getByRole("button", { name: "編輯" });
const newButton = (page, form) => section(page, form).getByRole("button", { name: "+ 新增" });
const saveButton = (dialog) => dialog.getByRole("button", { name: "儲存", exact: true });
const editDialog = (page, { title }) => page.getByRole("dialog", { name: `編輯${title} — ${DEVICE}` });
const newDialog = (page, { title }) => page.getByRole("dialog", { name: `新增${title} — ${DEVICE}` });
const input = (dialog, { placeholder }) => dialog.getByPlaceholder(placeholder, { exact: true });

/** 後端現在真正存著的內容。 */
async function stored(page, { kind, field }) {
  const api = await apiAs(page);
  return (await api("GET", `/api/devices/${DEVICE}/${kind}`)).map((record) => String(record[field]));
}

async function selectDevice(page, device) {
  const button = page.getByRole("button", { name: device, exact: true }).filter({ visible: true });
  await button.click();
  await expect(button).toHaveAttribute("aria-current", "true");
}

/** 改種子資料的那一筆並按儲存。 */
async function submitEdit(page, form) {
  await editButton(rows(page, form).first()).click();
  await input(editDialog(page, form), form).fill(form.text);
  await saveButton(editDialog(page, form)).click();
}

/** 開新增表單、填好並按儲存。 */
async function submitNew(page, form) {
  await newButton(page, form).click();
  const dialog = newDialog(page, form);
  await input(dialog, form).fill(form.text);
  if (form.kind === "maintenances") await dialog.getByPlaceholder("王工程師").fill("E2E");
  await saveButton(dialog).click();
}

test.beforeEach(async ({ page }) => {
  await loginAsAdmin(page);
  await page.getByRole("button", { name: "維護", exact: true }).click();
  for (const form of FORMS) {
    await expect(editButton(rows(page, form).first())).toBeVisible();
  }
});

for (const form of FORMS) {
  const { title, kind, text } = form;

  test(`編輯${title}存好了但回應斷掉，說可能已經存好，再編輯直接儲存也不會寫回舊內容`, async ({ page }) => {
    await loseWriteResponse(page, itemPath(kind), "PUT");
    await submitEdit(page, form);

    await expect(editDialog(page, form).getByText(MAYBE_SAVED)).toBeVisible();
    await expectNotSaid(page, "操作失敗");
    await expect(saved(page, form)).toHaveCount(1);

    await page.unroute(itemPath(kind));
    await page.keyboard.press("Escape");
    await editButton(saved(page, form)).click();
    await expect(input(editDialog(page, form), form)).toHaveValue(text);
    await expect(editDialog(page, form).getByText(MAYBE_SAVED)).toHaveCount(0);
    await saveButton(editDialog(page, form)).click();
    await expect(editDialog(page, form)).toBeHidden();
    expect(await stored(page, form)).toEqual([text]);
  });

  test(`新增${title}存好了但回應斷掉，說可能已經存好，清單看得到那一筆`, async ({ page }) => {
    await loseWriteResponse(page, listPath(kind), "POST");
    await submitNew(page, form);

    await expect(newDialog(page, form).getByText(MAYBE_SAVED)).toBeVisible();
    await expectNotSaid(page, "操作失敗");
    await expect(rows(page, form)).toHaveCount(2);
    await expect(saved(page, form)).toHaveCount(1);
    await expect(saveButton(newDialog(page, form))).toBeEnabled();
    // 表單蓋住清單，不說清單已經更新的話，人會直接再按一次儲存，變成兩筆
    await expect(newDialog(page, form).getByText(CHECK_LIST)).toBeVisible();
  });

  // 清單也讀不回來時，畫面上那份還是舊的，所以要先擋住，讀到最新清單才恢復。
  test(`編輯${title}沒收到回應、清單也讀不回來，要先按重試才能再編輯`, async ({ page }) => {
    await loseWriteResponse(page, itemPath(kind), "PUT");
    await breakListReads(page, listPath(kind));
    await submitEdit(page, form);

    await expect(editDialog(page, form).getByText(RETRY_FIRST)).toBeVisible();
    await expect(saveButton(editDialog(page, form))).toBeDisabled();

    // 關掉表單後焦點要還給那顆編輯鈕，但按了不能開
    const edit = editButton(rows(page, form).first());
    await page.keyboard.press("Escape");
    await expect(edit).toBeFocused();
    await expect(edit).toBeDisabled();
    await page.keyboard.press("Enter");
    await expect(newButton(page, form)).toBeDisabled();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(section(page, form).getByText(RETRY_FIRST)).toBeVisible();

    // 另一張表沒有出事，不用一起鎖
    const other = FORMS.find((f) => f !== form);
    await expect(newButton(page, other)).toBeEnabled();
    await expect(editButton(rows(page, other).first())).toBeEnabled();

    await page.unroute(listPath(kind));
    await section(page, form).getByRole("button", { name: "重試" }).click();
    await expect(section(page, form).getByText(RETRY_FIRST)).toHaveCount(0);
    await expect(newButton(page, form)).toBeEnabled();
    await editButton(saved(page, form)).click();
    await expect(input(editDialog(page, form), form)).toHaveValue(text);
  });

  test(`新增${title}沒收到回應、清單也讀不回來，要先按重試才能再送，只有一筆`, async ({ page }) => {
    await loseWriteResponse(page, listPath(kind), "POST");
    await breakListReads(page, listPath(kind));
    await submitNew(page, form);

    const dialog = newDialog(page, form);
    await expect(dialog.getByText(RETRY_FIRST)).toBeVisible();
    await expect(saveButton(dialog)).toBeDisabled();

    // 表單蓋住了清單，所以讀不到的原因和重試都要在表單裡
    await expect(dialog.getByText("連不到伺服器")).toBeVisible();
    const releaseRead = await hold(page, "GET", `/api/devices/${DEVICE}/${kind}`,
      (route) => route.fulfill({ status: 500, json: {} }));
    await dialog.getByRole("button", { name: "重試" }).click();
    await expect(dialog.getByRole("button", { name: "讀取中…" })).toBeDisabled();
    await releaseRead();
    await expect(dialog.getByText("伺服器錯誤（500）")).toBeVisible();

    await page.unrouteAll();
    await dialog.getByRole("button", { name: "重試" }).click();
    await expect(dialog.getByText(RETRY_FIRST)).toHaveCount(0);
    await expect(dialog.getByText(CHECK_LIST)).toBeVisible();
    await expect(saveButton(dialog)).toBeEnabled();
    await expect(input(dialog, form)).toHaveValue(text);
    await expect(saved(page, form)).toHaveCount(1);
    expect((await stored(page, form)).filter((value) => value === text)).toHaveLength(1);
  });

  test(`新增${title}沒收到回應、清單也讀不回來，換到別台再換回來仍要先按重試`, async ({ page }) => {
    await loseWriteResponse(page, listPath(kind), "POST");
    await breakListReads(page, listPath(kind));
    await submitNew(page, form);
    await expect(newDialog(page, form).getByText(RETRY_FIRST)).toBeVisible();
    await page.keyboard.press("Escape");

    await selectDevice(page, OTHER);
    await expect(section(page, form).getByText("連不到伺服器")).toBeVisible();
    await expect(newButton(page, form)).toBeEnabled(); // 這台沒有出事
    await selectDevice(page, DEVICE);
    await expect(section(page, form).getByText(RETRY_FIRST)).toBeVisible();
    await expect(newButton(page, form)).toBeDisabled();

    await page.unroute(listPath(kind));
    await section(page, form).getByRole("button", { name: "重試" }).click();
    await expect(saved(page, form)).toHaveCount(1);
    await expect(newButton(page, form)).toBeEnabled();
  });

  test(`後端明確拒絕編輯${title}時，照樣說出原因，不說可能已經存好`, async ({ page }) => {
    await editButton(rows(page, form).first()).click();

    // 編輯到一半，別人把那一筆刪掉，後端會回「不存在」
    const api = await apiAs(page);
    const [{ id }] = await api("GET", `/api/devices/${DEVICE}/${kind}`);
    await api("DELETE", `/api/devices/${DEVICE}/${kind}/${id}`);
    await saveButton(editDialog(page, form)).click();

    await expect(page.getByText(`${title}不存在`)).toBeVisible();
    await expectNotSaid(page, MAYBE_SAVED);
    await expect(saveButton(editDialog(page, form))).toBeEnabled();
  });
}
