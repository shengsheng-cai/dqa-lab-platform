import http from "node:http";

/**
 * 把符合 pattern 的請求轉給一個自己寫的伺服器，跑完就關。
 * Playwright 的攔截只能一次給完整的回應，要「只回一半」或「一直講不停」就得真的開一個。
 */
export async function withServerFor(page, pattern, handler, run) {
  const server = http.createServer(handler);
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  try {
    await page.route(pattern, (route) =>
      route.continue({ url: `http://127.0.0.1:${server.address().port}/` }));
    await run();
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
