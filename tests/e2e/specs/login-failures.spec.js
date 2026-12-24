import { test, expect } from "@playwright/test";
import { askAi } from "../helpers/ai.js";
import { apiAs } from "../helpers/api.js";
import { resetBackend } from "../helpers/backend.js";
import { adminPassword, loginAsAdmin, loginAsGuest, openGuestLogin, submitAdminLogin, submitGuestToken } from "../helpers/login.js";
import { withServerFor } from "../helpers/slow-server.js";

test.beforeAll(resetBackend);

// 進不去或被踢出來時，登入頁要說得出原因。以前過期被踢回來什麼都不說；
// 後端出錯一次就說成「後端目前 offline」，叫人去重開一個其實開著的後端。

const EXPIRED = "登入已過期，請重新登入";
const SERVER_ERROR = "伺服器錯誤（500），請稍後再試";

// 後端沒接住的例外就是回這種純文字，不是 JSON
const plainText500 = (route) =>
  route.fulfill({ status: 500, contentType: "text/plain", body: "Internal Server Error" });

const sessionTraces = (page) =>
  page.evaluate(() =>
    ["user_token", "demo_password", "user_role", "user_display_name"].filter(
      (key) => localStorage.getItem(key) !== null,
    ));

async function expectServerErrorOnLoginPage(page) {
  await expect(page.getByRole("alert")).toHaveText(SERVER_ERROR);
  await expect(page.getByText("後端目前 offline")).toBeHidden();
  expect(await sessionTraces(page)).toEqual([]);
}

for (const [who, key] of [["帳號", "user_token"], ["訪客", "demo_password"]]) {
  test(`帶著失效的${who}憑證進站，登入頁要說登入已過期`, async ({ page }) => {
    await page.goto("/");
    await page.evaluate((k) => localStorage.setItem(k, "expired-token"), key);
    await page.reload();

    await expect(page.getByRole("alert")).toHaveText(EXPIRED);
    await expect(page.getByPlaceholder("密碼")).toBeVisible();
    expect(await sessionTraces(page)).toEqual([]);

    // 說過一次就好，之後重新整理不再出現
    await page.reload();
    await expect(page.getByPlaceholder("密碼")).toBeVisible();
    await expect(page.getByRole("alert")).toBeHidden();
  });
}

// 兩個分頁共用登入痕跡：先發現過期的那一頁會把它清掉，另一頁也要說得出原因
test("另一個分頁已經清掉登入痕跡，這一頁被踢出來一樣要說明", async ({ page }) => {
  await loginAsAdmin(page);
  await page.evaluate(() => localStorage.clear());

  await expect(page.getByRole("alert")).toHaveText(EXPIRED, { timeout: 20_000 });
});

test("自己按登出，不說登入已過期", async ({ page }) => {
  await loginAsAdmin(page);
  await page.getByRole("button", { name: "登出" }).click();

  await expect(page.getByPlaceholder("密碼")).toBeVisible();
  await expect(page.getByRole("alert")).toBeHidden();
});

// Token 其實已經過期才按登出，後端會回 401。人是自己要走的，不用告訴他過期
test("按登出時 Token 剛好已失效，也不說登入已過期，之後照常能登入", async ({ page }) => {
  await loginAsAdmin(page);
  await page.route("**/api/auth/logout", (route) =>
    route.fulfill({ status: 401, json: { detail: "Token 無效或已過期，請重新登入" } }));
  const answered = page.waitForResponse((r) => r.url().endsWith("/api/auth/logout"));
  await page.getByRole("button", { name: "登出" }).click();
  await answered;

  await expect(page.getByPlaceholder("密碼")).toBeVisible();
  await expect(page.getByRole("alert")).toBeHidden();
  expect(await sessionTraces(page)).toEqual([]);

  // 登出過的這一頁再登入，之後真的過期仍要踢出來並說明
  await submitAdminLogin(page);
  await expect(page.getByPlaceholder("密碼")).toBeHidden();
  await page.evaluate(() => localStorage.setItem("user_token", "expired-token"));
  await expect(page.getByRole("alert")).toHaveText(EXPIRED, { timeout: 20_000 });
});

// 登出前送出的請求可能比重新登入還晚回來。它帶的是舊憑證，被拒絕是應該的，
// 不能因此把剛登入的人踢出去
test("登出後馬上重新登入，先前的請求這時才被拒絕，不能把人踢出去", async ({ page }) => {
  let held;
  await page.route("**/api/sop/standards/tree", (route) => { held = route; }, { times: 1 });
  await loginAsAdmin(page);
  await expect.poll(() => Boolean(held)).toBe(true);

  await page.getByRole("button", { name: "登出" }).click();
  await submitAdminLogin(page);
  const device = page.getByRole("button", { name: "CH-05", exact: true });
  await expect(device).toBeVisible();

  const rejected = page.waitForResponse((r) => r.request() === held.request());
  await held.continue();
  expect((await rejected).status()).toBe(401);

  // 被踢出去是整頁重新載入，會馬上發生。等一下再看，才不會看到還沒來得及換掉的畫面
  await page.waitForTimeout(1_000);
  await expect(device).toBeVisible();
});

// 進站時會跟後端核對身分。那個回答晚回來時人可能已經登出，甚至換成訪客，
// 照樣寫進去的話訪客會看到管理者的畫面，而且重新整理也不會好
test("管理者的身分回答在換成訪客之後才到，訪客不會變成管理者", async ({ page }) => {
  let held;
  await page.route("**/api/auth/me", async (route) => {
    held = { route, response: await route.fetch() };
  }, { times: 1 });
  await loginAsAdmin(page);
  await expect.poll(() => Boolean(held)).toBe(true);
  expect(held.response.status()).toBe(200);

  await page.getByRole("button", { name: "登出" }).click();
  await page.getByRole("button", { name: "訪客模式" }).click();
  await page.getByRole("button", { name: "🚀 一鍵訪客體驗" }).click();
  await expect(page.getByRole("button", { name: "CH-05", exact: true })).toBeVisible();

  const arrived = page.waitForResponse((r) => r.url().endsWith("/api/auth/me"));
  await held.route.fulfill({ response: held.response });
  await (await arrived).finished();
  await page.waitForTimeout(500);
  await expect(page.getByRole("button", { name: "人員管理" })).toBeHidden();
  expect(await sessionTraces(page)).toEqual(["demo_password", "user_role"]);
  expect(await page.evaluate(() => localStorage.getItem("user_role"))).toBe("guest");
});

// 別的分頁重新登入過，這一頁送出的提問才被拒絕：人還在登入中，不能叫他重新登入
test("AI 提問因為別的分頁重新登入而被拒絕，請人再送一次，不說要重新登入", async ({ page, request }) => {
  let held;
  await page.route("**/api/ai/standards-query-stream", (route) => { held = route; }, { times: 1 });
  await loginAsAdmin(page);
  await askAi(page, "工業設備要做哪些低溫測試？");
  await expect.poll(() => Boolean(held)).toBe(true);

  const login = await request.post("/api/auth/login", {
    data: { username: "admin", password: adminPassword() },
  });
  const { token } = await login.json();
  await page.evaluate((t) => localStorage.setItem("user_token", t), token);
  await held.continue();

  await expect(page.getByText("⚠️ 剛才重新登入過，請再試一次")).toBeVisible();
  await expect(page.getByText(/請重新登入/)).toBeHidden();
});

// 按鈕不見的話，訪客找不到入口也不知道為什麼。留著按鈕，按下去會重新問一次後端
test("打開登入頁時後端出錯，一鍵體驗仍在，恢復後不用重新整理就進得去", async ({ page }) => {
  await page.route("**/api/auth/guest-hint", plainText500);
  await openGuestLogin(page);
  const oneClick = page.getByRole("button", { name: "🚀 一鍵訪客體驗" });
  await oneClick.click();
  await expectServerErrorOnLoginPage(page);

  await page.unroute("**/api/auth/guest-hint");
  await oneClick.click();
  await expect(page.getByRole("button", { name: "CH-05", exact: true })).toBeVisible();
});

// 後端沒開放（沒設 DEMO_PASSWORD）才藏起來，不然按了也進不去
test("後端說沒有一鍵體驗，就不顯示按鈕", async ({ page }) => {
  await page.route("**/api/auth/guest-hint", (route) => route.fulfill({ json: { token: null } }));
  const answered = page.waitForResponse((r) => r.url().endsWith("/api/auth/guest-hint"));
  await openGuestLogin(page);
  await answered;

  await expect(page.getByPlaceholder(/訪客 Token/)).toBeVisible();
  await expect(page.getByRole("button", { name: "🚀 一鍵訪客體驗" })).toBeHidden();
});

// 後端卡住時按登出，以前畫面會一直停在原地；而且那次登出晚回來，會把已經重新登入的人又登出
test("後端卡住時按登出會馬上離開，重新登入後不受那次登出影響", async ({ page }) => {
  await loginAsAdmin(page);
  let held;
  await page.route("**/api/auth/logout", (route) => { held = route; }, { times: 1 });
  await page.getByRole("button", { name: "登出" }).click();
  await expect(page.getByPlaceholder("密碼")).toBeVisible({ timeout: 2_000 });
  await expect.poll(() => Boolean(held)).toBe(true);
  expect(held.request().headers()["x-user-token"]).toBeTruthy();

  await submitAdminLogin(page);
  const device = page.getByRole("button", { name: "CH-05", exact: true });
  await expect(device).toBeVisible();
  await held.continue();
  await page.waitForTimeout(1_000);
  await expect(device).toBeVisible();
});

test("登出時後端出錯，登入頁要說那份登入可能還有效", async ({ page }) => {
  await loginAsAdmin(page);
  await page.route("**/api/auth/logout", plainText500);
  await page.getByRole("button", { name: "登出" }).click();
  await expect(page.getByRole("alert")).toHaveText(/已離開，但後端沒有確認登出/);
  expect(await sessionTraces(page)).toEqual([]);
});

test("登出還沒有結果就換成訪客，登出失敗仍要說", async ({ page }) => {
  await loginAsAdmin(page);
  let held;
  await page.route("**/api/auth/logout", (route) => { held = route; }, { times: 1 });
  await page.getByRole("button", { name: "登出" }).click();
  await page.getByRole("button", { name: "訪客模式" }).click();
  await page.getByRole("button", { name: "🚀 一鍵訪客體驗" }).click();
  await expect(page.getByRole("button", { name: "CH-05", exact: true })).toBeVisible();
  await plainText500(held);
  await expect(page.getByText(/已離開，但後端沒有確認登出/)).toBeVisible();
});

// 送兩次的話，後一次會讓前一次的憑證作廢
test("登入還沒有結果時再按 Enter，不會重複送出", async ({ page }) => {
  let held;
  let logins = 0;
  page.on("request", (r) => { if (r.url().endsWith("/api/auth/login")) logins += 1; });
  await page.route("**/api/auth/login", (route) => { held = route; }, { times: 1 });
  await page.goto("/");
  await submitAdminLogin(page);
  await page.getByPlaceholder("密碼").press("Enter");
  await expect.poll(() => Boolean(held)).toBe(true);
  await held.continue();
  await expect(page.getByRole("button", { name: "CH-05", exact: true })).toBeVisible();
  expect(logins).toBe(1);
});

// 兩個分頁都要說對：先被踢的那頁會清掉共用的憑證，另一頁之後的請求就沒帶憑證，後端認不出來
test("同一個帳號在別處登入，兩個分頁都說是這個原因，不說過期", async ({ page, context, browser }) => {
  await loginAsAdmin(page);
  const secondTab = await context.newPage();
  await secondTab.goto("/");
  await expect(secondTab.getByRole("button", { name: "CH-05", exact: true })).toBeVisible();
  const elsewhere = await browser.newContext();
  await loginAsAdmin(await elsewhere.newPage());
  for (const tab of [page, secondTab]) {
    await expect(tab.getByRole("alert"))
      .toHaveText("這個帳號已在別處登入，請重新登入", { timeout: 20_000 });
  }
  await elsewhere.close();
});

// 後端算進去了、回應卻沒送到。再試一次是同一次登入，不能又扣一次；重新整理再輸入也一樣
for (const [how, again] of [
  ["再按一次", (page) => page.getByRole("button", { name: "返回登入" }).click()
    .then(() => page.getByRole("button", { name: "進入系統" }).click())],
  ["重新整理再輸入", (page, token) => submitGuestToken(page, token)],
]) test(`只能用一次的 Token，回應沒收到時${how}仍進得去`, async ({ page, browser }) => {
  const admin = await browser.newContext();
  const adminPage = await admin.newPage();
  await loginAsAdmin(adminPage);
  const { token } = await (await apiAs(adminPage))("POST", "/api/auth/demo-tokens", { max_uses: 1 });
  await admin.close();

  await page.route("**/api/auth/demo-login", async (route) => {
    expect((await route.fetch()).status()).toBe(200);
    await route.abort();
  }, { times: 1 });
  await submitGuestToken(page, token);
  await expect(page.getByRole("button", { name: "返回登入" })).toBeVisible();
  await again(page, token);
  await expect(page.getByRole("button", { name: "CH-05", exact: true })).toBeVisible();
});

// 按鈕停用擋不到輸入欄的 Enter。放行的話，晚到的訪客登入會把剛登入的管理者換成訪客
test("一鍵體驗還在等的時候改用帳號登入，不會另外送出", async ({ page }) => {
  await page.route("**/api/auth/guest-hint", () => {});
  await openGuestLogin(page);
  await page.getByRole("button", { name: "🚀 一鍵訪客體驗" }).click();
  let logins = 0;
  page.on("request", (r) => { if (r.url().endsWith("/api/auth/login")) logins += 1; });

  await page.getByRole("button", { name: "帳號登入" }).click();
  await page.getByPlaceholder("帳號").fill("admin");
  await page.getByPlaceholder("密碼").fill(adminPassword());
  await page.getByPlaceholder("密碼").press("Enter");
  await page.waitForTimeout(500);
  expect(logins).toBe(0);
});

test("後端回到一半卡住，也說沒有回應，不說 offline", async ({ page }) => {
  const halfAnswer = (_, res) => {
    res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
    res.write('{"token":');
  };
  await withServerFor(page, "**/api/auth/guest-hint", halfAnswer, async () => {
    await openGuestLogin(page);
    await page.getByRole("button", { name: "🚀 一鍵訪客體驗" }).click();
    await expect(page.getByRole("alert")).toHaveText("伺服器沒有回應，請稍後再試", { timeout: 20_000 });
  });
});

// 沒有回錯誤也沒有斷線，就是一直不回答。以前按鈕要等到答案才出現，按了也會一直停在驗證中
test("後端一直不回應，一鍵體驗仍在，按下去等不到會說原因，恢復後進得去", async ({ page }) => {
  await page.route("**/api/auth/guest-hint", () => {});
  await openGuestLogin(page);
  const oneClick = page.getByRole("button", { name: "🚀 一鍵訪客體驗" });
  await oneClick.click({ timeout: 3_000 });
  await expect(page.getByRole("alert")).toHaveText("伺服器沒有回應，請稍後再試", { timeout: 20_000 });
  expect(await sessionTraces(page)).toEqual([]);

  await page.unroute("**/api/auth/guest-hint");
  await oneClick.click();
  await expect(page.getByRole("button", { name: "CH-05", exact: true })).toBeVisible();
});

test("留著的按鈕按下去，後端才說沒有開放，要說清楚並把按鈕收掉", async ({ page }) => {
  await page.route("**/api/auth/guest-hint", plainText500);
  await openGuestLogin(page);
  const oneClick = page.getByRole("button", { name: "🚀 一鍵訪客體驗" });
  await expect(oneClick).toBeVisible();

  await page.route("**/api/auth/guest-hint", (route) => route.fulfill({ json: { token: null } }));
  await oneClick.click();
  await expect(page.getByRole("alert")).toHaveText("目前沒有開放一鍵體驗");
  await expect(oneClick).toBeHidden();
});

test("一鍵體驗拿 Token 時後端出錯，說是伺服器錯誤", async ({ page }) => {
  await openGuestLogin(page);
  const oneClick = page.getByRole("button", { name: "🚀 一鍵訪客體驗" });
  await expect(oneClick).toBeVisible();
  await page.route("**/api/auth/guest-hint", plainText500);
  await oneClick.click();

  await expectServerErrorOnLoginPage(page);
});

test("一鍵體驗登入時後端出錯，說是伺服器錯誤，恢復後再按就進得去", async ({ page }) => {
  await page.route("**/api/auth/demo-login", plainText500);
  await openGuestLogin(page);
  await page.getByRole("button", { name: "🚀 一鍵訪客體驗" }).click();
  await expectServerErrorOnLoginPage(page);

  await page.unroute("**/api/auth/demo-login");
  await loginAsGuest(page);
});

test("用 Token 登入時後端出錯，說是伺服器錯誤", async ({ page }) => {
  await page.route("**/api/auth/demo-login", plainText500);
  await submitGuestToken(page, "GUEST001");

  await expectServerErrorOnLoginPage(page);
});

test("帳號登入時後端出錯，說是伺服器錯誤", async ({ page }) => {
  await page.route("**/api/auth/login", plainText500);
  await page.goto("/");
  await submitAdminLogin(page, "whatever");

  await expectServerErrorOnLoginPage(page);
});

test("密碼太長算打錯，不是伺服器錯誤也不是 offline", async ({ page }) => {
  await page.goto("/");
  await submitAdminLogin(page, "密".repeat(30));

  await expect(page.getByRole("alert")).toHaveText("帳號或密碼錯誤");
});

test("真的連不上後端才說 offline", async ({ page }) => {
  await page.route("**/api/auth/login", (route) => route.abort());
  await page.goto("/");
  await submitAdminLogin(page, "whatever");
  await expect(page.getByText("後端目前 offline")).toBeVisible();

  await page.route("**/api/auth/demo-login", (route) => route.abort());
  await submitGuestToken(page, "GUEST001");
  await expect(page.getByText("後端目前 offline")).toBeVisible();
  expect(await sessionTraces(page)).toEqual([]);
});
