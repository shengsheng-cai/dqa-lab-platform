import { test, expect } from "@playwright/test";
import { resetBackend } from "../helpers/backend.js";
import { loginAsAdmin } from "../helpers/login.js";
import { openFixturePage } from "../helpers/stocktake.js";

// 下面有測試會真的匯入治具，所以每一條都從乾淨的資料開始
test.beforeEach(resetBackend);

const file = (name) => ({ name, mimeType: "application/octet-stream", buffer: Buffer.from("not excel") });

/** 登入、切到治具頁，打開匯入視窗。 */
async function openImportDialog(page) {
  await loginAsAdmin(page);
  await openFixturePage(page);
  await page.locator("select")
    .filter({ has: page.locator("option", { hasText: "Excel 操作" }) })
    .selectOption("import");
  return page.getByRole("dialog", { name: "匯入 Excel 治具資料" });
}

// 後端只讀得了 .xlsx。以前畫面寫支援 .xls，選了、送出了才失敗。
test("匯入只收 .xlsx，選到 .xls 當下就說要另存", async ({ page }) => {
  const dialog = await openImportDialog(page);
  const input = dialog.locator('input[type="file"]');
  const submit = dialog.getByRole("button", { name: "開始匯入" });
  await expect(input).toHaveAttribute("accept", ".xlsx");

  await test.step("讀不出來的 .xlsx，送出後說是檔案的問題", async () => {
    await input.setInputFiles(file("broken.xlsx"));
    await submit.click();
    await expect(dialog.getByText("讀不出這個檔案")).toBeVisible();
  });

  await test.step("改選 .xls：說明要另存，先前選的檔案不能照樣送出", async () => {
    await input.setInputFiles(file("old.xls"));
    await expect(dialog.getByText("請先用 Excel 另存成 .xlsx")).toBeVisible();
    await expect(submit).toBeDisabled();
    // 欄位值沒清掉的話，回頭再選剛才那個檔不會觸發 change，畫面選不回去
    await expect(input).toHaveValue("");
  });
});

// 以前只有按視窗裡的「關閉並重新整理」才會重抓清單，用別的方式關掉就停在舊資料，
// 而且匯入成功的通知已經跳出來了，看起來像匯入的東西不見了。
//
// 匯入的檔案直接用系統自己的範本：裡面那筆 USB-C 轉接頭不在示範資料裡，匯入後一定是新的一種。
const newFixtureRow = (page) => page.getByRole("row").filter({ hasText: /USB-C.*轉接頭/ });

/** 打開匯入視窗並選好範本檔，停在還沒送出的狀態。 */
async function chooseTemplate(page) {
  const dialog = await openImportDialog(page);
  await expect(newFixtureRow(page)).toHaveCount(0);

  const token = await page.evaluate(() => localStorage.getItem("user_token"));
  const template = await page.request.get("/api/fixtures/template", { headers: { "X-User-Token": token } });
  expect(template.ok()).toBe(true);
  await dialog.locator('input[type="file"]')
    .setInputFiles({ ...file("template.xlsx"), buffer: await template.body() });
  return dialog;
}

test("匯入完成後按 Esc 關掉，治具總表已經有新治具", async ({ page }) => {
  const dialog = await chooseTemplate(page);
  await dialog.getByRole("button", { name: "開始匯入" }).click();
  await expect(dialog.getByText("新增 1 筆")).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(newFixtureRow(page)).toBeVisible();
});

test("還在匯入就先按 Esc 關掉，匯入完成後治具總表一樣會更新", async ({ page }) => {
  const dialog = await chooseTemplate(page);
  let release;
  const closed = new Promise((resolve) => { release = resolve; });
  await page.route("**/api/fixtures/import", async (route) => {
    await closed;
    await route.continue();
  });
  await dialog.getByRole("button", { name: "開始匯入" }).click();
  await expect(dialog.getByRole("button", { name: "匯入中..." })).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  release();
  await expect(newFixtureRow(page)).toBeVisible();
});
