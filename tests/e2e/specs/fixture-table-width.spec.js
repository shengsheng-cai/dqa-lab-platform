import { test, expect } from "@playwright/test";
import { resetBackend } from "../helpers/backend.js";
import { loginAsAdmin } from "../helpers/login.js";

test.beforeAll(resetBackend);

async function openFixtureTable(page) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await loginAsAdmin(page);
  await page.getByRole("button", { name: "治具", exact: true }).click();
  const table = page.getByRole("table").filter({ visible: true }).first();
  // 只認表格裡的刪除：AI 面板也有一顆，認到它的話表格還沒載完就開始量，資料一到欄線會移走
  await expect(table.getByRole("button", { name: "刪除" }).first()).toBeVisible();
  return table;
}

// 治具總表欄位最多。管理員身分又多一欄操作，常見的筆電寬度下曾經把數字欄的標題擠到剩半個字，
// 畫面上沒有任何錯誤，只能量實際幾何。
test("1280 寬的治具總表，標題看得完整，列上的刪除也不用往旁邊捲", async ({ page }) => {
  const table = await openFixtureTable(page);
  const layout = await table.evaluate((t) => ({
    overflow: t.offsetWidth - t.parentElement.clientWidth,
    clipped: [...t.querySelectorAll("thead th")]
      .filter((th) => (th.querySelector("button") || th).scrollWidth > th.clientWidth)
      .map((th) => th.innerText.trim()),
  }));

  expect(layout.clipped).toEqual([]);
  expect(layout.overflow).toBeLessThanOrEqual(0);
});

// 欄寬可以拖。版面起初由瀏覽器分配，那時欄寬只是建議值，直接改它的話拖 100px 只會動十幾 px。
test("拖曳治具總表的欄線，拖寬拖窄都跟著滑鼠走", async ({ page }) => {
  const table = await openFixtureTable(page);
  const header = table.locator("thead th").nth(2); // 尺寸

  async function drag(dx) {
    const before = await header.boundingBox();
    const x = before.x + before.width - 3;
    const y = before.y + before.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y, { steps: 5 });
    await page.mouse.up();
    return (await header.boundingBox()).width - before.width;
  }

  expect(await drag(100)).toBeGreaterThan(90);
  expect(await drag(-60)).toBeLessThan(-50);
});
