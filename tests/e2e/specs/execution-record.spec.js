import { test, expect } from "@playwright/test";
import { apiAs } from "../helpers/api.js";
import { resetBackend } from "../helpers/backend.js";
import { devicePanel, manualToggle, openDevice, step } from "../helpers/device.js";
import { loginAsAdmin } from "../helpers/login.js";

// 每條都會在同一台設備上開測試、停測試，各自從乾淨的資料開始。
test.beforeEach(resetBackend);

// 執行紀錄由後端存，畫面只負責顯示。這支盯的是「有人開著設備頁」這件事不會影響紀錄：
// 以前瀏覽器自己判斷測試跑完沒，從別處停掉的測試會被它存成全部完成。
const DEVICE = "CH-05";
const COLD = "iec60068_ab_-40_16h"; // 五步全自動
const HOT = "iec60068_ba_+85_16h";
const BY_HAND = "iec60068_ad_-25_48h"; // 五步全部人工勾

const start = (api, sopId) =>
  api("POST", "/api/sop/start", { sop_id: sopId, device_id: DEVICE, operator: "甲" });

const stop = (api) => api("POST", `/api/stop/${DEVICE}/normal`);

const deviceOf = async (api) =>
  (await api("GET", "/api/devices")).find((d) => d.device_id === DEVICE);

const deviceStatus = async (api) => (await deviceOf(api)).status;

// 剛開始的測試溫度還在常溫附近，停止後一兩秒就會降完溫
const waitIdle = (api) =>
  expect.poll(() => deviceStatus(api), { timeout: 15_000 }).toBe("IDLE");

/** 這台設備的執行紀錄，舊的在前，每筆帶著步驟做到哪。 */
async function records(api) {
  const list = await api("GET", `/api/reports/list?device_id=${DEVICE}`);
  const ids = list.map((e) => e.id).sort((a, b) => a - b);
  return Promise.all(ids.map((id) => api("GET", `/api/sop-executions/${id}`)));
}

/** 等畫面回到待機的測試選擇，再多等幾秒，讓「畫面自己補存」有機會發生。 */
async function expectBackToSelection(page) {
  await expect(devicePanel(page)).toContainText(`${DEVICE} — 待機`);
  await expect(page.getByRole("heading", { name: "選擇測試標準" })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: /^Step \d+\./ })).toHaveCount(0);
  await page.waitForTimeout(3000);
  await expect(page.getByRole("checkbox", { name: /^Step \d+\./ })).toHaveCount(0);
}

function expectOneHonestRecord([started, saved, ...others], done = [true, false, false, false, false]) {
  expect(others).toEqual([]);
  expect(started.steps).toEqual([]);
  expect({ operator: saved.operator, steps: saved.steps.map((s) => s.completed) })
    .toEqual({ operator: started.operator, steps: done });
}

test("開著設備頁時取消進行中的排程：只存一筆，而且不寫成全部完成", async ({ page }) => {
  await loginAsAdmin(page);
  const api = await apiAs(page);
  const { id } = await api("POST", "/api/schedules", {
    project_number: "P-E2E", sample_name: "樣品", standard: "IEC 60068", conditions: [COLD],
  });
  await api("PATCH", `/api/schedules/${id}`, {
    status: "已確認", device_id: DEVICE, start_time: new Date().toISOString(),
  });
  // 開始時間就是現在，後端會自己啟動
  await expect.poll(() => deviceStatus(api), { timeout: 15_000 }).toBe("RUNNING");

  await openDevice(page, DEVICE);
  await expect(step(page, 1)).toBeChecked();
  await api("PATCH", `/api/schedules/${id}`, { status: "已取消" });
  await waitIdle(api);

  await expectBackToSelection(page);
  expectOneHonestRecord(await records(api));
});

test("別人從別處停止測試：只存一筆，操作人員是啟動的人", async ({ page }) => {
  await loginAsAdmin(page);
  const api = await apiAs(page);
  await openDevice(page, DEVICE);
  await start(api, COLD);
  await expect(step(page, 1)).toBeChecked();

  await stop(api);
  await waitIdle(api);

  await expectBackToSelection(page);
  const saved = await records(api);
  expectOneHonestRecord(saved);
  expect(saved[1].operator).toBe("甲");
});

test("看著別台時這台換了測試，切過去是現在這個測試的步驟", async ({ page }) => {
  await loginAsAdmin(page);
  const api = await apiAs(page);
  await openDevice(page, DEVICE);
  await start(api, COLD);
  const first = page.getByRole("heading", { name: /-40°C/ });
  await expect(first).toBeVisible();

  await openDevice(page, "CH-01");
  await stop(api);
  await waitIdle(api);
  await start(api, HOT);
  await openDevice(page, DEVICE);

  await expect(step(page, 1)).toBeChecked();
  await expect(page.getByRole("heading", { name: /\+85°C/ })).toBeVisible();
  await expect(first).toBeHidden();
});

test("上一次提前結束過，下一次中途把步驟勾完也不會提早存檔", async ({ page }) => {
  await loginAsAdmin(page);
  const api = await apiAs(page);
  await openDevice(page, DEVICE);
  await start(api, BY_HAND);
  await expect(step(page, 1)).toBeEnabled();
  // 先離開常溫一點，不然跳過去的下一秒就到常溫，畫面看不到「開始回常溫」那一段
  await expect.poll(async () => (await deviceOf(api)).temperature, { timeout: 40_000 }).toBeLessThan(24.75);
  await api("POST", `/api/devices/${DEVICE}/set-phase`, { phase: "ramp_to_ambient" });
  await page.waitForTimeout(2000);
  expect((await deviceOf(api)).sim_phase).toBe("ramp_to_ambient");
  await stop(api);
  await waitIdle(api);
  const before = (await records(api)).length;

  await start(api, BY_HAND);
  await expect(step(page, 1)).toBeEnabled();
  for (const n of [1, 2, 3, 4, 5]) {
    await api("POST", `/api/devices/${DEVICE}/progress`, { step_id: n, completed: true });
  }
  await expect(step(page, 5)).toBeChecked();
  await page.waitForTimeout(3000);

  expect(await deviceStatus(api)).toBe("RUNNING");
  // 測試還在跑，只多了啟動那一列
  expect((await records(api)).length).toBe(before + 1);
});

test("步驟勾完就能在設備頁儲存、下載報告、補照片，停止後仍只有一筆", async ({ page }) => {
  await loginAsAdmin(page);
  const api = await apiAs(page);
  await openDevice(page, DEVICE);
  await start(api, COLD);
  await manualToggle(page, "🔒 自動").click();
  await expect(manualToggle(page, "🔓 手動中")).toBeVisible();
  const save = page.getByRole("button", { name: "💾 儲存並下載報告（ISO 17025）" });
  await expect(step(page, 1)).toBeChecked();
  await expect(save).toBeHidden();
  for (const n of [2, 3, 4, 5]) {
    await step(page, n).click();
    await expect(step(page, n)).toBeChecked();
  }

  await save.click();
  await expect(page.getByText(/✅ 紀錄已儲存（ID: \d+）/)).toBeVisible();
  expect(await deviceStatus(api)).toBe("RUNNING");
  for (const [name, file] of [["📥 CSV", /^CH-05_iec60068_ab.*\.csv$/], ["📄 PDF（含不確定度）", /^CH-05_iec60068_ab.*\.pdf$/]]) {
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name }).click();
    expect((await download).suggestedFilename()).toMatch(file);
  }
  // 測試後端的照片資料夾跟開發環境是同一個，檔名又只看紀錄編號，真的上傳會蓋掉開發用的照片，
  // 所以攔下來，只驗送到哪一筆
  let uploadedTo = "";
  await page.route("**/api/sop-executions/*/photos", (route) => {
    uploadedTo = new URL(route.request().url()).pathname;
    return route.fulfill({ json: { status: "ok" } });
  });
  await page.getByLabel("📷 上傳測試結束照片", { exact: true }).setInputFiles({
    name: "after.png", mimeType: "image/png", buffer: Buffer.from("photo"),
  });
  await expect(page.getByText("照片已上傳")).toBeVisible();

  await stop(api);
  await waitIdle(api);
  await expectBackToSelection(page);
  const saved = await records(api);
  expectOneHonestRecord(saved, [true, true, true, true, true]);
  expect(uploadedTo).toBe(`/api/sop-executions/${saved[1].id}/photos`);
});
