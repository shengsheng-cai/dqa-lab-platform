import { expect } from "@playwright/test";

/** 用這個頁面登入後的身分直接打 API，扮演「同一時間的另一個人」；失敗就讓測試紅在那一行。 */
export async function apiAs(page) {
  const token = await page.evaluate(() => localStorage.getItem("user_token"));
  return async (method, url, data) => {
    const res = await page.request.fetch(url, { method, data, headers: { "X-User-Token": token } });
    expect(res.ok(), `${method} ${url} → ${res.status()} ${await res.text()}`).toBe(true);
    return res.json();
  };
}
