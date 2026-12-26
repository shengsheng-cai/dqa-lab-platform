import { test, expect } from "@playwright/test";

import { apiAs } from "../helpers/api.js";
import { resetBackend } from "../helpers/backend.js";
import { hold, holdResponse, settle } from "../helpers/hold.js";
import { loginAsAdmin } from "../helpers/login.js";
import { breakListReads } from "../helpers/lost-response.js";
import { newButton, section, selectDevice, stored, submitNew } from "../helpers/maintenance.js";

test.beforeAll(resetBackend);

// 存成功但清單重讀失敗時，那一列要換成剛存好的內容。留著舊的話，再按編輯帶出來的是
// 改之前的內容，直接儲存就把剛改的蓋回去。
// 新增也一樣：清單上看不到剛新增的那筆，會讓人以為沒存到，再新增一次就變成兩筆。

const DEVICE = "CH-01"; // 維護頁預設選的那台，demo 重灌後校驗與維護各有一筆
const OTHER = "CH-02";
const EMPTY = "CH-03"; // 測試自己把它的紀錄清空
const STALE_TEXT = "以下為上次讀到的資料";
const RETRY_FIRST = "請先按「重試」";

// next 是種子資料沒有的內容，cell 是它在表格裡的樣子
const FORMS = [
  { title: "校驗紀錄", kind: "calibrations", field: "interval_days", placeholder: "365", next: "183", cell: "183天" },
  { title: "維護紀錄", kind: "maintenances", field: "description", placeholder: "維護內容說明", next: "E2E 改過的說明", cell: "E2E 改過的說明" },
];

const rows = (page, title) => section(page, { title }).locator("tbody tr");

const listPath = (kind) => `**/api/devices/*/${kind}`;

const firstEdit = (page, title) => rows(page, title).first().getByRole("button", { name: "編輯" });

async function openEdit(page, { title }) {
  await firstEdit(page, title).click();
  const dialog = page.getByRole("dialog", { name: `編輯${title} — ${DEVICE}` });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** 改第一列並按儲存，不等結果：有的測試要扣住這次存檔。 */
async function editAndSave(page, form) {
  const dialog = await openEdit(page, form);
  await dialog.getByPlaceholder(form.placeholder, { exact: true }).fill(form.next);
  await dialog.getByRole("button", { name: "儲存", exact: true }).click();
  return dialog;
}

// 每條測試新增的內容都不一樣，才數得出自己那一筆有幾列。天數從 400 開始，不會跟種子資料或別條測試相同
let nextMark = 400;
function newRecord(form) {
  const mark = String(nextMark++);
  return form.kind === "calibrations"
    ? { ...form, text: mark, cell: `${mark}天` }
    : { ...form, text: `E2E 新增 ${mark}`, cell: `E2E 新增 ${mark}` };
}
const rowsOf = (page, { title, cell }) =>
  rows(page, title).filter({ has: page.getByRole("cell", { name: cell, exact: true }) });

test.beforeEach(async ({ page }) => {
  await loginAsAdmin(page);
  await page.getByRole("button", { name: "維護", exact: true }).click();
  for (const { title } of FORMS) {
    await expect(firstEdit(page, title)).toBeVisible();
  }
});

for (const form of FORMS) {
  const { title, kind, placeholder, next, cell } = form;

  test(`編輯${title}後重新讀取失敗，再按編輯帶出的是剛存的內容`, async ({ page }) => {
    await breakListReads(page, listPath(kind));
    await editAndSave(page, form);
    await expect(page.getByText("更新成功", { exact: true })).toBeVisible();
    await expect(section(page, form).getByText(STALE_TEXT)).toBeVisible();

    await expect(rows(page, title).first().getByRole("cell", { name: cell, exact: true })).toBeVisible();
    const again = await openEdit(page, form);
    await expect(again.getByPlaceholder(placeholder, { exact: true })).toHaveValue(next);
  });

  test(`編輯${title}存檔途中換到別台，存好的內容不會放進目前這台`, async ({ page }) => {
    const api = await apiAs(page);
    const [{ id }] = await api("GET", `/api/devices/${DEVICE}/${kind}`);
    const releaseSave = await hold(page, "PUT", `/api/devices/${DEVICE}/${kind}/${id}`);

    const dialog = await editAndSave(page, form);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    await selectDevice(page, OTHER);
    await expect(firstEdit(page, title)).toBeVisible();
    const before = await rows(page, title).allInnerTexts();

    await breakListReads(page, listPath(kind));
    await releaseSave();
    await expect(section(page, form).getByText(STALE_TEXT)).toBeVisible();
    expect(await rows(page, title).allInnerTexts()).toEqual(before);
  });

  test(`新增${title}後重新讀取失敗，清單看得到那一筆，而且只有一筆`, async ({ page }) => {
    const added = newRecord(form);
    const before = await rows(page, title).count();
    await breakListReads(page, listPath(kind));
    await submitNew(page, added, DEVICE);
    await expect(page.getByText("新增成功", { exact: true })).toBeVisible();
    await expect(section(page, form).getByText(STALE_TEXT)).toBeVisible();

    await expect(rowsOf(page, added)).toHaveCount(1);
    await expect(rows(page, title)).toHaveCount(before + 1);
  });

  test(`${title}原本一筆都沒有，新增後重新讀取失敗也看得到那一筆`, async ({ page }) => {
    const api = await apiAs(page);
    for (const { id } of await api("GET", `/api/devices/${EMPTY}/${kind}`)) {
      await api("DELETE", `/api/devices/${EMPTY}/${kind}/${id}`);
    }
    await selectDevice(page, EMPTY);
    await expect(section(page, form).getByText(`尚無${title}`)).toBeVisible();

    const added = newRecord(form);
    await breakListReads(page, listPath(kind));
    await submitNew(page, added, EMPTY);
    await expect(section(page, form).getByText(STALE_TEXT)).toBeVisible();
    await expect(rowsOf(page, added)).toHaveCount(1);
  });

  // 清單沒讀到時新增，存好了也看不到那一筆，會讓人再新增一次，變成兩筆
  test(`${title}清單從沒讀到過時不能新增，按重試讀到之後才可以，只有一筆`, async ({ page }) => {
    await breakListReads(page, listPath(kind));
    await selectDevice(page, OTHER);
    await expect(section(page, form).getByText("連不到伺服器")).toBeVisible();
    await expect(section(page, form).getByText(RETRY_FIRST)).toBeVisible();
    await expect(newButton(page, form)).toBeDisabled();
    // 這顆停用時仍收得到焦點，要確認按了真的不會開
    await newButton(page, form).focus();
    await page.keyboard.press("Enter");
    await settle(page);
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // 另一張表讀得到，不用一起鎖
    const other = FORMS.find((f) => f !== form);
    await expect(newButton(page, other)).toBeEnabled();
    await expect(section(page, other).getByText(RETRY_FIRST)).toHaveCount(0);

    await page.unroute(listPath(kind));
    await section(page, form).getByRole("button", { name: "重試" }).click();
    await expect(newButton(page, form)).toBeEnabled();
    await expect(section(page, form).getByText(RETRY_FIRST)).toHaveCount(0);
    const added = newRecord(form);
    await submitNew(page, added, OTHER);
    await expect(rowsOf(page, added)).toHaveCount(1);
    expect((await stored(page, form, OTHER)).filter((value) => value === added.text)).toHaveLength(1);
  });

  test(`${title}清單還在讀時不能新增，也不會叫人按重試`, async ({ page }) => {
    const releaseRead = await hold(page, "GET", `/api/devices/${OTHER}/${kind}`);
    await selectDevice(page, OTHER);
    await expect(section(page, form).getByText("載入中…")).toBeVisible();
    await expect(newButton(page, form)).toBeDisabled();
    await expect(section(page, form).getByText(RETRY_FIRST)).toHaveCount(0);

    await releaseRead();
    await expect(newButton(page, form)).toBeEnabled();
  });

  // 只列剛存好的那一筆，會讓人以為這台沒有別的紀錄
  test(`新增${title}存檔途中換走再換回來、清單讀不到時，存好後不會只列那一筆`, async ({ page }) => {
    const added = newRecord(form);
    const releaseSave = await hold(page, "POST", `/api/devices/${DEVICE}/${kind}`);
    const dialog = await submitNew(page, added, DEVICE);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await breakListReads(page, listPath(kind));
    await selectDevice(page, OTHER);
    await selectDevice(page, DEVICE);
    await expect(section(page, form).getByText("連不到伺服器")).toBeVisible();

    await releaseSave();
    await expect(page.getByText("新增成功", { exact: true })).toBeVisible();
    await settle(page);
    await expect(section(page, form).getByText("連不到伺服器")).toBeVisible();
    await expect(rowsOf(page, added)).toHaveCount(0);
  });

  test(`新增${title}存檔途中換到別台，不會出現在目前這台`, async ({ page }) => {
    const added = newRecord(form);
    const releaseSave = await hold(page, "POST", `/api/devices/${DEVICE}/${kind}`);
    const dialog = await submitNew(page, added, DEVICE);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    await selectDevice(page, OTHER);
    await expect(firstEdit(page, title)).toBeVisible();
    const before = await rows(page, title).allInnerTexts();

    await breakListReads(page, listPath(kind));
    await releaseSave();
    await expect(section(page, form).getByText(STALE_TEXT)).toBeVisible();
    expect(await rows(page, title).allInnerTexts()).toEqual(before);
  });

  // 換走再換回來時，清單可能已經讀到那一筆，新增的回應才到
  test(`新增${title}的回應比清單晚到，也只有一筆`, async ({ page }) => {
    const added = newRecord(form);
    const { isStored, release } = await holdResponse(page, "POST", listPath(kind));
    await submitNew(page, added, DEVICE);
    await page.keyboard.press("Escape");
    await isStored;
    await selectDevice(page, OTHER);
    await selectDevice(page, DEVICE);
    await expect(rowsOf(page, added)).toHaveCount(1);

    await breakListReads(page, listPath(kind));
    release();
    await expect(page.getByText("新增成功", { exact: true })).toBeVisible();
    await expect(section(page, form).getByText(STALE_TEXT)).toBeVisible();
    await expect(rowsOf(page, added)).toHaveCount(1);
  });
}
