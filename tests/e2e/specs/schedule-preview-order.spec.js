import { test, expect } from "@playwright/test";

import { resetBackend } from "../helpers/backend.js";
import { routeOnce, settle } from "../helpers/hold.js";
import { loginAsAdmin } from "../helpers/login.js";

test.beforeAll(resetBackend);

const PREVIEW = "**/api/schedules/preview?*";

/** 扣住下一次預估時間的請求。呼叫回傳的函式才放行，並等瀏覽器真的收到，回傳收到的內容。 */
async function holdNextPreview(page) {
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  let markSent;
  const sent = new Promise((resolve) => { markSent = resolve; });
  await routeOnce(page, PREVIEW, async (route) => {
    markSent(route.request());
    await gate;
    await route.continue();
  });
  return async () => {
    const request = await sent;
    open();
    const response = await request.response();
    await response.finished();
    return response.json();
  };
}

const condition = (dialog, name) => dialog.getByRole("checkbox", { name });
const endTime = (dialog) => dialog.getByText(/預計結束：/);

test.beforeEach(async ({ page }) => {
  await loginAsAdmin(page);
  await page.getByRole("button", { name: /^排程/ }).click();
});

async function openNewSchedule(page) {
  await page.getByRole("button", { name: "+ 申請排程" }).click();
  return page.getByRole("dialog", { name: "申請排程" });
}

test("先選的條件預估時間晚回來，不會蓋掉目前選擇的", async ({ page }) => {
  const dialog = await openNewSchedule(page);
  const releaseFirst = await holdNextPreview(page);
  await condition(dialog, /低溫儲存 Test Ab：-25°C/).check();
  const second = page.waitForResponse(PREVIEW);
  await condition(dialog, /低溫儲存 Test Ab：-40°C/).check();
  const current = await (await second).json();
  await expect(endTime(dialog)).toBeVisible();
  const shown = await endTime(dialog).innerText();

  const stale = await releaseFirst();
  // 兩次的結束時間要真的不同，不然蓋掉了也看不出來
  expect(stale.end_time).not.toBe(current.end_time);
  await settle(page);
  await expect(endTime(dialog)).toHaveText(shown);
});

test("先選的條件預估時間回來時，目前選擇的還在算就繼續寫計算中", async ({ page }) => {
  const dialog = await openNewSchedule(page);
  // 後掛的先接：第一次的請求由 releaseFirst 扣住，第二次的由 releaseSecond 扣住
  const releaseSecond = await holdNextPreview(page);
  const releaseFirst = await holdNextPreview(page);
  await condition(dialog, /低溫儲存 Test Ab：-25°C/).check();
  await condition(dialog, /低溫儲存 Test Ab：-40°C/).check();

  await releaseFirst();
  await settle(page);
  await expect(dialog.getByText("計算預估時間中")).toBeVisible();
  await expect(endTime(dialog)).toHaveCount(0);

  await releaseSecond();
  await expect(endTime(dialog)).toBeVisible();
});

test("排程詳情連換兩台設備，先選那台的預估時間晚回來，不會蓋掉目前選的那台", async ({ page }) => {
  await page.getByRole("row").filter({ hasText: "待審核" }).first().click();
  const dialog = page.getByRole("dialog", { name: "排程詳情" });
  const device = dialog.getByRole("combobox");
  const shownDevice = dialog.getByText("指定設備", { exact: true }).first().locator("..");
  // 打開時會先算一次，等它算完再扣，扣到的才是換設備那次
  await expect(shownDevice).toContainText(/CH-0\d/);

  const releaseFirst = await holdNextPreview(page);
  await device.selectOption("CH-02");
  await device.selectOption("CH-04");
  await expect(shownDevice).toContainText("CH-04");

  const stale = await releaseFirst();
  expect(stale.device_id).toBe("CH-02");
  await settle(page);
  await expect(shownDevice).toContainText("CH-04");
});
