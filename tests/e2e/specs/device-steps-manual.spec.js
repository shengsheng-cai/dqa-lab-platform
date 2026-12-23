import { test, expect } from "@playwright/test";
import { resetBackend } from "../helpers/backend.js";
import { loginAsAdmin, loginAsGuest } from "../helpers/login.js";

// 這幾條會改設備狀態（開手動、勾步驟），每條都從乾淨的資料開始，不吃前一條的殘留。
test.beforeEach(resetBackend);

// demo 重灌後 CH-01 在高溫停留（步驟 1、2 做過了）、CH-02 在低溫停留（1、2、3 做過了），
// 兩台都要跑好幾個小時，測試期間不會自己往下走。
async function openDevice(page, device) {
  await page.getByText(device, { exact: true }).filter({ visible: true }).first().click();
  await expect(page.locator("section.operation-box").first()).toContainText(`${device} — 執行中`);
}

const manualToggle = (page, name) => page.getByRole("button", { name, exact: true });
const step = (page, n) => page.getByRole("checkbox", { name: new RegExp(`^Step ${n}\\.`) });

test("手動模式每台各自記：開了 CH-01，CH-02 仍是自動", async ({ page }) => {
  await loginAsAdmin(page);
  await openDevice(page, "CH-01");
  await manualToggle(page, "🔒 自動").click();
  await expect(manualToggle(page, "🔓 手動中")).toBeVisible();

  await openDevice(page, "CH-02");
  await expect(manualToggle(page, "🔒 自動")).toBeVisible();
  await expect(manualToggle(page, "🔓 手動中")).toBeHidden();

  await openDevice(page, "CH-01");
  await expect(manualToggle(page, "🔓 手動中")).toBeVisible();
});

test("管理者勾的步驟，另一個瀏覽器與重新整理後都看得到", async ({ page, browser }) => {
  await loginAsAdmin(page);
  await openDevice(page, "CH-01");
  await expect(step(page, 2)).toBeChecked();
  await expect(step(page, 3)).not.toBeChecked();

  // 另一個瀏覽器用訪客登入：同一個帳號再登入一次，會讓前一個瀏覽器的登入失效
  const guestContext = await browser.newContext();
  const guest = await guestContext.newPage();
  await loginAsGuest(guest);
  await guest.getByText("CH-01", { exact: true }).filter({ visible: true }).first().click();
  await expect(step(guest, 2)).toBeChecked();
  await expect(step(guest, 3)).not.toBeChecked();

  await manualToggle(page, "🔒 自動").click();
  await expect(manualToggle(page, "🔓 手動中")).toBeVisible();
  // 步驟 3 已經輪到、設備也在手動模式，訪客還是不能勾
  await expect(step(page, 3)).toBeEnabled();
  await expect(step(guest, 3)).toBeDisabled();

  await step(page, 3).click();
  await expect(step(page, 3)).toBeChecked();
  await expect(step(guest, 3)).toBeChecked();
  await guestContext.close();

  await page.reload();
  await openDevice(page, "CH-01");
  await expect(step(page, 3)).toBeChecked();
  await expect(manualToggle(page, "🔓 手動中")).toBeVisible();
});

test("取消步驟會連後面的一起清掉，不會自己又勾回來", async ({ page }) => {
  await loginAsAdmin(page);
  await openDevice(page, "CH-02");
  await expect(step(page, 3)).toBeChecked();
  await manualToggle(page, "🔒 自動").click();

  await step(page, 2).click();
  const dialog = page.getByRole("dialog", { name: "取消步驟" });
  await dialog.getByRole("button", { name: "確認" }).click();
  await expect(step(page, 2)).not.toBeChecked();
  await expect(step(page, 3)).not.toBeChecked();

  // 設備每秒推一次狀態，等幾輪確認沒有被勾回來
  await page.waitForTimeout(3000);
  await expect(step(page, 1)).toBeChecked();
  await expect(step(page, 2)).not.toBeChecked();
  await expect(step(page, 3)).not.toBeChecked();
});

test("存不進去時步驟不會打勾，而且說得出原因", async ({ page }) => {
  await loginAsAdmin(page);
  await openDevice(page, "CH-01");
  await manualToggle(page, "🔒 自動").click();
  await expect(manualToggle(page, "🔓 手動中")).toBeVisible();

  await page.route("**/api/devices/CH-01/progress", (route) =>
    route.fulfill({ status: 400, json: { detail: "設備未在執行中" } }));
  await step(page, 3).click();

  await expect(page.getByRole("status")).toContainText("設備未在執行中");
  await expect(step(page, 3)).not.toBeChecked();
});
