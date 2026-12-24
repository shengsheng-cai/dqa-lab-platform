import { test, expect } from "@playwright/test";
import { resetBackend } from "../helpers/backend.js";
import { adminPassword, loginAsAdmin, loginAsGuest, submitGuestToken } from "../helpers/login.js";

test.beforeAll(resetBackend);

// 訪客 Token 的次數只在進入時算。以前進來之後每個請求還會再看一次次數，
// 於是最後一個名額被用掉的那一刻，所有用這個 Token 的人一起被踢回登入頁。

async function createToken(request, maxUses) {
  const login = await request.post("/api/auth/login", {
    data: { username: "admin", password: adminPassword() },
  });
  const { token: adminToken } = await login.json();
  const created = await request.post("/api/auth/demo-tokens", {
    headers: { "X-User-Token": adminToken },
    data: { label: "次數測試", max_uses: maxUses },
  });
  expect(created.ok()).toBe(true);
  return (await created.json()).token;
}

// 只看設備卡在不在不夠：後端還沒答覆之前卡片就先畫出來了，踢人前的那一瞬間也會通過。
// 所以要連後端真的放行一起看
async function expectStillInside(page) {
  const ticket = page.waitForResponse((r) => r.url().endsWith("/api/auth/ws-ticket"));
  await page.reload();
  expect((await ticket).status()).toBe(200);
  await expect(page.getByRole("button", { name: "CH-05", exact: true })).toBeVisible();
}

test("開放 2 次：A、B 都進來後兩人照常使用，第三人進不來", async ({ browser, request }) => {
  const token = await createToken(request, 2);
  const [a, b, c] = await Promise.all(
    [1, 2, 3].map(async () => (await browser.newContext()).newPage()),
  );

  await loginAsGuest(a, token);
  await expectStillInside(a);
  await loginAsGuest(b, token);
  await expectStillInside(b);
  await expectStillInside(a);

  await submitGuestToken(c, token);
  await expect(c.getByRole("alert")).toContainText("已達使用上限");

  await Promise.all([a, b, c].map((page) => page.context().close()));
});

// 訪客憑證存在瀏覽器裡，懂技術的人可以不經過登入頁自己塞進去。塞 Token 本身不算登入過，
// 不然次數只擋得住登入頁
test("不登入、直接把 Token 塞進瀏覽器，進不去也不扣次數", async ({ page, request }) => {
  const token = await createToken(request, 1);
  await page.goto("/");
  await page.evaluate((value) => localStorage.setItem("demo_password", value), token);
  // 不能只等其中一個請求：第一個 401 就會整頁跳回登入頁，其餘的可能來不及收到回覆
  const answers = [];
  page.on("response", (r) => {
    const { pathname } = new URL(r.url());
    if (pathname.startsWith("/api/") && pathname !== "/api/auth/guest-hint") answers.push(r.status());
  });
  await page.reload();
  await expect(page.getByPlaceholder("帳號")).toBeVisible();
  expect([...new Set(answers)]).toEqual([401]);
  page.removeAllListeners("response");

  await loginAsGuest(page, token);
  await expectStillInside(page);
});

// 前端以前自己記登入時間，滿 8 小時就當成過期。次數用完的人被它登出就再也進不來，
// 而 Token 其實還沒到期
test("Token 還沒到期，隔 9 小時重新整理仍在系統裡", async ({ page, request }) => {
  const token = await createToken(request, 1);
  await loginAsGuest(page, token);
  await expectStillInside(page);

  await page.clock.setFixedTime(new Date(Date.now() + 9 * 60 * 60 * 1000));
  await expectStillInside(page);
});

// 次數用完不等於失效：進來的人還在用，要趕他出去得靠這一列的「停用」。
// 管理頁預設隱藏已失效的 Token，把用完的也藏掉的話，管理者會以為不用處理
test("次數用完的 Token 還有人在用，管理頁不得當成已失效藏起來", async ({ page, request }) => {
  const token = await createToken(request, 1);
  await loginAsAdmin(page);

  const openUsersPage = async () => {
    await page.getByRole("button", { name: "人員管理" }).click();
    const row = page.getByRole("row").filter({ hasText: token });
    await expect(row).toBeVisible();
    return row;
  };
  const validTokens = page.locator("div").filter({ hasText: /^有效 Token\d+$/ }).last();

  await openUsersPage();
  const before = await validTokens.textContent();

  const entered = await request.post("/api/auth/demo-login", { data: { token } });
  expect(entered.ok()).toBe(true);

  await page.reload();
  const row = await openUsersPage();
  await expect(row).toContainText("1 / 1");
  await expect(validTokens).toHaveText(before);
});
