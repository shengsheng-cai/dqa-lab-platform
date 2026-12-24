import { expect } from "@playwright/test";

/** 設備頁最上面那塊控制面板，寫著「CH-01 — 執行中」。 */
export const devicePanel = (page) => page.locator("section.operation-box").first();

/** 從左欄點開一台設備，等面板真的換成它；有給狀態就一起等。 */
export async function openDevice(page, device, status = "") {
  await page.getByText(device, { exact: true }).filter({ visible: true }).first().click();
  await expect(devicePanel(page)).toContainText(`${device} — ${status}`);
}

/** 步驟清單第 n 步的勾選框。 */
export const step = (page, n) => page.getByRole("checkbox", { name: new RegExp(`^Step ${n}\\.`) });

/** 手動模式的開關，名稱是現在的狀態：「🔒 自動」或「🔓 手動中」。 */
export const manualToggle = (page, name) => page.getByRole("button", { name, exact: true });
