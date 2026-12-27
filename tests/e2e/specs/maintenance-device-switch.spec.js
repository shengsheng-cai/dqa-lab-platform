import { test, expect } from "@playwright/test";

import { apiAs } from "../helpers/api.js";
import { resetBackend } from "../helpers/backend.js";
import { hold, settle } from "../helpers/hold.js";
import { loginAsAdmin } from "../helpers/login.js";
import { newButton } from "../helpers/maintenance.js";

test.beforeAll(resetBackend);

const SLOW = "CH-04";
const NEXT = "CH-05";

// 兩台各放一筆認得出來的紀錄：校驗認間隔天數，維護認說明
const MARK = {
  [SLOW]: { days: 304, note: "CH-04 的維護" },
  [NEXT]: { days: 305, note: "CH-05 的維護" },
};

const calibrationMark = (device) => `${MARK[device].days}天`;

// 校驗與維護兩張表共用同一段讀取、存檔與刪除的程式，所以多半只測維護這張
const maintenanceMark = (device) => MARK[device].note;
const listPath = (device) => `/api/devices/${device}/maintenances`;

const cell = (page, name) => page.getByRole("cell", { name, exact: true });

const selectDevice = (page, device) =>
  page.getByRole("button", { name: device, exact: true }).filter({ visible: true }).click();

test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage();
  await loginAsAdmin(page);
  const api = await apiAs(page);
  const date = new Date().toISOString();
  for (const [device, { days, note }] of Object.entries(MARK)) {
    await api("POST", `/api/devices/${device}/calibrations`, {
      calibration_date: date, next_calibration_date: date, interval_days: days, result: "pass", created_by: "E2E",
    });
    await api("POST", `/api/devices/${device}/maintenances`, {
      maintenance_date: date, maintenance_type: "inspection", description: note, performed_by: "E2E",
    });
  }
  await page.close();
});

test.beforeEach(async ({ page }) => {
  await loginAsAdmin(page);
  await page.getByRole("button", { name: "維護", exact: true }).click();
  await expect(page.getByText("校驗紀錄", { exact: true })).toBeVisible();
});

const serverError = (route) => route.fulfill({ status: 500, contentType: "application/json", body: "{}" });

test("上一台的資料晚到，不會蓋掉目前這台", async ({ page }) => {
  const releaseSlow = await hold(page, "GET", listPath(SLOW));
  await selectDevice(page, SLOW);
  await selectDevice(page, NEXT);
  await expect(cell(page, maintenanceMark(NEXT))).toBeVisible();

  await releaseSlow();
  await settle(page);
  await expect(cell(page, maintenanceMark(NEXT))).toBeVisible();
  await expect(cell(page, maintenanceMark(SLOW))).toHaveCount(0);
});

test("上一台晚到的失敗，不會讓還在載入的這台說成讀取失敗或沒有紀錄", async ({ page }) => {
  const releaseSlow = await hold(page, "GET", listPath(SLOW), serverError);
  const releaseNext = await hold(page, "GET", listPath(NEXT));
  await selectDevice(page, SLOW);
  await selectDevice(page, NEXT);

  await releaseSlow();
  await settle(page);
  await expect(page.getByText("載入中…").filter({ visible: true })).toHaveCount(1);
  await expect(page.getByText("伺服器錯誤（500）")).toHaveCount(0);
  await expect(page.getByText("尚無維護紀錄")).toHaveCount(0);

  await releaseNext();
  await expect(cell(page, maintenanceMark(NEXT))).toBeVisible();
});

test("換走又馬上換回來，重讀期間寫載入中，不是上一次的失敗", async ({ page }) => {
  await page.route(`**${listPath(SLOW)}`, serverError);
  await selectDevice(page, SLOW);
  await expect(page.getByText("伺服器錯誤（500）")).toBeVisible();
  await page.unroute(`**${listPath(SLOW)}`);

  const releaseSlow = await hold(page, "GET", listPath(SLOW));
  await hold(page, "GET", listPath(NEXT));
  await selectDevice(page, NEXT);
  await selectDevice(page, SLOW);
  await expect(page.getByText("伺服器錯誤（500）")).toHaveCount(0);
  await expect(page.getByText("載入中…").filter({ visible: true })).toHaveCount(1);

  await releaseSlow();
  await expect(cell(page, maintenanceMark(SLOW))).toBeVisible();
});

// 存檔還沒回來就按 Esc 換設備：存完會重抓，抓的必須是目前這台，不是存檔時那台。
// 這時晚到的那份反而是最後送出的，所以只認「最後一次請求」擋不住。
test("存檔途中換到別台，存完不會換回原本那台的紀錄", async ({ page }) => {
  await selectDevice(page, SLOW);
  await expect(cell(page, calibrationMark(SLOW))).toBeVisible();

  const releaseSave = await hold(page, "POST", `/api/devices/${SLOW}/calibrations`);
  await page.getByText("校驗紀錄", { exact: true }).locator("..").getByRole("button", { name: "+ 新增" }).click();
  const dialog = page.getByRole("dialog", { name: `新增校驗紀錄 — ${SLOW}` });
  await dialog.getByRole("button", { name: "儲存", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await selectDevice(page, NEXT);
  await expect(cell(page, calibrationMark(NEXT))).toBeVisible();

  const refetched = page.waitForResponse((res) =>
    res.request().method() === "GET" && /\/calibrations$/.test(new URL(res.url()).pathname));
  await releaseSave();
  await expect(page.getByText("新增成功", { exact: true })).toBeVisible();
  await (await refetched).finished();
  await settle(page);
  await expect(cell(page, calibrationMark(NEXT))).toBeVisible();
  await expect(cell(page, calibrationMark(SLOW))).toHaveCount(0);
});

// 上一台還沒存完或刪完就換到別台開了新視窗：晚完成的那次只能關自己的視窗，
// 不能把後來開的也關掉，填到一半的內容會跟著不見。
const rowOf = (page, name) => page.getByRole("row").filter({ has: cell(page, name) });

/** 現建一筆維護紀錄給測試自己用，不動其他測試在認的那幾筆。回傳編號。 */
async function addRecord(page, device, text) {
  const api = await apiAs(page);
  const { id } = await api("POST", listPath(device), {
    maintenance_date: new Date().toISOString(), maintenance_type: "inspection", description: text, performed_by: "E2E",
  });
  return id;
}

const openNew = (page) => newButton(page, { title: "維護紀錄" }).click();

test("新增維護紀錄存檔途中到別台開新表單，存完不會把它關掉", async ({ page }) => {
  await selectDevice(page, SLOW);
  await expect(cell(page, maintenanceMark(SLOW))).toBeVisible();
  const releaseSave = await hold(page, "POST", listPath(SLOW));
  await openNew(page);
  const slowForm = page.getByRole("dialog", { name: `新增維護紀錄 — ${SLOW}` });
  await slowForm.getByPlaceholder("維護內容說明", { exact: true }).fill("上一台的內容");
  await slowForm.getByPlaceholder("王工程師").fill("E2E");
  await slowForm.getByRole("button", { name: "儲存", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(slowForm).toBeHidden();

  await selectDevice(page, NEXT);
  await expect(cell(page, maintenanceMark(NEXT))).toBeVisible();
  await openNew(page);
  const nextForm = page.getByRole("dialog", { name: `新增維護紀錄 — ${NEXT}` });
  const field = nextForm.getByPlaceholder("維護內容說明", { exact: true });
  await field.fill("填到一半");

  await releaseSave();
  await expect(page.getByText("新增成功", { exact: true })).toBeVisible();
  await settle(page);
  await expect(nextForm).toBeVisible();
  await expect(field).toHaveValue("填到一半");
  await expect(nextForm.getByRole("button", { name: "儲存", exact: true })).toBeEnabled();
});

test("刪除維護紀錄途中到別台開刪除確認，刪完不會把它關掉", async ({ page }) => {
  const text = "E2E 第 341 筆";
  const id = await addRecord(page, SLOW, text);
  await selectDevice(page, SLOW);
  const releaseDelete = await hold(page, "DELETE", `${listPath(SLOW)}/${id}`);
  await rowOf(page, text).getByRole("button", { name: "刪除" }).click();
  const confirm = page.getByRole("dialog", { name: "刪除維護紀錄" });
  await confirm.getByRole("button", { name: "刪除", exact: true }).click();
  await confirm.getByRole("button", { name: "取消", exact: true }).click();
  await expect(confirm).toBeHidden();

  await selectDevice(page, NEXT);
  await rowOf(page, maintenanceMark(NEXT)).getByRole("button", { name: "刪除" }).click();
  await expect(confirm).toContainText(`設備：${NEXT}`);

  await releaseDelete();
  await expect(page.getByText("已刪除", { exact: true })).toBeVisible();
  await settle(page);
  await expect(confirm).toContainText(`設備：${NEXT}`);
  await expect(confirm.getByRole("button", { name: "刪除", exact: true })).toBeEnabled();
});

// 視窗不再被關掉之後才會碰到：存檔途中重開同一筆，帶出來的是改之前的內容，存完再儲存就寫回去
test("維護紀錄還沒存完時，同一筆不能再按編輯，別筆可以", async ({ page }) => {
  const text = "E2E 第 342 筆";
  const id = await addRecord(page, SLOW, text);
  await selectDevice(page, SLOW);
  const releaseSave = await hold(page, "PUT", `${listPath(SLOW)}/${id}`);
  const edit = rowOf(page, text).getByRole("button", { name: "編輯" });
  await edit.click();
  const dialog = page.getByRole("dialog", { name: `編輯維護紀錄 — ${SLOW}` });
  await dialog.getByRole("button", { name: "儲存", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // 焦點要還給原本那顆，鍵盤使用者才不會掉回頁面最上面；但按了不能開
  await expect(edit).toBeFocused();
  await expect(edit).toBeDisabled();
  await page.keyboard.press("Enter");
  await settle(page);
  await expect(dialog).toBeHidden();
  await expect(rowOf(page, maintenanceMark(SLOW)).getByRole("button", { name: "編輯" })).toBeEnabled();

  await releaseSave();
  await expect(page.getByText("更新成功", { exact: true })).toBeVisible();
  await expect(edit).toBeEnabled();
});

// 刪除鈕與確認內容兩張表各寫一份，其他刪除測試都用維護，這條改用校驗
test("校驗紀錄還沒刪完又開同一筆的刪除確認，刪完會一起關掉", async ({ page }) => {
  const api = await apiAs(page);
  const date = new Date().toISOString();
  const path = `/api/devices/${SLOW}/calibrations`;
  const { id } = await api("POST", path, {
    calibration_date: date, next_calibration_date: date, interval_days: 343, result: "pass", created_by: "E2E",
  });
  await selectDevice(page, SLOW);
  const row = rowOf(page, "343天");
  const shownDate = (await row.getByRole("cell").first().innerText()).trim();
  const releaseDelete = await hold(page, "DELETE", `${path}/${id}`);
  const remove = row.getByRole("button", { name: "刪除" });
  await remove.click();
  const confirm = page.getByRole("dialog", { name: "刪除校驗紀錄" });
  await expect(confirm).toContainText(`設備：${SLOW}`);
  await expect(confirm).toContainText(`校驗日期：${shownDate}`);
  await confirm.getByRole("button", { name: "刪除", exact: true }).click();
  await confirm.getByRole("button", { name: "取消", exact: true }).click();
  await remove.click();
  await expect(confirm).toBeVisible();

  await releaseDelete();
  await expect(page.getByText("已刪除", { exact: true })).toBeVisible();
  await expect(confirm).toBeHidden();
  await expect(row).toHaveCount(0);
});
