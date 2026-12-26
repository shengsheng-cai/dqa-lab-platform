import { expect } from "@playwright/test";

/** 寫入照樣送到後端、也真的存好了，只是回應沒有傳回畫面。 */
export const loseWriteResponse = (page, path, method) => page.route(path, async (route) => {
  if (route.request().method() !== method) return route.fallback();
  expect((await route.fetch()).ok()).toBe(true);
  return route.abort();
});

/** 只讓「讀清單」失敗，新增走同一個網址，照樣往下送。 */
export const breakListReads = (page, path) => page.route(path, (route) =>
  (route.request().method() === "GET" ? route.abort() : route.fallback()));

/**
 * 畫面上現在沒有這句話。只看當下、不重試：提示幾秒後會自己消失，
 * 用 toHaveCount(0) 會等到它消失才過，等於什麼都沒驗。
 */
export const expectNotSaid = async (page, text) => expect(await page.getByText(text).count(), text).toBe(0);
