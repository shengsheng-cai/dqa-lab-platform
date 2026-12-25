// 瀏覽器收到回應之後，程式還要一點時間才會寫到畫面上。要確認「舊資料沒有出現」之前先等這一下，
// 馬上檢查會看到還沒被蓋掉的樣子，改壞了照樣會綠。
export const settle = (page) => page.waitForTimeout(300);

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
