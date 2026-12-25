import { test, expect } from "@playwright/test";

import { resetBackend } from "../helpers/backend.js";
import { openDevice } from "../helpers/device.js";
import { loginAsAdmin } from "../helpers/login.js";

test.beforeAll(resetBackend);

// demo 資料：CH-05 待機、校驗正常，設備卡上沒有徽章。
const DEVICE = "CH-05";
const ERROR_RED = "rgb(248, 81, 73)";

const badge = (page) => page.getByText("校驗不通過", { exact: true }).filter({ visible: true });

/** 左欄「校驗狀態」裡某一項的那一列。表格也會出現「不通過」，所以從左欄標題往下找。 */
const summaryRow = (page, label) =>
  page.getByText("本欄：校驗狀態", { exact: true }).locator("..")
    .getByText(label, { exact: true }).locator("..");

async function addCalibration(page, result) {
  await page.getByText("校驗紀錄", { exact: true }).locator("..")
    .getByRole("button", { name: "+ 新增" }).click();
  const dialog = page.getByRole("dialog", { name: `新增校驗紀錄 — ${DEVICE}` });
  await dialog.getByRole("combobox").filter({ has: page.getByRole("option", { name: "不通過" }) })
    .selectOption({ label: result });
  await dialog.getByRole("button", { name: "儲存", exact: true }).click();
  await expect(dialog).toBeHidden();
}

// 以前狀態只看下次到期日：今天校驗不通過、下次到期日填一年後，設備卡照樣沒有任何警示。
test("校驗不通過在設備卡與左欄用紅色顯示、不擋啟動，重驗通過就恢復", async ({ page }) => {
  await loginAsAdmin(page);
  await openDevice(page, DEVICE, "待機");
  await expect(badge(page)).toHaveCount(0);

  await test.step("記一筆不通過，左欄立刻多一台", async () => {
    await page.getByRole("button", { name: "維護", exact: true }).click();
    await expect(page.getByText("校驗紀錄", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: DEVICE, exact: true }).filter({ visible: true }).click();
    await addCalibration(page, "不通過");
    await expect(summaryRow(page, "不通過")).toHaveText("不通過1");
    await expect(summaryRow(page, "不通過").getByText("1", { exact: true })).toHaveCSS("color", ERROR_RED);
  });

  await test.step("設備卡掛紅色徽章，仍然可以選測試來啟動", async () => {
    await page.getByRole("button", { name: "設備", exact: true }).click();
    await expect(badge(page)).toHaveCount(1);
    await expect(badge(page)).toHaveCSS("color", ERROR_RED);
    await openDevice(page, DEVICE, "待機");
    await expect(page.getByText("選擇測試標準").filter({ visible: true }).first()).toBeVisible();
  });

  await test.step("同一天重驗通過，警示消失", async () => {
    await page.getByRole("button", { name: "維護", exact: true }).click();
    await addCalibration(page, "通過");
    await expect(summaryRow(page, "不通過")).toHaveText("不通過0");
    await page.getByRole("button", { name: "設備", exact: true }).click();
    await expect(badge(page)).toHaveCount(0);
  });
});
