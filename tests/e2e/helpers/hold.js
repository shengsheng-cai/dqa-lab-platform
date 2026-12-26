// 瀏覽器收到回應之後，程式還要一點時間才會寫到畫面上。要確認「舊資料沒有出現」之前先等這一下，
// 馬上檢查會看到還沒被蓋掉的樣子，改壞了照樣會綠。
export const settle = (page) => page.waitForTimeout(300);

/**
 * 只處理下一次符合的請求，之後的照常。
 *
 * 不用 page.route 的 { times: 1 }：它用完會自己解除，而最後一個攔截解除時 Playwright 會把瀏覽器的
 * 攔截整個關掉，那一刻正在路上的請求（例如存完接著重新讀清單）會被一起弄丟，測試就偶爾會紅。
 */
export async function routeOnce(page, path, handler) {
  let used = false;
  await page.route(path, (route) => {
    if (used) return route.fallback();
    used = true;
    return handler(route);
  });
}

/**
 * 後端已經存好，只扣住回應。跟 hold 不同：hold 是還沒送到後端就扣住。
 * isStored 等到後端真的存好，release 才把回應交給畫面。
 */
export async function holdResponse(page, method, path) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let markStored;
  const isStored = new Promise((resolve) => { markStored = resolve; });
  await page.route(path, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    const response = await route.fetch();
    markStored();
    await gate;
    return route.fulfill({ response });
  });
  return { isStored, release };
}

/** 扣住符合的請求不讓它回來。呼叫回傳的函式才放行，並等瀏覽器真的收到。 */
export async function hold(page, method, path, respond = (route) => route.continue()) {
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
