import { test, expect } from "@playwright/test";
import { apiAs } from "../helpers/api.js";
import { resetBackend } from "../helpers/backend.js";
import { loginAsAdmin } from "../helpers/login.js";
import { fillReason, openFixturePage, openLatestBatch } from "../helpers/stocktake.js";

// 每一條都會改動盤點紀錄與庫存，而且斷言的是紀錄筆數，所以每一條都從乾淨的資料開始
test.beforeEach(resetBackend);

// 一次盤點要嘛全部存、要嘛全部不存。
//
// 以前畫面一筆一筆送：月盤點 5 筆壞 1 筆，會存進 4 筆卻說失敗，再按一次變成 9 筆；
// 批次編輯先存了一半，再按儲存時要刪的那筆已經不在，一直回「盤點紀錄不存在」，卡住。
//
// 下面的「途中被借走」是真的用 API 借出去，不是假造的錯誤回應：畫面開著的時候別人借走，
// 正是現場會發生的情況。

/** 用登入後的身分直接打 API，扮演「同一時間的另一個人」。 */
async function otherPerson(page) {
  const send = await apiAs(page);
  return {
    addFixture: (name) => send("POST", "/api/fixtures/", {
      interface_type: name, form_factor: "測試", total_quantity: 5,
    }),
    borrow: (fixtureId) => send("POST", "/api/fixtures/loans", {
      fixture_id: fixtureId, borrower_name: "另一個人", quantity: 1,
    }),
    count: (fixtureId, quantity) =>
      send("POST", `/api/fixtures/${fixtureId}/inventory?actual_quantity=${quantity}`),
    deleteLog: (logId) => send("DELETE", `/api/fixtures/inventory-logs/${logId}?reason=${encodeURIComponent("另一個人刪的")}`),
    fixtures: () => send("GET", "/api/fixtures/"),
    logs: () => send("GET", "/api/fixtures/inventory-logs"),
  };
}

const logsOf = (logs, name) => logs.filter((l) => l.fixture_interface === name);

test("月盤點途中有一種被借走時一筆都不存，填好的數字還在，再送一次每種只有一筆", async ({ page }) => {
  await loginAsAdmin(page);
  const other = await otherPerson(page);
  await other.addFixture("甲治具");
  const taken = await other.addFixture("乙治具");
  await other.addFixture("丙治具");
  const before = (await other.logs()).length;

  await openFixturePage(page);
  await page.getByRole("button", { name: /開始月盤點/ }).click();
  const dialog = page.getByRole("dialog", { name: "月盤點" });
  // HDMI 是種子裡本來就能盤的那一種，加上剛才三種。
  // 每一列沒有角色可以定位，用畫面順序：清單照後端給的順序排，跟治具的輸入格一一對應。
  const countable = (await other.fixtures())
    .filter((f) => f.loaned_quantity === 0 && f.reserved_quantity === 0)
    .map((f) => f.interface_type);
  expect(countable).toEqual(expect.arrayContaining(["HDMI", "甲治具", "乙治具", "丙治具"]));
  const box = (name, list) => dialog.getByRole("spinbutton").nth(list.indexOf(name));
  await expect(dialog.getByRole("spinbutton")).toHaveCount(countable.length);
  await box("甲治具", countable).fill("4");
  await box("丙治具", countable).fill("7");

  await other.borrow(taken.id);
  await dialog.getByRole("button", { name: "完成盤點" }).click();

  // 說得出是哪一種，而且一筆都沒存
  await expect(page.getByText(/乙治具 — 測試 .*借出或預約在外/)).toBeVisible();
  expect((await other.logs()).length).toBe(before);

  // 視窗還開著，填好的數字還在；被借走的那種移到「未納入」，所以可以直接再送
  const remaining = countable.filter((n) => n !== "乙治具");
  await expect(dialog.getByRole("spinbutton")).toHaveCount(remaining.length);
  await expect(dialog.getByText("系統庫存 5・借出 1")).toBeVisible();
  await expect(box("甲治具", remaining)).toHaveValue("4");
  await expect(box("丙治具", remaining)).toHaveValue("7");
  await dialog.getByRole("button", { name: "完成盤點" }).click();
  await expect(page.getByText(`盤點完成：正常 ${remaining.length - 2} 、差異 2`)).toBeVisible();

  const logs = await other.logs();
  expect(logs.length).toBe(before + remaining.length);
  for (const name of remaining) expect(logsOf(logs, name)).toHaveLength(1);
  expect(logsOf(logs, "乙治具")).toHaveLength(0);
  const stock = Object.fromEntries((await other.fixtures()).map((f) => [f.interface_type, f.total_quantity]));
  expect(stock).toMatchObject({ 甲治具: 4, 乙治具: 5, 丙治具: 7 });
});

test("批次編輯新增的那種途中被借走時，修改和刪除也都不存，拿掉那筆就能再送", async ({ page }) => {
  await loginAsAdmin(page);
  const other = await otherPerson(page);
  await openLatestBatch(page);
  const before = await other.logs();

  await page.getByRole("button", { name: "編輯", exact: true }).click();
  await page.getByRole("row").filter({ hasText: "USB-A" }).getByRole("spinbutton").fill("6");
  await fillReason(page, "USB-A Type-A 2.0", "修改", "漏數一件");
  await page.getByRole("row").filter({ hasText: "RJ45" }).getByRole("button", { name: "刪除" }).click();
  await fillReason(page, "RJ45 1GbE", "刪除", "盤錯治具");
  await page.getByRole("button", { name: "＋ 新增一筆" }).click();
  const picker = page.locator("select")
    .filter({ has: page.locator("option", { hasText: "選擇治具..." }) });
  const newRow = page.getByRole("row").filter({ has: picker });
  await picker.selectOption({ label: "HDMI / 2.1" });
  await newRow.getByRole("spinbutton").fill("3");

  const hdmi = (await other.fixtures()).find((f) => f.interface_type === "HDMI");
  await other.borrow(hdmi.id);
  await page.getByRole("button", { name: "儲存", exact: true }).click();

  await expect(page.getByText(/HDMI — 2\.1 .*借出或預約在外/)).toBeVisible();
  expect(await other.logs()).toEqual(before);

  // 還在編輯，剛才改的都在；拿掉被借走的那筆，直接再存
  // 新增那列的選單裡也有 USB-A 這幾個字，所以用列名開頭認，不用 hasText
  await expect(page.getByRole("row", { name: /^USB-A/ }).getByRole("spinbutton")).toHaveValue("6");
  await newRow.getByRole("button", { name: "刪除" }).click();
  await page.getByRole("button", { name: "儲存", exact: true }).click();
  // USB-A 盤到 5、現在庫存 6：只補更正的差額 1 件，補一次就是 7
  await expect(page.getByText("USB-A Type-A 2.0 庫存 6 → 7")).toBeVisible();

  const after = await other.logs();
  expect(after).toHaveLength(before.length - 1);
  expect(logsOf(after, "RJ45")).toHaveLength(0);
  expect(logsOf(after, "USB-A")[0].counted_quantity).toBe(6);
});

test("要刪的紀錄別人已經刪掉時，其他修改照樣存得進去", async ({ page }) => {
  await loginAsAdmin(page);
  const other = await otherPerson(page);
  await openLatestBatch(page);
  const before = await other.logs();

  await page.getByRole("button", { name: "編輯", exact: true }).click();
  await page.getByRole("row").filter({ hasText: "USB-A" }).getByRole("spinbutton").fill("6");
  await fillReason(page, "USB-A Type-A 2.0", "修改", "漏數一件");
  await page.getByRole("row").filter({ hasText: "RJ45" }).getByRole("button", { name: "刪除" }).click();
  await fillReason(page, "RJ45 1GbE", "刪除", "盤錯治具");
  await other.deleteLog(logsOf(before, "RJ45")[0].id);
  await page.getByRole("button", { name: "儲存", exact: true }).click();

  await expect(page.getByText("USB-A Type-A 2.0 庫存 6 → 7")).toBeVisible();
  // 存完就離開編輯，沒有卡住
  await expect(page.getByRole("button", { name: "編輯", exact: true })).toBeVisible();
  expect(logsOf(await other.logs(), "USB-A")[0].counted_quantity).toBe(6);
});

test("要修改的紀錄別人已經刪掉時，說出是哪一種，刪掉那一列就能存，不會刪到別人的", async ({ page }) => {
  await loginAsAdmin(page);
  const other = await otherPerson(page);
  await openLatestBatch(page);
  const before = await other.logs();

  await page.getByRole("button", { name: "編輯", exact: true }).click();
  await page.getByRole("row").filter({ hasText: "USB-A" }).getByRole("spinbutton").fill("6");
  await fillReason(page, "USB-A Type-A 2.0", "修改", "漏數一件");
  const rj45 = page.getByRole("row").filter({ hasText: "RJ45" });
  await rj45.getByRole("spinbutton").fill("8");
  await fillReason(page, "RJ45 1GbE", "修改", "漏數");
  // 刪掉的編號會發給下一筆，所以另一個人接著盤的 HDMI 會拿到 RJ45 原本的編號
  const reusedId = logsOf(before, "RJ45")[0].id;
  await other.deleteLog(reusedId);
  await other.count((await other.fixtures()).find((f) => f.interface_type === "HDMI").id, 4);
  expect(logsOf(await other.logs(), "HDMI")[0].id).toBe(reusedId);
  await page.getByRole("button", { name: "儲存", exact: true }).click();

  await expect(page.getByText(/RJ45 — 1GbE .*盤點紀錄已經被刪除/)).toBeVisible();
  expect(logsOf(await other.logs(), "USB-A")[0].counted_quantity).toBe(5);

  await rj45.getByRole("button", { name: "刪除" }).click();
  await fillReason(page, "RJ45 1GbE", "刪除", "紀錄已經不在");
  await page.getByRole("button", { name: "儲存", exact: true }).click();
  await expect(page.getByText("USB-A Type-A 2.0 庫存 6 → 7")).toBeVisible();
  // 照訊息刪掉那一列，不能連別人剛盤的那筆一起刪
  expect(logsOf(await other.logs(), "HDMI")).toHaveLength(1);
});

test("刪除此批次時有一筆別人已經刪掉，其餘照樣刪完並說出實際刪了幾筆", async ({ page }) => {
  await loginAsAdmin(page);
  const other = await otherPerson(page);
  await openLatestBatch(page);
  const before = await other.logs();
  await other.deleteLog(logsOf(before, "RJ45")[0].id);

  await page.getByRole("button", { name: "刪除此批次" }).click();
  const dialog = page.getByRole("dialog", { name: "刪除盤點紀錄" });
  await dialog.getByRole("textbox", { name: "刪除原因" }).fill("整批盤錯");
  await dialog.getByRole("button", { name: "刪除", exact: true }).click();

  await expect(page.getByText(`已刪除 ${before.length - 1} 筆紀錄，另外 1 筆先前已經被刪除`)).toBeVisible();
  expect(await other.logs()).toHaveLength(0);
  await expect(page.getByText("目前無盤點紀錄")).toBeVisible();
});

test("刪除此批次途中失敗時一筆都不刪", async ({ page }) => {
  await loginAsAdmin(page);
  const other = await otherPerson(page);
  await openLatestBatch(page);
  const before = await other.logs();

  // 只弄壞第一個寫入請求：一筆一筆刪的話，剩下幾筆會照樣刪掉
  let broken = false;
  await page.route("**/api/fixtures/inventory-logs/**", (route) => {
    if (broken || route.request().method() === "GET") return route.continue();
    broken = true;
    return route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
  });
  await page.getByRole("button", { name: "刪除此批次" }).click();
  const dialog = page.getByRole("dialog", { name: "刪除盤點紀錄" });
  await dialog.getByRole("textbox", { name: "刪除原因" }).fill("整批盤錯");
  await dialog.getByRole("button", { name: "刪除", exact: true }).click();

  await expect(page.getByText("刪除失敗")).toBeVisible();
  expect(await other.logs()).toEqual(before);

  // 視窗和填好的原因都還在，直接再按一次就好
  await expect(dialog.getByRole("textbox", { name: "刪除原因" })).toHaveValue("整批盤錯");
  await dialog.getByRole("button", { name: "刪除", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(await other.logs()).toHaveLength(0);
});
