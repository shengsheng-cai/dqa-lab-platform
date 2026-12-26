import { test, expect } from "@playwright/test";
import { apiAs } from "../helpers/api.js";
import { resetBackend } from "../helpers/backend.js";
import { hold } from "../helpers/hold.js";
import { loginAsAdmin } from "../helpers/login.js";
import { fillReason, openLatestBatch, rowOf } from "../helpers/stocktake.js";

// 每一條都會改動或刪除盤點紀錄，所以每一條都從乾淨的資料開始
test.beforeEach(resetBackend);

// 盤完可以改，但一定要說為什麼。
//
// 以前改完數字直接就存，庫存跟著變，紀錄上看不出改過；
// 刪除也不問，稽核日誌只寫「刪除盤點紀錄 #編號」，看不出刪掉的是哪個數字。

const USB_A = "USB-A Type-A 2.0";
const RJ45 = "RJ45 1GbE";
const startEdit = (page) => page.getByRole("button", { name: "編輯", exact: true }).click();
const save = (page) => page.getByRole("button", { name: "儲存", exact: true }).click();
const deleteDialog = (page) => page.getByRole("dialog", { name: "刪除盤點紀錄" });

test("改一筆、刪一筆都沒填原因時說出是哪兩筆，補齊後才存得進去", async ({ page }) => {
  await loginAsAdmin(page);
  const send = await apiAs(page);
  await openLatestBatch(page);
  const before = await send("GET", "/api/fixtures/inventory-logs");

  await startEdit(page);
  await rowOf(page, USB_A).getByRole("spinbutton").fill("6");
  await rowOf(page, RJ45).getByRole("button", { name: "刪除" }).click();
  await save(page);
  await expect(page.getByText(new RegExp(`還沒填修改或刪除的原因：.*${USB_A}`))).toBeVisible();
  await expect(page.getByText(new RegExp(`還沒填修改或刪除的原因：.*${RJ45}`))).toBeVisible();

  // 只填空格不算有填
  await fillReason(page, USB_A, "修改", "漏數一件");
  await fillReason(page, RJ45, "刪除", "   ");
  await save(page);
  await expect(page.getByText(`還沒填修改或刪除的原因：${RJ45}`, { exact: true })).toBeVisible();
  expect(await send("GET", "/api/fixtures/inventory-logs")).toEqual(before);

  // 沒改的那幾筆沒有原因可填，也不會擋住存檔
  await expect(page.getByRole("textbox", { name: /原因$/ })).toHaveCount(2);
  await fillReason(page, RJ45, "刪除", "盤錯治具");
  await save(page);
  await expect(page.getByText(`${USB_A} 庫存 6 → 7`)).toBeVisible();
  await expect(rowOf(page, RJ45)).toHaveCount(0);

  const [deleted] = (await send("GET", "/api/audit-logs")).filter((a) => a.action === "INVENTORY_LOG_DELETE");
  expect(deleted.detail).toContain("RJ45 — 1GbE");
  expect(deleted.detail).toContain("原因：盤錯治具");
});

test("同一筆改兩次，紀錄上兩次都看得到，重新打開頁面也還在", async ({ page }) => {
  await loginAsAdmin(page);
  await openLatestBatch(page);

  for (const [quantity, reason] of [["6", "漏數一件"], ["4", "拿到別種的"]]) {
    await startEdit(page);
    await rowOf(page, USB_A).getByRole("spinbutton").fill(quantity);
    // 上一次填的原因不能留到這一次
    await expect(page.getByRole("textbox", { name: `${USB_A} 的修改原因` })).toHaveValue("");
    await fillReason(page, USB_A, "修改", reason);
    await save(page);
    await expect(page.getByRole("button", { name: "編輯", exact: true })).toBeVisible();
  }

  const expectHistory = async () => {
    await expect(rowOf(page, USB_A)).toContainText(/5 → 6・admin・20\d\d.*・原因：漏數一件/);
    await expect(rowOf(page, USB_A)).toContainText(/6 → 4・admin・20\d\d.*・原因：拿到別種的/);
    await expect(rowOf(page, RJ45)).not.toContainText("原因");
  };
  await expectHistory();
  await page.reload();
  await openLatestBatch(page);
  await expectHistory();
});

test("刪除此批次沒填原因時就地說出來、一筆都不刪", async ({ page }) => {
  await loginAsAdmin(page);
  const send = await apiAs(page);
  await openLatestBatch(page);
  const before = await send("GET", "/api/fixtures/inventory-logs");

  await page.getByRole("button", { name: "刪除此批次" }).click();
  await deleteDialog(page).getByRole("button", { name: "刪除", exact: true }).click();
  await expect(deleteDialog(page).getByRole("alert")).toHaveText("請填刪除原因");
  expect(await send("GET", "/api/fixtures/inventory-logs")).toEqual(before);

  await deleteDialog(page).getByRole("textbox", { name: "刪除原因" }).fill("整批盤錯");
  await deleteDialog(page).getByRole("button", { name: "刪除", exact: true }).click();
  await expect(page.getByText(`已刪除 ${before.length} 筆紀錄`)).toBeVisible();
  await expect(deleteDialog(page)).toHaveCount(0);

  const audits = (await send("GET", "/api/audit-logs")).filter((a) => a.action === "INVENTORY_LOG_DELETE");
  expect(audits).toHaveLength(before.length);
  for (const audit of audits) expect(audit.detail).toContain("原因：整批盤錯");
});

test("前一批晚刪完，不會關掉另一批正在填原因的視窗", async ({ page }) => {
  // 種子只有一批，把其中一筆的時間改早，畫面上就會有兩批
  await page.route("**/api/fixtures/inventory-logs", async (route) => {
    const response = await route.fetch();
    const logs = await response.json();
    await route.fulfill({
      response,
      json: logs.map((l) => (l.fixture_interface === "RJ45" ? { ...l, counted_at: "2026-01-02T03:04:05" } : l)),
    });
  });
  const release = await hold(page, "POST", "/api/fixtures/inventory-logs/batch");
  await loginAsAdmin(page);
  await openLatestBatch(page);

  await page.getByRole("button", { name: "刪除此批次" }).first().click();
  await deleteDialog(page).getByRole("textbox", { name: "刪除原因" }).fill("整批盤錯");
  await deleteDialog(page).getByRole("button", { name: "刪除", exact: true }).click();
  await deleteDialog(page).getByRole("button", { name: "取消" }).click();
  await page.getByRole("button", { name: "刪除此批次" }).click();
  await deleteDialog(page).getByRole("textbox", { name: "刪除原因" }).fill("填到一半");

  await release();
  await expect(page.getByText(/已刪除 \d+ 筆紀錄/)).toBeVisible();
  await expect(deleteDialog(page).getByRole("textbox", { name: "刪除原因" })).toHaveValue("填到一半");
});

test("填好修改原因後改按刪除，要重新填刪除原因", async ({ page }) => {
  await loginAsAdmin(page);
  await openLatestBatch(page);

  await startEdit(page);
  await rowOf(page, USB_A).getByRole("spinbutton").fill("6");
  await fillReason(page, USB_A, "修改", "漏數一件");
  await rowOf(page, USB_A).getByRole("button", { name: "刪除" }).click();

  await expect(page.getByRole("textbox", { name: `${USB_A} 的刪除原因` })).toHaveValue("");
});

test("刪除原因很長時，稽核紀錄上整段都看得到", async ({ page }) => {
  const reason = "這一筆是上個月離職的人用舊表格盤的，數字跟現場對不起來，已經跟倉庫的人重新確認過並另外盤了一次";
  await loginAsAdmin(page);
  await openLatestBatch(page);
  await startEdit(page);
  await rowOf(page, RJ45).getByRole("button", { name: "刪除" }).click();
  await fillReason(page, RJ45, "刪除", reason);
  await save(page);
  await expect(rowOf(page, RJ45)).toHaveCount(0);

  await page.getByRole("button", { name: "設備", exact: true }).click();
  await page.getByRole("button", { name: "📋 紀錄" }).click();
  await page.getByRole("button", { name: "稽核紀錄" }).click();
  const detail = page.getByRole("cell", { name: reason });
  await expect(detail).toBeVisible();
  // 被截成「…」時文字仍在 DOM 裡，要量寬度才看得出來
  expect(await detail.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});
