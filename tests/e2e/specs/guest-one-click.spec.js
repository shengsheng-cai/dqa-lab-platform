import { test, expect } from "@playwright/test";
import { apiAs } from "../helpers/api.js";
import { resetBackend } from "../helpers/backend.js";
import { loginAsAdmin } from "../helpers/login.js";

test.beforeAll(resetBackend);

// 登入頁一打開就會問後端有沒有一鍵體驗可用。以前順便把那時拿到的 Token 留著等人按，
// 頁面開著放久了再按，用的就是快到期、甚至已經失效的那一個。
// 這裡把它刪掉來代替「放到過期」，不用真的等
test("登入頁開著放到 Token 失效，再按一鍵體驗仍進得去", async ({ page, browser }) => {
  const hint = page.waitForResponse((r) => r.url().endsWith("/api/auth/guest-hint"));
  await page.goto("/");
  const { token: staleToken } = await (await hint).json();
  await page.getByRole("button", { name: "訪客模式" }).click();
  const oneClick = page.getByRole("button", { name: "🚀 一鍵訪客體驗" });
  await expect(oneClick).toBeVisible();

  // 管理者要用另一個瀏覽器環境，不然登入痕跡會跟訪客這一頁共用
  const adminPage = await (await browser.newContext()).newPage();
  await loginAsAdmin(adminPage);
  const api = await apiAs(adminPage);
  const stale = (await api("GET", "/api/auth/demo-tokens")).find((t) => t.token === staleToken);
  await api("DELETE", `/api/auth/demo-tokens/${stale.id}`);
  await adminPage.context().close();

  // 設備卡在後端答覆之前就會先畫出來，所以要連後端真的放行一起看
  const ticket = page.waitForResponse((r) => r.url().endsWith("/api/auth/ws-ticket"));
  await oneClick.click();
  expect((await ticket).status()).toBe(200);
  await expect(page.getByRole("button", { name: "CH-05", exact: true })).toBeVisible();
});

// 按下去要先拿 Token 再登入，線上版會等一下。這裡把拿 Token 的請求扣住，停在等待的那一刻
async function clickOneClickAndHold(page) {
  await page.goto("/");
  await page.getByRole("button", { name: "訪客模式" }).click();

  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route("**/api/auth/guest-hint", async (route) => {
    await held;
    await route.continue();
  });
  await page.getByRole("button", { name: "🚀 一鍵訪客體驗" }).click();
  return release;
}

// 等待時按鈕沒有變化的話，人會以為沒按到而再按一次
test("一鍵體驗送出中按鈕要停用並顯示驗證中，不能再按一次", async ({ page }) => {
  const release = await clickOneClickAndHold(page);

  // 「進入系統」送出中也叫這個名字，所以是兩顆，一鍵體驗在上面
  const pending = page.getByRole("button", { name: "驗證中..." });
  await expect(pending).toHaveCount(2);
  await expect(pending.first()).toBeDisabled();

  release();
  await expect(page.getByRole("button", { name: "CH-05", exact: true })).toBeVisible();
});

// 按鈕停用擋不到輸入欄的 Enter。以前這時按 Enter 會另外送一次登入，
// 打錯字的話先跳錯誤訊息，接著人又被一鍵體驗帶進系統
test("一鍵體驗送出中在 Token 欄按 Enter，不會另外送一次登入", async ({ page }) => {
  const release = await clickOneClickAndHold(page);
  const logins = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/api/auth/demo-login")) logins.push(r.postDataJSON().token);
  });

  const tokenField = page.getByPlaceholder(/訪客 Token/);
  await tokenField.fill("WRONG001");
  await tokenField.press("Enter");

  release();
  await expect(page.getByRole("button", { name: "CH-05", exact: true })).toBeVisible();
  expect(logins).toHaveLength(1);
  expect(logins).not.toContain("WRONG001");
});
