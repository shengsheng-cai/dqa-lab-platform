import { test, expect } from "@playwright/test";
import { resetBackend } from "../helpers/backend.js";
import { loginAsAdmin } from "../helpers/login.js";
import { apiAs } from "../helpers/api.js";
import { hold } from "../helpers/hold.js";
import { addBlockedPeriod, BLOCKED_PERIODS_MODAL, reasonInput } from "../helpers/blocked-periods.js";

test.beforeAll(resetBackend);

// 不可用時段會擋住排程與現場啟動，所以這個視窗講錯話的代價是真的：
// 讀不到卻說「目前無不可用時段」，會讓人以為設備都能用；存成功卻又說「操作失敗」，
// 會讓人再送一次，變成兩筆。

const SEEDED_REASON = "冷凍壓縮機例行保養（每年一次）";
const LIST_API = "/api/device-blocked-periods";
const LIST_PATH = `**${LIST_API}`;
const ITEM_PATH = "**/api/device-blocked-periods/*";
const EMPTY_TEXT = "目前無不可用時段";
const STALE_TEXT = "以下為上次讀到的資料";
const MAYBE_SAVED_TEXT = "可能已經存好";

const modal = (page) => page.getByRole("dialog", { name: BLOCKED_PERIODS_MODAL });
const rowOf = (page, reason) => modal(page).getByRole("row").filter({ hasText: reason });

/** 只讓「讀清單」失敗，新增走同一個網址，照樣送到後端。 */
const breakListReads = (page) => page.route(LIST_PATH, (route) =>
  (route.request().method() === "GET" ? route.abort() : route.continue()));

/** 寫入照樣送到後端、也真的存好了，只是回應沒有傳回畫面。 */
const loseWriteResponse = (page, path, method) => page.route(path, async (route) => {
  if (route.request().method() !== method) return route.fallback();
  expect((await route.fetch()).ok()).toBe(true);
  return route.abort();
});

/** 讓讀清單恢復正常，再按重試。 */
async function restoreReadsAndRetry(page) {
  await page.unroute(LIST_PATH);
  await modal(page).getByRole("button", { name: "重試" }).click();
}

/**
 * 畫面上現在沒有這句話。只看當下、不重試：提示幾秒後會自己消失，
 * 用 toHaveCount(0) 會等到它消失才過，等於什麼都沒驗。
 */
const expectNotSaid = async (page, text) => expect(await page.getByText(text).count(), text).toBe(0);

test.beforeEach(async ({ page }) => {
  await loginAsAdmin(page);
  await page.getByRole("button", { name: /^排程/ }).click();
  await expect(page.getByRole("button", { name: "+ 不可用時段" })).toBeVisible();
});

const openModal = (page) => page.getByRole("button", { name: "+ 不可用時段" }).click();

/**
 * 按「儲存變更」，等到表單收起來，也就是後端真的收下了。
 * 看表單標題，不看按鈕：按下去的瞬間按鈕就改叫「儲存中...」，等它消失等於沒等。
 */
async function saveEdit(page) {
  await modal(page).getByRole("button", { name: "儲存變更" }).click();
  await expect(modal(page).getByText("編輯時段", { exact: true })).toBeHidden();
}

/** 編輯那一筆並存檔成功，但存完的重新讀取失敗，畫面停在上次讀到的清單。 */
async function editThenFailReread(page, reason, change) {
  await breakListReads(page);
  await rowOf(page, reason).getByRole("button", { name: "編輯" }).click();
  await change();
  await saveEdit(page);
  await expect(modal(page).getByText(STALE_TEXT)).toBeVisible();
}

test("讀不到清單時說讀取失敗，按重試就讀得回來", async ({ page }) => {
  await breakListReads(page);
  await openModal(page);

  await expect(modal(page).getByText("連不到伺服器")).toBeVisible();
  await expect(modal(page).getByText(EMPTY_TEXT)).toBeHidden();

  await restoreReadsAndRetry(page);

  await expect(rowOf(page, SEEDED_REASON)).toBeVisible();
  await expect(modal(page).getByText("連不到伺服器")).toBeHidden();
});

test("新增成功但重新讀取失敗時，只說已新增，清單看得到剛新增的那一筆", async ({ page }) => {
  const reason = "E2E 新增後讀不到";
  await openModal(page);
  await expect(rowOf(page, SEEDED_REASON)).toBeVisible();

  await breakListReads(page);
  await addBlockedPeriod(page, { device: "CH-05", reason });

  await expect(modal(page).getByText(STALE_TEXT)).toBeVisible();
  await expectNotSaid(page, "操作失敗");
  await expect(rowOf(page, SEEDED_REASON)).toBeVisible();
  // 看不到的話，會以為沒新增成功又送一次
  await expect(rowOf(page, reason)).toHaveCount(1);

  // 真的存進去了，而且只有一筆
  await restoreReadsAndRetry(page);
  await expect(modal(page).getByText(STALE_TEXT)).toBeHidden();
  await expect(rowOf(page, reason)).toHaveCount(1);
});

// 後端存好之後、回應傳回來之前，清單可能已經先讀到那一筆，再放一次就變成兩列。
test("清單比新增的回應先讀到那一筆時，不會重複列出", async ({ page }) => {
  const reason = "E2E 清單先讀到";
  const releaseFirstRead = await hold(page, "GET", LIST_API);
  await page.route(LIST_PATH, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const response = await route.fetch();
    await releaseFirstRead();
    await expect(rowOf(page, reason)).toHaveCount(1);
    await breakListReads(page); // 只讓新增之後的重新讀取失敗
    return route.fulfill({ response });
  });

  await openModal(page);
  await addBlockedPeriod(page, { device: "CH-05", reason });

  await expect(modal(page).getByText(STALE_TEXT)).toBeVisible();
  await expect(rowOf(page, reason)).toHaveCount(1);
});

// 從沒讀到過清單時只列剛新增的那一筆，會讓人以為其他時段都不存在。
test("清單一直讀不到時新增成功，仍說讀取失敗，不會只列出剛新增的那一筆", async ({ page }) => {
  const reason = "E2E 從沒讀到清單";
  await breakListReads(page);
  await openModal(page);
  await expect(modal(page).getByText("連不到伺服器")).toBeVisible();

  const reread = page.waitForEvent("requestfailed", (r) => r.url().endsWith(LIST_API));
  await addBlockedPeriod(page, { device: "CH-05", reason });
  await reread;

  await expect(modal(page).getByText("連不到伺服器")).toBeVisible();
  await expect(rowOf(page, reason)).toHaveCount(0);

  await restoreReadsAndRetry(page);
  await expect(rowOf(page, SEEDED_REASON)).toBeVisible();
  await expect(rowOf(page, reason)).toHaveCount(1);
});

test("刪除成功但重新讀取失敗時，只說已刪除，不再說刪除失敗", async ({ page }) => {
  const reason = "E2E 刪除後讀不到";
  await openModal(page);
  await addBlockedPeriod(page, { device: "CH-05", reason });
  await rowOf(page, reason).getByRole("button", { name: "刪除" }).click();

  await breakListReads(page);
  await page.getByRole("dialog", { name: "刪除不可用時段" })
    .getByRole("button", { name: "刪除", exact: true }).click();

  await expect(page.getByText("已刪除")).toBeVisible();
  await expect(modal(page).getByText(STALE_TEXT)).toBeVisible();
  await expectNotSaid(page, "刪除失敗");

  await restoreReadsAndRetry(page);
  await expect(rowOf(page, SEEDED_REASON)).toBeVisible();
  await expect(rowOf(page, reason)).toHaveCount(0);
});

test("把原因刪光再儲存，原因真的清掉", async ({ page }) => {
  const reason = "E2E 待清空的原因";
  await openModal(page);
  await addBlockedPeriod(page, { device: "CH-04", reason });

  await rowOf(page, reason).getByRole("button", { name: "編輯" }).click();
  await reasonInput(page).fill("");
  await modal(page).getByRole("button", { name: "儲存變更" }).click();
  await expect(page.getByText("已更新")).toBeVisible();

  // 只看原因那一格：設備與時間沒有被一起動到，才認得出是同一列
  const row = rowOf(page, "CH-04");
  await expect(row).toHaveCount(1);
  await expect(row.getByRole("cell").nth(3)).toHaveText("—");
});

// 存成功但清單重讀失敗時，那一列要換成剛存好的內容，不能留著舊資料讓下一次編輯寫回去。
test("清空原因後重新讀取失敗，再編輯時原因是空的，直接儲存也不會寫回舊原因", async ({ page }) => {
  const reason = "E2E 不該再出現的原因";
  await openModal(page);
  await addBlockedPeriod(page, { device: "CH-01", reason });

  await editThenFailReread(page, reason, () => reasonInput(page).fill(""));

  const row = rowOf(page, "CH-01");
  await row.getByRole("button", { name: "編輯" }).click();
  await expect(reasonInput(page)).toHaveValue("");
  await saveEdit(page);
  // 等這次的重新讀取也失敗了再放行，不然它會自己讀成功，「重試」就不見了
  await expect(modal(page).getByText(STALE_TEXT)).toBeVisible();

  await restoreReadsAndRetry(page);
  await expect(modal(page).getByText(STALE_TEXT)).toBeHidden();
  await expect(row).toHaveCount(1);
  await expect(row.getByRole("cell").nth(3)).toHaveText("—");
});

test("改了設備與時間後重新讀取失敗，再編輯時帶出的是改過的內容", async ({ page }) => {
  const reason = "E2E 改設備與時間";
  const nextYear = String(new Date().getFullYear() + 1);
  const deviceSelect = modal(page).locator("select")
    .filter({ has: page.locator("option", { hasText: "CH-02" }) });
  const endYear = modal(page).getByRole("combobox", { name: "年", exact: true }).nth(1);
  await openModal(page);
  await addBlockedPeriod(page, { device: "CH-01", reason });

  await editThenFailReread(page, reason, async () => {
    await deviceSelect.selectOption("CH-02");
    await endYear.selectOption(nextYear);
  });

  await rowOf(page, reason).getByRole("button", { name: "編輯" }).click();
  await expect(deviceSelect).toHaveValue("CH-02");
  await expect(endYear).toHaveValue(nextYear);
});

// 後端存好了、回應卻在路上斷掉：畫面不知道有沒有存成功，就不能說失敗，
// 也不能留著舊清單，讓下一次編輯把舊內容寫回去。
test("編輯存好了但回應斷掉時，說可能已經存好，再編輯時原因是空的", async ({ page }) => {
  const reason = "E2E 回應斷掉前的原因";
  await openModal(page);
  await addBlockedPeriod(page, { device: "CH-03", reason });
  await loseWriteResponse(page, ITEM_PATH, "PATCH");

  await rowOf(page, reason).getByRole("button", { name: "編輯" }).click();
  await reasonInput(page).fill("");
  await modal(page).getByRole("button", { name: "儲存變更" }).click();

  await expect(modal(page).getByText(MAYBE_SAVED_TEXT)).toBeVisible();
  await expectNotSaid(page, "操作失敗");

  // CH-03 本來就有一筆示範資料，要排除掉才認得出剛改的那一列
  const row = rowOf(page, "CH-03").filter({ hasNotText: SEEDED_REASON });
  await expect(row).toHaveCount(1);
  await expect(row.getByRole("cell").nth(3)).toHaveText("—");
  await row.getByRole("button", { name: "編輯" }).click();
  await expect(reasonInput(page)).toHaveValue("");
});

test("新增存好了但回應斷掉時，說可能已經存好，清單看得到那一筆", async ({ page }) => {
  const reason = "E2E 新增後回應斷掉";
  await openModal(page);
  await loseWriteResponse(page, LIST_PATH, "POST");

  await modal(page).getByRole("button", { name: "+ 新增" }).click();
  await reasonInput(page).fill(reason);
  await modal(page).getByRole("button", { name: "新增", exact: true }).click();

  await expect(modal(page).getByText(MAYBE_SAVED_TEXT)).toBeVisible();
  await expectNotSaid(page, "操作失敗");
  await expect(rowOf(page, reason)).toHaveCount(1);
});

test("後端明確拒絕編輯時，照樣說出原因，不說可能已經存好", async ({ page }) => {
  const reason = "E2E 編輯途中被刪掉";
  await openModal(page);
  await addBlockedPeriod(page, { device: "CH-03", reason });
  await rowOf(page, reason).getByRole("button", { name: "編輯" }).click();

  // 編輯到一半，別人把那一筆刪掉，後端會回「找不到」
  const api = await apiAs(page);
  const { id } = (await api("GET", "/api/device-blocked-periods")).find((p) => p.reason === reason);
  await api("DELETE", `/api/device-blocked-periods/${id}`);
  await modal(page).getByRole("button", { name: "儲存變更" }).click();

  await expect(modal(page).getByText("找不到")).toBeVisible();
  await expectNotSaid(page, MAYBE_SAVED_TEXT);
});

// 打開視窗後第一次讀取很慢，這段時間還是可以新增。新增完會再讀一次，
// 第一次的結果這時才回來就已經過期，不管成功或失敗都不能動到畫面。
for (const { name, respond } of [
  { name: "失敗", respond: (route) => route.abort() },
  { name: "舊清單", respond: (route) => route.fulfill({ json: [] }) },
]) {
  test(`第一次讀取晚回來的${name}，不會蓋掉新增後的清單`, async ({ page }) => {
    const reason = `E2E 晚到的${name}`;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let markLateDone;
    const lateDone = new Promise((resolve) => { markLateDone = resolve; });
    // times: 1 只扣住第一次讀取，之後的新增與重新讀取都照常
    await page.route(LIST_PATH, async (route) => {
      await gate;
      await respond(route);
      markLateDone();
    }, { times: 1 });

    await openModal(page);
    await addBlockedPeriod(page, { device: "CH-05", reason });
    await expect(rowOf(page, reason)).toBeVisible();

    release();
    await lateDone;
    // 等畫面有機會被蓋掉再檢查，馬上看的話改壞了也會綠
    await page.waitForTimeout(300);

    await expect(rowOf(page, reason)).toBeVisible();
    await expect(modal(page).getByText(STALE_TEXT)).toBeHidden();
  });
}
