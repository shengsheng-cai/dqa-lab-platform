import { test, expect } from "@playwright/test";

import { apiAs } from "../helpers/api.js";
import { resetBackend } from "../helpers/backend.js";
import { hold } from "../helpers/hold.js";
import { loginAsAdmin } from "../helpers/login.js";

test.beforeAll(resetBackend);

// 存成功但清單重讀失敗時，那一列要換成剛存好的內容。留著舊的話，再按編輯帶出來的是
// 改之前的內容，直接儲存就把剛改的蓋回去。

const DEVICE = "CH-01"; // 維護頁預設選的那台，demo 重灌後校驗與維護各有一筆
const OTHER = "CH-02";
const STALE_TEXT = "以下為上次讀到的資料";

// next 是種子資料沒有的內容，cell 是它在表格裡的樣子
const FORMS = [
  { title: "校驗紀錄", kind: "calibrations", placeholder: "365", next: "183", cell: "183天" },
  { title: "維護紀錄", kind: "maintenances", placeholder: "維護內容說明", next: "E2E 改過的說明", cell: "E2E 改過的說明" },
];

const section = (page, title) => page.getByText(title, { exact: true }).locator("../..");
const rows = (page, title) => section(page, title).locator("tbody tr");

/** 只讓「讀清單」失敗，編輯走的是帶編號的網址，照樣送到後端。 */
const breakListReads = (page, kind) => page.route(`**/api/devices/*/${kind}`, (route) => route.abort());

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
    await breakListReads(page, kind);
    await editAndSave(page, form);
    await expect(page.getByText("更新成功", { exact: true })).toBeVisible();
    await expect(section(page, title).getByText(STALE_TEXT)).toBeVisible();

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

    // 換設備會先清空表格，選取一換過去，看到的編輯鈕就一定是新那台的
    const other = page.getByRole("button", { name: OTHER, exact: true }).filter({ visible: true });
    await other.click();
    await expect(other).toHaveAttribute("aria-current", "true");
    await expect(firstEdit(page, title)).toBeVisible();
    const before = await rows(page, title).allInnerTexts();

    await breakListReads(page, kind);
    await releaseSave();
    await expect(section(page, title).getByText(STALE_TEXT)).toBeVisible();
    expect(await rows(page, title).allInnerTexts()).toEqual(before);
  });
}
