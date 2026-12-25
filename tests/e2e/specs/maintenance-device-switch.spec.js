import { test, expect } from "@playwright/test";

import { apiAs } from "../helpers/api.js";
import { resetBackend } from "../helpers/backend.js";
import { loginAsAdmin } from "../helpers/login.js";

test.beforeAll(resetBackend);

const SLOW = "CH-04";
const NEXT = "CH-05";

// 兩台各放一筆認得出來的紀錄：校驗認間隔天數，維護認說明
const MARK = {
  [SLOW]: { days: 304, note: "CH-04 的維護" },
  [NEXT]: { days: 305, note: "CH-05 的維護" },
};

const calibrationMark = (device) => `${MARK[device].days}天`;

const TABLES = [
  { kind: "calibrations", mark: calibrationMark, empty: "尚無校驗紀錄" },
  { kind: "maintenances", mark: (device) => MARK[device].note, empty: "尚無維護紀錄" },
];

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

// 瀏覽器收到回應之後，程式還要一點時間才會寫到畫面上。要確認「舊資料沒有出現」之前先等這一下，
// 馬上檢查會看到還沒被蓋掉的樣子，改壞了照樣會綠。
const settle = (page) => page.waitForTimeout(300);

/** 扣住符合的請求不讓它回來。呼叫回傳的函式才放行，並等瀏覽器真的收到。 */
async function hold(page, method, path, respond = (route) => route.continue()) {
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  const matches = (request) => request.method() === method && new URL(request.url()).pathname === path;
  const sent = page.waitForRequest(matches);
  await page.route(`**${path}`, async (route) => {
    if (matches(route.request())) await gate;
    await respond(route);
  });
  return async () => {
    const request = await sent;
    open();
    await (await request.response()).finished();
  };
}

for (const { kind, mark, empty } of TABLES) {
  const path = (device) => `/api/devices/${device}/${kind}`;

  test(`${kind}：上一台的資料晚到，不會蓋掉目前這台`, async ({ page }) => {
    const releaseSlow = await hold(page, "GET", path(SLOW));
    await selectDevice(page, SLOW);
    await selectDevice(page, NEXT);
    await expect(cell(page, mark(NEXT))).toBeVisible();

    await releaseSlow();
    await settle(page);
    await expect(cell(page, mark(NEXT))).toBeVisible();
    await expect(cell(page, mark(SLOW))).toHaveCount(0);
  });

  test(`${kind}：上一台晚到的失敗，不會讓還在載入的這台說成讀取失敗或沒有紀錄`, async ({ page }) => {
    const releaseSlow = await hold(page, "GET", path(SLOW), serverError);
    const releaseNext = await hold(page, "GET", path(NEXT));
    await selectDevice(page, SLOW);
    await selectDevice(page, NEXT);

    await releaseSlow();
    await settle(page);
    await expect(page.getByText("載入中…").filter({ visible: true })).toHaveCount(1);
    await expect(page.getByText("伺服器錯誤（500）")).toHaveCount(0);
    await expect(page.getByText(empty)).toHaveCount(0);

    await releaseNext();
    await expect(cell(page, mark(NEXT))).toBeVisible();
  });

  test(`${kind}：換走又馬上換回來，重讀期間寫載入中，不是上一次的失敗`, async ({ page }) => {
    await page.route(`**${path(SLOW)}`, serverError);
    await selectDevice(page, SLOW);
    await expect(page.getByText("伺服器錯誤（500）")).toBeVisible();
    await page.unroute(`**${path(SLOW)}`);

    const releaseSlow = await hold(page, "GET", path(SLOW));
    await hold(page, "GET", path(NEXT));
    await selectDevice(page, NEXT);
    await selectDevice(page, SLOW);
    await expect(page.getByText("伺服器錯誤（500）")).toHaveCount(0);
    await expect(page.getByText("載入中…").filter({ visible: true })).toHaveCount(1);

    await releaseSlow();
    await expect(cell(page, mark(SLOW))).toBeVisible();
  });
}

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
