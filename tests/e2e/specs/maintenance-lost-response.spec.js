import { test, expect } from "@playwright/test";

import { apiAs } from "../helpers/api.js";
import { resetBackend } from "../helpers/backend.js";
import { hold, settle } from "../helpers/hold.js";
import { loginAsAdmin } from "../helpers/login.js";
import { breakListReads, expectNotSaid, loseWriteResponse } from "../helpers/lost-response.js";

// 每條都要從種子資料的那一筆開始，前一條改過的內容不能留下來
test.beforeEach(resetBackend);

// 後端存好了、回應卻在路上斷掉：畫面不知道有沒有存成功，就不能說失敗，也不能留著舊清單。
// 說失敗會讓人再新增一次，變成兩筆；留著舊清單，再按編輯會把舊內容寫回去。
// 刪除也一樣：刪掉的編號會發給下一筆，在舊的那一列再按一次，刪到的是別人剛新增的紀錄。

const DEVICE = "CH-01"; // 維護頁預設選的那台，demo 重灌後校驗與維護各有一筆
const OTHER = "CH-02";
const MAYBE_SAVED = "可能已經存好";
const MAYBE_DELETED = "可能已經刪除";
const RETRY_FIRST = "請先按「重試」";
const READING = "正在重新讀取清單";
const CHECK_LIST = "清單已經更新，請先關掉表單";

// text 是種子資料沒有的內容，cell 是它在表格裡的樣子，field 是它在 API 裡的欄位。
// latest 是測試要刪的那一筆：編號最大的刪掉後，編號才會發給下一筆
const FORMS = [
  { title: "校驗紀錄", kind: "calibrations", placeholder: "365", field: "interval_days", text: "183", cell: "183天", empty: "尚無校驗紀錄", latest: { text: "184", cell: "184天" } },
  { title: "維護紀錄", kind: "maintenances", placeholder: "維護內容說明", field: "description", text: "E2E 斷線時存的", cell: "E2E 斷線時存的", empty: "尚無維護紀錄", latest: { text: "E2E 編號最大的", cell: "E2E 編號最大的" } },
];

const listPath = (kind) => `**/api/devices/*/${kind}`;
const itemPath = (kind) => `**/api/devices/*/${kind}/*`;

const section = (page, { title }) => page.getByText(title, { exact: true }).locator("../..");
const rows = (page, form) => section(page, form).locator("tbody tr");
const saved = (page, form) => rows(page, form).filter({ has: page.getByRole("cell", { name: form.cell, exact: true }) });
const editButton = (row) => row.getByRole("button", { name: "編輯" });
const deleteButton = (row) => row.getByRole("button", { name: "刪除" });
const newButton = (page, form) => section(page, form).getByRole("button", { name: "+ 新增" });
const saveButton = (dialog) => dialog.getByRole("button", { name: "儲存", exact: true });
const editDialog = (page, { title }) => page.getByRole("dialog", { name: `編輯${title} — ${DEVICE}` });
const newDialog = (page, { title }) => page.getByRole("dialog", { name: `新增${title} — ${DEVICE}` });
const deleteDialog = (page, { title }) => page.getByRole("dialog", { name: `刪除${title}` });
const confirmButton = (dialog) => dialog.getByRole("button", { name: "刪除", exact: true });
const input = (dialog, { placeholder }) => dialog.getByPlaceholder(placeholder, { exact: true });

/** 後端現在真正存著的內容。 */
async function stored(page, { kind, field }) {
  const api = await apiAs(page);
  return (await api("GET", `/api/devices/${DEVICE}/${kind}`)).map((record) => String(record[field]));
}

/** 扮演另一個人，直接在後端新增一筆 form.text 的紀錄。 */
async function addByOther(page, { kind, text }) {
  const api = await apiAs(page);
  const date = new Date().toISOString();
  return api("POST", `/api/devices/${DEVICE}/${kind}`, kind === "calibrations"
    ? { calibration_date: date, next_calibration_date: date, interval_days: Number(text), result: "pass", created_by: "E2E" }
    : { maintenance_date: date, maintenance_type: "inspection", description: text, performed_by: "E2E" });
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

/** 後端多一筆 form.text 的紀錄，畫面也看得到。 */
async function addAndShow(page, form) {
  const record = await addByOther(page, form);
  await selectDevice(page, OTHER);
  await selectDevice(page, DEVICE);
  await expect(saved(page, form)).toHaveCount(1);
  return record;
}

async function submitDelete(page, form, row = rows(page, form).first()) {
  await deleteButton(row).click();
  await confirmButton(deleteDialog(page, form)).click();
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

  test(`刪除${title}成功了但回應斷掉，說可能已經刪除，那一列不見了`, async ({ page }) => {
    await loseWriteResponse(page, itemPath(kind), "DELETE");
    await submitDelete(page, form);

    await expect(page.getByText(MAYBE_DELETED)).toBeVisible();
    await expectNotSaid(page, "刪除失敗");
    await expect(deleteDialog(page, form)).toBeHidden();
    await expect(section(page, form).getByText(form.empty)).toBeVisible();
    await expect(newButton(page, form)).toBeEnabled();
  });

  test(`刪除${title}沒收到回應、清單也讀不回來，要先按重試，不會動到別人剛新增的那筆`, async ({ page }) => {
    const latest = { ...form, ...form.latest };
    const { id } = await addAndShow(page, latest);
    const oldRow = saved(page, latest);
    await loseWriteResponse(page, itemPath(kind), "DELETE");
    await breakListReads(page, listPath(kind));
    await submitDelete(page, form, oldRow);
    await expect(section(page, form).getByText(RETRY_FIRST)).toBeVisible();
    await expect(deleteDialog(page, form)).toBeHidden();

    // 舊的那一列還在畫面上，而它的編號已經是別人這一筆的了
    expect((await addByOther(page, form)).id).toBe(id);
    await expect(newButton(page, form)).toBeDisabled();
    await expect(editButton(oldRow)).toBeDisabled();
    await expect(deleteButton(oldRow)).toBeDisabled();
    // 焦點要還給剛才那顆刪除鈕，但按了不能開
    await expect(deleteButton(oldRow)).toBeFocused();
    await page.keyboard.press("Enter");
    await settle(page);
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // 另一張表沒有出事，不用一起鎖
    const other = FORMS.find((f) => f !== form);
    await expect(deleteButton(rows(page, other).first())).toBeEnabled();

    await page.unroute(listPath(kind));
    await section(page, form).getByRole("button", { name: "重試" }).click();
    await expect(section(page, form).getByText(RETRY_FIRST)).toHaveCount(0);
    await expect(oldRow).toHaveCount(0);
    await expect(saved(page, form)).toHaveCount(1);
    await expect(newButton(page, form)).toBeEnabled();
    await expect(editButton(saved(page, form))).toBeEnabled();
    await expect(deleteButton(saved(page, form))).toBeEnabled();
    expect(await stored(page, form)).toContain(text);
  });

  // 等回應時可以先取消，再開另一筆的確認視窗。那個視窗不能被關掉，但清單讀到最新之前也不能按下去。
  test(`刪除${title}沒收到回應時，已經打開的另一筆確認視窗要先按重試才能刪`, async ({ page }) => {
    await addAndShow(page, form);
    const seeded = rows(page, form).filter({ hasNot: page.getByRole("cell", { name: form.cell, exact: true }) });

    let lose;
    const gate = new Promise((resolve) => { lose = resolve; });
    await page.route(itemPath(kind), async (route) => {
      expect((await route.fetch()).ok()).toBe(true);
      await gate;
      await route.abort();
    });
    await deleteButton(seeded).click();
    const dialog = deleteDialog(page, form);
    await confirmButton(dialog).click();
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    await deleteButton(saved(page, form)).click();
    await expect(dialog).toBeVisible();

    const releaseRead = await hold(page, "GET", `/api/devices/${DEVICE}/${kind}`,
      (route) => route.fulfill({ status: 500, json: {} }));
    lose();
    // 重讀還沒回來時也按不下去，要說出在等什麼
    await expect(dialog.getByText(READING)).toBeVisible();
    await expect(confirmButton(dialog)).toBeDisabled();
    await releaseRead();
    await expect(dialog.getByText(READING)).toHaveCount(0);
    await expect(dialog.getByText(RETRY_FIRST)).toBeVisible();
    await expect(confirmButton(dialog)).toBeDisabled();

    await page.unrouteAll();
    await dialog.getByRole("button", { name: "重試" }).click();
    await expect(dialog.getByText(RETRY_FIRST)).toHaveCount(0);
    await confirmButton(dialog).click();
    await expect(section(page, form).getByText(form.empty)).toBeVisible();
    expect(await stored(page, form)).toEqual([]);
  });

  test(`後端明確拒絕刪除${title}時，照樣說出原因，不說可能已經刪除`, async ({ page }) => {
    await deleteButton(rows(page, form).first()).click();

    // 確認視窗開著時，別人先把那一筆刪掉，後端會回「不存在」
    const api = await apiAs(page);
    const [{ id }] = await api("GET", `/api/devices/${DEVICE}/${kind}`);
    await api("DELETE", `/api/devices/${DEVICE}/${kind}/${id}`);
    await confirmButton(deleteDialog(page, form)).click();

    await expect(page.getByText(`${title}不存在`)).toBeVisible();
    await expectNotSaid(page, MAYBE_DELETED);
    await expect(confirmButton(deleteDialog(page, form))).toBeEnabled();
  });
}
