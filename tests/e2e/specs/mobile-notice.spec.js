import { test, expect } from "@playwright/test";
import { resetBackend } from "../helpers/backend.js";

test.beforeAll(resetBackend);

// 版面只支援電腦寬度。手機打開要先看到說明，而不是一堆擠壞的畫面；
// 但不能擋死，電腦上更不能跳出來。

const notice = (page) => page.getByRole("heading", { name: "建議用電腦開啟" });
const loginTab = (page) => page.getByRole("button", { name: "訪客模式" });

test.describe("手機寬度", () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test("先看到建議用電腦開啟，按仍要繼續才進登入頁", async ({ page }) => {
    await page.goto("/");
    await expect(notice(page)).toBeVisible();
    await expect(loginTab(page)).toHaveCount(0);

    await page.getByRole("button", { name: "仍要繼續" }).click();
    await expect(loginTab(page)).toBeVisible();
    await expect(notice(page)).toHaveCount(0);
  });
});

test("電腦寬度直接進登入頁，之後把視窗拉窄也不會蓋掉畫面", async ({ page }) => {
  await page.goto("/");
  await expect(loginTab(page)).toBeVisible();
  await expect(notice(page)).toHaveCount(0);

  await page.setViewportSize({ width: 375, height: 812 });
  await expect(loginTab(page)).toBeVisible();
  await expect(notice(page)).toHaveCount(0);
});
