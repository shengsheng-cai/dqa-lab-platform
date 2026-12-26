import { test, expect } from "@playwright/test";
import { apiAs } from "../helpers/api.js";
import { resetBackend } from "../helpers/backend.js";
import { loginAsAdmin } from "../helpers/login.js";
import { fillReason, openLatestBatch, rowOf } from "../helpers/stocktake.js";

// 每一條都會改動或核對盤點紀錄，所以每一條都從乾淨的資料開始
test.beforeEach(resetBackend);

// 篩選只決定畫面上看得到哪幾筆，不決定存哪幾筆。
//
// 以前儲存只送出篩選後看得到的那幾筆：把 USB-A 改成 6、再篩選 RJ45 後儲存，
// 畫面說「已更新」，USB-A 其實沒存。

const filterBox = (page) => page.getByPlaceholder("篩選治具...");

/** 後端現在存著的盤點紀錄：治具 → 盤到的數量。 */
async function savedCounts(send) {
  const logs = await send("GET", "/api/fixtures/inventory-logs");
  return Object.fromEntries(logs.map((l) => [l.fixture_interface, l.counted_quantity]));
}

test("改一筆、刪一筆之後篩選到別筆再儲存，兩個變更都存進去", async ({ page }) => {
  await loginAsAdmin(page);
  const send = await apiAs(page);
  await openLatestBatch(page);
  const { "PCIe x4": _deleted, ...others } = await savedCounts(send);

  await page.getByRole("button", { name: "編輯", exact: true }).click();
  await rowOf(page, "USB-A").getByRole("spinbutton").fill("6");
  await fillReason(page, "USB-A Type-A 2.0", "修改", "漏數一件");
  await rowOf(page, "PCIe x4").getByRole("button", { name: "刪除" }).click();
  await fillReason(page, "PCIe x4 Half-Height", "刪除", "盤錯治具");
  await filterBox(page).fill("RJ45");
  await expect(rowOf(page, "USB-A")).toHaveCount(0);
  await page.getByRole("button", { name: "儲存", exact: true }).click();

  // 改到的那筆現在看不到，所以更要說出庫存動了多少
  await expect(page.getByText("USB-A Type-A 2.0 庫存 6 → 7")).toBeVisible();
  const saved = await savedCounts(send);
  expect(saved).toEqual({ ...others, "USB-A": 6 });

  // 清掉篩選後，畫面跟實際存進去的一致
  await filterBox(page).fill("");
  await expect(rowOf(page, "USB-A").getByRole("cell").nth(2)).toHaveText("6");
  await expect(rowOf(page, "RJ45").getByRole("cell").nth(2)).toHaveText(String(saved.RJ45));
  await expect(rowOf(page, "PCIe x4")).toHaveCount(0);
});

test("先篩選再按編輯，清掉篩選後每一格都是原本的數字", async ({ page }) => {
  await loginAsAdmin(page);
  const saved = await savedCounts(await apiAs(page));
  await openLatestBatch(page);

  await filterBox(page).fill("RJ45");
  await page.getByRole("button", { name: "編輯", exact: true }).click();
  await expect(page.getByRole("spinbutton")).toHaveCount(1);
  await filterBox(page).fill("");

  await expect(page.getByRole("spinbutton")).toHaveCount(Object.keys(saved).length);
  for (const [name, counted] of Object.entries(saved)) {
    await expect(rowOf(page, name).getByRole("spinbutton")).toHaveValue(String(counted));
  }
});

test("編輯中篩選到一筆都不符合，清掉篩選後改到一半的內容還在", async ({ page }) => {
  await loginAsAdmin(page);
  const send = await apiAs(page);
  await openLatestBatch(page);

  await page.getByRole("button", { name: "編輯", exact: true }).click();
  await rowOf(page, "USB-A").getByRole("spinbutton").fill("6");
  await fillReason(page, "USB-A Type-A 2.0", "修改", "漏數一件");
  await filterBox(page).fill("沒有這種治具");
  await expect(page.getByRole("spinbutton")).toHaveCount(0);
  await filterBox(page).fill("");

  await expect(rowOf(page, "USB-A").getByRole("spinbutton")).toHaveValue("6");
  await page.getByRole("button", { name: "儲存", exact: true }).click();
  await expect(page.getByText("USB-A Type-A 2.0 庫存 6 → 7")).toBeVisible();
  expect((await savedCounts(send))["USB-A"]).toBe(6);
});
