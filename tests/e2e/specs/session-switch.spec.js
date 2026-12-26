import { test, expect } from "@playwright/test";
import { askAi } from "../helpers/ai.js";
import { resetBackend } from "../helpers/backend.js";
import { loginAsAdmin, loginAsGuest, submitAdminLogin } from "../helpers/login.js";
import { withServerFor } from "../helpers/slow-server.js";

test.beforeAll(resetBackend);

// 同一個瀏覽器換人用，或同時開著兩個分頁時，畫面要跟著目前登入的人走，
// 前一個人的東西不能留下來

const device = (page) => page.getByRole("button", { name: "CH-05", exact: true });
const stopButton = (page) => page.getByRole("button", { name: /正常停止/ });
const usersTab = (page) => page.getByRole("button", { name: "人員管理" });
const logout = (page) => page.getByRole("button", { name: "登出" }).click();

const answerWith = (page, body) =>
  page.route("**/api/ai/standards-query-stream", (route) =>
    route.fulfill({ status: 200, contentType: "text/plain; charset=utf-8", body }));

// 分頁共用登入憑證。畫面不跟著換的話，訪客那頁會出現停止測試的按鈕，按下去用的是管理者的權限
test("另一個分頁換人登入，這一頁跟著換成同一個人", async ({ context }) => {
  const guestPage = await context.newPage();
  await loginAsGuest(guestPage);
  await expect(device(guestPage)).toBeVisible();

  // 另一頁開在登入頁，不動到共用的登入痕跡就換成管理者
  const other = await context.newPage();
  await other.goto("/");
  await expect(device(other)).toBeVisible();
  // 換人的空檔不讓輪詢先把這一頁踢出去。用開關切換、不解除攔截：這一頁正在重新載入，
  // 解除的那一刻會弄丟路上的請求（原因見 helpers/hold.js 的 routeOnce）
  let cutOff = true;
  await guestPage.route("**/api/**", (route) => (cutOff ? route.abort() : route.fallback()));
  await logout(other);
  await submitAdminLogin(other);
  await expect(usersTab(other)).toBeVisible();
  cutOff = false;
  await expect(usersTab(guestPage)).toBeVisible();
  await expect(stopButton(guestPage)).toBeVisible();

  // 反過來：管理者那頁不能留著管理者的畫面
  cutOff = true;
  await logout(other);
  await other.getByRole("button", { name: "訪客模式" }).click();
  await other.getByRole("button", { name: "🚀 一鍵訪客體驗" }).click();
  await expect(device(other)).toBeVisible();
  cutOff = false;
  await expect(device(guestPage)).toBeVisible();
  await expect(usersTab(guestPage)).toBeHidden();
  await expect(stopButton(guestPage)).toBeHidden();
});

test("訪客的 AI 對話不會留給下一個登入的人，同一個帳號再登入則還在", async ({ page }) => {
  await answerWith(page, "這是回答");
  await loginAsGuest(page);
  await askAi(page, "訪客問的問題");
  await expect(page.getByText("這是回答", { exact: true })).toBeVisible();
  await page.waitForTimeout(800); // 對話停下來 0.5 秒後才存
  await page.getByRole("button", { name: "關閉", exact: true }).click();
  await logout(page);

  await submitAdminLogin(page);
  await askAi(page, "管理者問的問題");
  await expect(page.getByText("這是回答", { exact: true })).toBeVisible();
  await expect(page.getByText("訪客問的問題")).toHaveCount(0);
  await page.waitForTimeout(800);
  await page.getByRole("button", { name: "關閉", exact: true }).click();
  await logout(page);

  await submitAdminLogin(page);
  await page.getByTitle("AI 諮詢").click();
  await expect(page.getByText("管理者問的問題").first()).toBeVisible();
});

test("登出後 AI 不再繼續回答", async ({ page }) => {
  let closed = false;
  const neverEnds = (_, res) => {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    const timer = setInterval(() => res.write("段"), 200);
    res.on("close", () => { closed = true; clearInterval(timer); });
  };
  await withServerFor(page, "**/api/ai/standards-query-stream", neverEnds, async () => {
    await loginAsAdmin(page);
    await askAi(page, "工業設備要做哪些低溫測試？");
    await expect(page.getByText(/段段/)).toBeVisible();
    await page.getByRole("button", { name: "關閉", exact: true }).click();
    await logout(page);
    await expect.poll(() => closed, { timeout: 5_000 }).toBe(true);
  });
});

test("後端一直不回應時，頁面不會永遠停在載入中", async ({ page }) => {
  await loginAsAdmin(page);
  await expect(device(page)).toBeVisible();
  await page.route("**/api/**", () => {});
  await page.getByRole("button", { name: "維護", exact: true }).click();
  await expect(page.getByText(/伺服器沒有回應/).filter({ visible: true }).first())
    .toBeVisible({ timeout: 20_000 });
});
