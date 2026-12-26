import { expect } from "@playwright/test";

/** 登入後切到治具頁，等清單真的載入才回來（載完之前寫的是「共 0 種治具」）。 */
export async function openFixturePage(page) {
  await page.getByRole("button", { name: "治具", exact: true }).click();
  await expect(page.getByText(/共 [1-9]\d* 種治具/)).toBeVisible();
}

/** 最新那一批盤點裡的某一列。同一頁下方的採購清單也有同名的治具，所以只在那一批裡找。 */
export const rowOf = (page, name) =>
  page.locator("#stocktake-batch-0").getByRole("row").filter({ hasText: name });

/** 批次編輯時填某一筆的原因，action 是「修改」或「刪除」。改了數字或按了刪除才會有這一格。 */
export async function fillReason(page, label, action, reason) {
  await page.getByRole("textbox", { name: `${label} 的${action}原因` }).fill(reason);
}

/** 登入後打開盤點紀錄。最新一批會自動展開，等它的「編輯」出現才回來。 */
export async function openLatestBatch(page) {
  await openFixturePage(page);
  await page.getByRole("button", { name: "記錄", exact: true }).click();
  await page.getByRole("button", { name: "盤點紀錄", exact: true }).click();
  await expect(page.getByRole("button", { name: "編輯", exact: true })).toBeVisible();
}

/**
 * 把畫面第一次讀到的盤點紀錄時間改早，之後才新增的不動。match 挑要改哪幾筆，不給就全改。
 *
 * 畫面按分鐘分批，新增的那筆算在存檔的那一分鐘。不改早的話，要看存檔時有沒有剛好跨過整分鐘，
 * 測試會偶爾找不到它。
 */
export async function backdateLogs(page, match = () => true) {
  let early;
  await page.route("**/api/fixtures/inventory-logs", async (route) => {
    const response = await route.fetch();
    const logs = await response.json();
    early ??= new Set(logs.filter(match).map((l) => l.id));
    await route.fulfill({
      response,
      json: logs.map((l) => (early.has(l.id) ? { ...l, counted_at: "2026-01-02T03:04:05" } : l)),
    });
  });
}
