import { test, expect } from "@playwright/test";
import { resetBackend } from "../helpers/backend.js";
import { loginAsAdmin } from "../helpers/login.js";

test.beforeAll(resetBackend);

// 後端只讀得了 .xlsx。以前畫面寫支援 .xls，選了、送出了才失敗。

const file = (name) => ({ name, mimeType: "application/octet-stream", buffer: Buffer.from("not excel") });

test("匯入只收 .xlsx，選到 .xls 當下就說要另存", async ({ page }) => {
  await loginAsAdmin(page);
  await page.getByRole("button", { name: "治具", exact: true }).click();
  await page.locator("select")
    .filter({ has: page.locator("option", { hasText: "Excel 操作" }) })
    .selectOption("import");

  const dialog = page.getByRole("dialog", { name: "匯入 Excel 治具資料" });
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
