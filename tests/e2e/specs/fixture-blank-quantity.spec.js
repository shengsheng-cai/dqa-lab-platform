import { test, expect } from "@playwright/test";
import { resetBackend } from "../helpers/backend.js";
import { loginAsAdmin } from "../helpers/login.js";
import { backdateLogs, fillReason, openFixturePage, openLatestBatch, rowOf } from "../helpers/stocktake.js";

// 每一條最後都會真的存一次，會改動庫存與盤點紀錄，所以每一條都從乾淨的資料開始
test.beforeEach(resetBackend);

// 數量格清空不等於填 0。以前清空後按儲存，庫存會直接變成 0，畫面還說成功；
// 月盤點則是差異欄寫出「▼ NaN」。現在要擋下來、說出是哪一筆，而且什麼都沒送出去。

/** 記下這一頁送出的治具寫入請求。被擋下的那次應該一筆都沒有。 */
function recordFixtureWrites(page) {
  const writes = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/fixtures") && r.method() !== "GET") writes.push(`${r.method()} ${r.url()}`);
  });
  return writes;
}

test("批次編輯把數量清空時不存，並說出是哪一筆", async ({ page }) => {
  await loginAsAdmin(page);
  await openLatestBatch(page);
  const writes = recordFixtureWrites(page);

  await page.getByRole("button", { name: "編輯", exact: true }).click();
  const row = page.getByRole("row").filter({ hasText: "PCIe x4" });
  await row.getByRole("spinbutton").fill("");
  await expect(row.getByRole("cell", { name: "需重填" })).toBeVisible();
  await page.getByRole("button", { name: "儲存", exact: true }).click();

  await expect(page.getByText("盤點數量必須是 0 以上的整數：PCIe x4 Half-Height")).toBeVisible();
  expect(writes).toEqual([]);

  // 還在編輯，補上數字就能存。PCIe 庫存 2、盤到 1：更正成 2 只補 1 件
  await row.getByRole("spinbutton").fill("2");
  await fillReason(page, "PCIe x4 Half-Height", "修改", "漏數一件");
  await page.getByRole("button", { name: "儲存", exact: true }).click();
  await expect(page.getByText("PCIe x4 Half-Height 庫存 2 → 3")).toBeVisible();
});

test("批次編輯新增的那筆沒選治具或沒填數量時不存，並說出缺什麼", async ({ page }) => {
  await backdateLogs(page); // 新增的那筆才一定自成最新一批
  await loginAsAdmin(page);
  await openLatestBatch(page);
  const writes = recordFixtureWrites(page);

  await page.getByRole("button", { name: "編輯", exact: true }).click();
  await page.getByRole("button", { name: "＋ 新增一筆" }).click();
  const picker = page.locator("select")
    .filter({ has: page.locator("option", { hasText: "選擇治具..." }) });
  const quantity = page.getByRole("row").filter({ has: picker }).getByRole("spinbutton");

  // 預先填好 0 的話，選了治具、忘了填數量，按儲存就把那種治具的庫存盤成 0
  await expect(quantity).toHaveValue("");

  // 以前沒選治具的這一筆會被丟掉，畫面卻說「已更新」
  await quantity.fill("3");
  await page.getByRole("button", { name: "儲存", exact: true }).click();
  await expect(page.getByText("新增的第 1 筆還沒選治具")).toBeVisible();
  expect(writes).toEqual([]);

  await quantity.fill("");
  await picker.selectOption({ label: "HDMI / 2.1" });
  await page.getByRole("button", { name: "儲存", exact: true }).click();
  await expect(page.getByText("盤點數量必須是 0 以上的整數：HDMI 2.1")).toBeVisible();
  expect(writes).toEqual([]);

  await quantity.fill("3");
  await page.getByRole("button", { name: "儲存", exact: true }).click();
  await expect(page.getByText("已更新")).toBeVisible();
  await page.getByRole("button", { name: /^最新/ }).click();
  await expect(rowOf(page, "HDMI").getByRole("cell", { name: "3", exact: true })).toBeVisible();
});

test("月盤點把數量清空或填小數時不存，差異欄不出現 NaN", async ({ page }) => {
  await loginAsAdmin(page);
  await openFixturePage(page);
  await page.getByRole("button", { name: /開始月盤點/ }).click();
  const dialog = page.getByRole("dialog", { name: "月盤點" });
  const writes = recordFixtureWrites(page);

  // 種子裡只有 HDMI 沒有東西在外，所以整張清單只有這一格。小數以前會被截成 1 存進去
  for (const value of ["", "1.5"]) {
    await dialog.getByRole("spinbutton").fill(value);
    await expect(dialog.getByText("需重填")).toBeVisible();
    await expect(dialog.getByText("NaN")).toHaveCount(0);
    await dialog.getByRole("button", { name: "完成盤點" }).click();
    const message = page.getByText("盤點數量必須是 0 以上的整數：HDMI 2.1");
    await expect(message).toBeVisible();
    expect(writes).toEqual([]);
    // 關掉這一則，下一輪看到的才是新的那次
    await page.getByRole("button", { name: "關閉通知" }).click();
    await expect(message).toBeHidden();
  }

  await dialog.getByRole("spinbutton").fill("3");
  await dialog.getByRole("button", { name: "完成盤點" }).click();
  await expect(page.getByText("盤點完成：正常 0 、差異 1")).toBeVisible();
});

test("編輯治具把數量清空時不存，並說出是哪一欄", async ({ page }) => {
  await loginAsAdmin(page);
  await openFixturePage(page);
  const row = page.getByRole("row").filter({ hasText: "HDMI" });
  await row.getByRole("button", { name: "編輯", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "編輯治具" });
  // 欄位名稱沒有跟輸入格連在一起，照畫面順序認：現有數量、優先度、缺貨數、單價
  const total = dialog.getByRole("spinbutton").nth(0);
  const shortage = dialog.getByRole("spinbutton").nth(2);
  await expect(total).toHaveValue("4");
  await expect(shortage).toHaveValue("0");
  const writes = recordFixtureWrites(page);

  await total.fill("");
  await dialog.getByRole("button", { name: "儲存" }).click();
  await expect(dialog.getByText("現有數量必須是 0 以上的整數", { exact: true })).toBeVisible();

  await total.fill("5");
  await shortage.fill("");
  await dialog.getByRole("button", { name: "儲存" }).click();
  await expect(dialog.getByText("缺貨數必須是 0 以上的整數", { exact: true })).toBeVisible();
  expect(writes).toEqual([]);

  await shortage.fill("0");
  await dialog.getByRole("button", { name: "儲存" }).click();
  await expect(page.getByText("治具已更新")).toBeVisible();
  await expect(row.getByRole("cell", { name: "5", exact: true }).first()).toBeVisible();
});
