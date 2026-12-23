import { expect } from "@playwright/test";

/** 登入後切到治具頁，等清單真的載入才回來（載完之前寫的是「共 0 種治具」）。 */
export async function openFixturePage(page) {
  await page.getByRole("button", { name: "治具", exact: true }).click();
  await expect(page.getByText(/共 [1-9]\d* 種治具/)).toBeVisible();
}

/** 登入後打開盤點紀錄。最新一批會自動展開，等它的「編輯」出現才回來。 */
export async function openLatestBatch(page) {
  await openFixturePage(page);
  await page.getByRole("button", { name: "記錄", exact: true }).click();
  await page.getByRole("button", { name: "盤點紀錄", exact: true }).click();
  await expect(page.getByRole("button", { name: "編輯", exact: true })).toBeVisible();
}
