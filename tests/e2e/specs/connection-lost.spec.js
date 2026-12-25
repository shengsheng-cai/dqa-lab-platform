import { test, expect } from "@playwright/test";
import { resetBackend, startBackend, stopBackend } from "../helpers/backend.js";
import { devicePanel } from "../helpers/device.js";
import { loginAsAdmin } from "../helpers/login.js";

// 後端斷線時，設備卡會停在最後的狀態和溫度，看起來跟正常運轉一模一樣。
// 畫面要說出這是舊資料；但短暫重連、第一次載入都不能閃出這句話。

test.beforeAll(resetBackend);

const NOTICE = /連線中斷.*最後一次收到/;
const notice = (page) => page.getByRole("alert").filter({ hasText: NOTICE });
const runningCard = (page) => page.getByText("執行中", { exact: true }).filter({ visible: true }).first();
// 程式裡超過 5 秒沒收到資料才算斷線，等久一點才證明得了「不會出現」
const PAST_THRESHOLD_MS = 7000;

/** 記下說明有沒有出現過。只在最後看一眼的話，中途閃一下就會漏掉。 */
async function watchNotice(page) {
  await page.addInitScript(() => {
    window.__noticeSeen = false;
    new MutationObserver(() => {
      if (document.body?.textContent.includes("連線中斷")) window.__noticeSeen = true;
    }).observe(document, { childList: true, subtree: true, characterData: true });
  });
  return () => page.evaluate(() => window.__noticeSeen);
}

/**
 * 由 delivers(第幾條連線) 決定那條連線送不送得到資料，回傳目前開過幾條。
 * 第二條之後的溫度換成固定值，才認得出畫面用的是新連線送來的那一份。
 */
async function routeConnections(page, delivers) {
  let opened = 0;
  await page.routeWebSocket(/\/ws\/devices$/, (ws) => {
    const nth = ++opened;
    ws.connectToServer().onMessage((message) => {
      if (!delivers(nth)) return;
      ws.send(nth === 1 ? message
        : JSON.stringify(JSON.parse(message).map((d) => ({ ...d, temperature: 12.3 }))));
    });
  });
  return () => opened;
}
const newTemperature = (page) => page.getByText("12.3°C").filter({ visible: true }).first();

// 網路突然不通時，瀏覽器會以為連線還開著，永遠等不到資料，也不會自己重連。
// 原本那條連線不會再活過來，要換一條新的才救得回來
test("連線看起來還開著、其實已經收不到資料，也要說明並自己換一條連線恢復", async ({ page }) => {
  let firstIsDead = false;
  const opened = await routeConnections(page, (nth) => nth > 1 || !firstIsDead);

  await loginAsAdmin(page);
  await expect(runningCard(page)).toBeVisible();

  firstIsDead = true;
  await expect(notice(page)).toBeVisible();
  await expect(newTemperature(page)).toBeVisible();
  await expect(notice(page)).toBeHidden();
  expect(opened()).toBe(2);
});

test("換上的新連線也收不到資料時，會再換下一條，不會停在那裡", async ({ page }) => {
  await page.clock.install(); // 第一筆資料最多等 15 秒，用快轉的，不用真的等
  let firstIsDead = false;
  const opened = await routeConnections(page, (nth) => (nth === 1 ? !firstIsDead : nth > 2));

  await loginAsAdmin(page);
  await expect(runningCard(page)).toBeVisible();

  firstIsDead = true;
  await expect.poll(opened).toBe(2);
  await expect(notice(page)).toBeVisible();

  await page.clock.fastForward(16_000);
  await expect(newTemperature(page)).toBeVisible();
  await expect(notice(page)).toBeHidden();
  expect(opened()).toBe(3);
});

test("短暫斷線馬上重連，不閃出說明", async ({ page }) => {
  const connections = [];
  await page.routeWebSocket(/\/ws\/devices$/, (ws) => {
    ws.connectToServer();
    connections.push(ws);
  });
  const seen = await watchNotice(page);

  await loginAsAdmin(page);
  await expect(runningCard(page)).toBeVisible();

  const before = connections.length;
  await connections.at(-1).close();
  await expect.poll(() => connections.length).toBeGreaterThan(before);
  await page.waitForTimeout(PAST_THRESHOLD_MS);
  expect(await seen()).toBe(false);
});

test("第一次載入很慢時，不能說成連線中斷", async ({ page }) => {
  // 還沒收過任何資料，就沒有「最後一次收到的資料」可言
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route("**/api/auth/ws-ticket", async (route) => {
    await held;
    await route.continue();
  });
  const seen = await watchNotice(page);

  await loginAsAdmin(page);
  await page.waitForTimeout(PAST_THRESHOLD_MS);
  expect(await seen()).toBe(false);

  release();
  await expect(runningCard(page)).toBeVisible();
  expect(await seen()).toBe(false);
});

// 這條會真的關掉後端，放最後：中途失敗的話，後端就不會再開起來
test("後端關掉時說明連線中斷並留著原本的資料，恢復後說明消失、數字繼續更新", async ({ page }) => {
  test.setTimeout(90_000);
  const updatedAt = page.getByText(/^updated /);
  const goTo = (name) => page.getByRole("button", { name, exact: true }).click();

  await loginAsAdmin(page);
  await expect(devicePanel(page)).toContainText("CH-01 — 執行中");
  await expect(notice(page)).toBeHidden();

  await stopBackend();
  await expect(notice(page)).toBeVisible();
  // 資料留著不清空：設備卡與控制面板都還是斷線前的樣子
  await expect(runningCard(page)).toBeVisible();
  await expect(devicePanel(page)).toContainText("CH-01 — 執行中");
  const frozenAt = await updatedAt.innerText();
  // 不是只有設備頁才說：頂部那排數字每一頁都看得到
  await goTo("治具");
  await expect(notice(page)).toBeVisible();
  await goTo("設備");
  await expect(updatedAt).toHaveText(frozenAt);

  await startBackend();
  // 斷得越久，下一次重連隔得越久，最長 30 秒
  await expect(notice(page)).toBeHidden({ timeout: 40_000 });
  await expect(updatedAt).toBeVisible();
  await expect(updatedAt).not.toHaveText(frozenAt);
  const resumedAt = await updatedAt.innerText();
  await expect(updatedAt).not.toHaveText(resumedAt); // 不是只補一次，是繼續更新
  await expect(notice(page)).toBeHidden();
});
