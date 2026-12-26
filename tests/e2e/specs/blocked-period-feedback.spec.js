import { test, expect } from "@playwright/test";
import { resetBackend } from "../helpers/backend.js";
import { loginAsAdmin } from "../helpers/login.js";
import { apiAs } from "../helpers/api.js";
import { hold, holdResponse, routeOnce, settle } from "../helpers/hold.js";
import { breakListReads, expectNotSaid, loseWriteResponse } from "../helpers/lost-response.js";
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
const RETRY_FIRST_TEXT = "請先按「重試」";

const modal = (page) => page.getByRole("dialog", { name: BLOCKED_PERIODS_MODAL });
const rowOf = (page, reason) => modal(page).getByRole("row").filter({ hasText: reason });

/** 只扣住下一次請求，之後的照常。呼叫回傳的函式才放行，並等它處理完。 */
async function holdNext(page, path, respond) {
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  let markDone;
  const done = new Promise((resolve) => { markDone = resolve; });
  await routeOnce(page, path, async (route) => {
    await gate;
    await respond(route);
    markDone();
  });
  return () => { open(); return done; };
}

/** 讓讀清單恢復正常，再按重試。 */
async function restoreReadsAndRetry(page) {
  await page.unroute(LIST_PATH);
  await modal(page).getByRole("button", { name: "重試" }).click();
}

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

async function confirmDelete(page, reason) {
  await rowOf(page, reason).getByRole("button", { name: "刪除" }).click();
  await page.getByRole("dialog", { name: "刪除不可用時段" })
    .getByRole("button", { name: "刪除", exact: true }).click();
}

async function idOf(api, reason) {
  return (await api("GET", LIST_API)).find((p) => p.reason === reason).id;
}

/** 不經過畫面直接刪掉，模擬別人先刪了。 */
async function deleteElsewhere(page, reason) {
  const api = await apiAs(page);
  await api("DELETE", `${LIST_API}/${await idOf(api, reason)}`);
}

const newButton = (page) => modal(page).getByRole("button", { name: "+ 新增" });
const submitNew = (page) => modal(page).getByRole("button", { name: "新增", exact: true });

/** 開一張新增表單，只填原因，還不送出。 */
async function fillNew(page, reason) {
  await newButton(page).click();
  await reasonInput(page).fill(reason);
}

/** 編輯那一筆並存檔成功，但存完的重新讀取失敗，畫面停在上次讀到的清單。 */
async function editThenFailReread(page, reason, change) {
  await breakListReads(page, LIST_PATH);
  await rowOf(page, reason).getByRole("button", { name: "編輯" }).click();
  await change();
  await saveEdit(page);
  await expect(modal(page).getByText(STALE_TEXT)).toBeVisible();
}

test("讀不到清單時說讀取失敗，按重試就讀得回來", async ({ page }) => {
  await breakListReads(page, LIST_PATH);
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

  await breakListReads(page, LIST_PATH);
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

// 清單沒讀到時新增，存好了也看不到那一筆，會讓人再新增一次，變成兩筆。
test("清單從沒讀到過時不能新增，按重試讀到之後才可以，只有一筆", async ({ page }) => {
  const reason = "E2E 從沒讀到清單";
  await breakListReads(page, LIST_PATH);
  await openModal(page);
  await expect(modal(page).getByText("連不到伺服器")).toBeVisible();
  await expect(modal(page).getByText(RETRY_FIRST_TEXT)).toBeVisible();
  await expect(newButton(page)).toBeDisabled();

  await restoreReadsAndRetry(page);
  await expect(rowOf(page, SEEDED_REASON)).toBeVisible();
  await expect(modal(page).getByText(RETRY_FIRST_TEXT)).toBeHidden();
  await addBlockedPeriod(page, { device: "CH-05", reason });
  await expect(rowOf(page, reason)).toHaveCount(1);
  const stored = await (await apiAs(page))("GET", LIST_API);
  expect(stored.filter((p) => p.reason === reason)).toHaveLength(1);
});

test("第一次讀取還沒回來時不能新增，也不會叫人按重試", async ({ page }) => {
  const releaseFirstRead = await hold(page, "GET", LIST_API);
  await openModal(page);
  await expect(modal(page).getByText("載入中…")).toBeVisible();
  await expect(newButton(page)).toBeDisabled();
  await expect(modal(page).getByText(RETRY_FIRST_TEXT)).toHaveCount(0);

  await releaseFirstRead();
  await expect(newButton(page)).toBeEnabled();
});

test("刪除成功但重新讀取失敗時，只說已刪除，那一列也不見了", async ({ page }) => {
  const reason = "E2E 刪除後讀不到";
  await openModal(page);
  await addBlockedPeriod(page, { device: "CH-05", reason });
  await breakListReads(page, LIST_PATH);
  await confirmDelete(page, reason);

  await expect(page.getByText("已刪除")).toBeVisible();
  await expect(modal(page).getByText(STALE_TEXT)).toBeVisible();
  await expectNotSaid(page, "刪除失敗");
  await expect(rowOf(page, SEEDED_REASON)).toBeVisible();
  await expect(rowOf(page, reason)).toHaveCount(0);

  await restoreReadsAndRetry(page);
  await expect(rowOf(page, SEEDED_REASON)).toBeVisible();
  await expect(rowOf(page, reason)).toHaveCount(0);
});

test("刪掉了但回應斷掉時，說可能已經刪除，那一列不見了", async ({ page }) => {
  const reason = "E2E 刪除後回應斷掉";
  await openModal(page);
  await addBlockedPeriod(page, { device: "CH-05", reason });
  await loseWriteResponse(page, ITEM_PATH, "DELETE");
  await confirmDelete(page, reason);

  await expect(page.getByText("可能已經刪除")).toBeVisible();
  await expectNotSaid(page, "刪除失敗");
  await expect(rowOf(page, SEEDED_REASON)).toBeVisible();
  await expect(rowOf(page, reason)).toHaveCount(0);
});

test("後端明確拒絕刪除時，照樣說出原因，不說可能已經刪除", async ({ page }) => {
  const reason = "E2E 早就被別人刪掉";
  await openModal(page);
  await addBlockedPeriod(page, { device: "CH-05", reason });
  await deleteElsewhere(page, reason);
  await confirmDelete(page, reason);

  await expect(page.getByText("找不到")).toBeVisible();
  await expectNotSaid(page, "可能已經刪除");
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

  await fillNew(page, reason);
  await submitNew(page).click();

  await expect(modal(page).getByText(MAYBE_SAVED_TEXT)).toBeVisible();
  await expectNotSaid(page, "操作失敗");
  await expect(rowOf(page, reason)).toHaveCount(1);
});

// 回應斷掉、清單也讀不回來時，畫面上那份還是舊的：這時再編輯會把舊內容寫回去，
// 再新增會變成兩筆，所以要先擋住，讀到最新清單才恢復。
test("編輯沒收到回應、清單也讀不回來時，要先按重試才能再編輯", async ({ page }) => {
  const reason = "E2E 斷線前的舊原因";
  const saved = "E2E 斷線時存好的原因";
  await openModal(page);
  await addBlockedPeriod(page, { device: "CH-03", reason });
  await loseWriteResponse(page, ITEM_PATH, "PATCH");
  await breakListReads(page, LIST_PATH);

  await rowOf(page, reason).getByRole("button", { name: "編輯" }).click();
  await reasonInput(page).fill(saved);
  await modal(page).getByRole("button", { name: "儲存變更" }).click();

  await expect(modal(page).getByText(RETRY_FIRST_TEXT)).toBeVisible();
  await expect(modal(page).getByRole("button", { name: "儲存變更" })).toBeDisabled();
  await modal(page).getByRole("button", { name: "取消" }).click();
  await expect(rowOf(page, reason).getByRole("button", { name: "編輯" })).toBeDisabled();
  await expect(newButton(page)).toBeDisabled();
  await expect(modal(page).getByText(RETRY_FIRST_TEXT)).toBeVisible();

  await restoreReadsAndRetry(page);
  await expect(modal(page).getByText(RETRY_FIRST_TEXT)).toBeHidden();
  await expect(newButton(page)).toBeEnabled();
  await rowOf(page, saved).getByRole("button", { name: "編輯" }).click();
  await expect(reasonInput(page)).toHaveValue(saved);
});

test("新增沒收到回應、清單也讀不回來時，要先按重試才能再送，只有一筆", async ({ page }) => {
  const reason = "E2E 斷線時新增";
  await openModal(page);
  await expect(rowOf(page, SEEDED_REASON)).toBeVisible();
  await breakListReads(page, LIST_PATH);
  await loseWriteResponse(page, LIST_PATH, "POST");

  await fillNew(page, reason);
  await submitNew(page).click();

  await expect(modal(page).getByText(RETRY_FIRST_TEXT)).toBeVisible();
  await expect(submitNew(page)).toBeDisabled();
  await expect(newButton(page)).toBeDisabled();

  await restoreReadsAndRetry(page);
  await expect(rowOf(page, reason)).toHaveCount(1);
  await expect(submitNew(page)).toBeEnabled();
});

test("新增沒收到回應、清單也讀不回來時，關掉視窗再打開仍要先按重試", async ({ page }) => {
  const reason = "E2E 斷線後重開視窗";
  await openModal(page);
  await expect(rowOf(page, SEEDED_REASON)).toBeVisible();
  await breakListReads(page, LIST_PATH);
  await loseWriteResponse(page, LIST_PATH, "POST");
  await fillNew(page, reason);
  await submitNew(page).click();
  await expect(modal(page).getByText(RETRY_FIRST_TEXT)).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(modal(page)).toBeHidden();
  await openModal(page);
  await expect(modal(page).getByText(RETRY_FIRST_TEXT)).toBeVisible();
  await expect(newButton(page)).toBeDisabled();

  await restoreReadsAndRetry(page);
  await expect(rowOf(page, reason)).toHaveCount(1);
  await expect(newButton(page)).toBeEnabled();
});

// 真的刪掉的話，那個編號會發給下一筆；再編輯畫面上這一列，改到的就是別人的時段。
test("刪除沒收到回應、清單也讀不回來時，要先按重試才能再編輯", async ({ page }) => {
  const reason = "E2E 斷線時刪除";
  await openModal(page);
  await addBlockedPeriod(page, { device: "CH-05", reason });
  await loseWriteResponse(page, ITEM_PATH, "DELETE");
  await breakListReads(page, LIST_PATH);
  await confirmDelete(page, reason);

  await expect(modal(page).getByText(RETRY_FIRST_TEXT)).toBeVisible();
  await expect(rowOf(page, reason).getByRole("button", { name: "編輯" })).toBeDisabled();

  await restoreReadsAndRetry(page);
  await expect(rowOf(page, SEEDED_REASON).getByRole("button", { name: "編輯" })).toBeEnabled();
  await expect(rowOf(page, reason)).toHaveCount(0);
});

test("前一筆晚存完，不會關掉後來新開的表單", async ({ page }) => {
  const first = "E2E 晚存完的前一筆";
  const second = "E2E 填到一半的下一筆";
  await openModal(page);
  const releaseSave = await hold(page, "POST", LIST_API);
  await fillNew(page, first);
  await submitNew(page).click();
  await modal(page).getByRole("button", { name: "取消" }).click();
  await fillNew(page, second);

  await releaseSave();
  await expect(page.getByText("已新增")).toBeVisible();
  await expect(rowOf(page, first)).toHaveCount(1);
  await expect(reasonInput(page)).toHaveValue(second);

  await submitNew(page).click();
  await expect(rowOf(page, second)).toHaveCount(1);
});

// 還沒存完時清單仍是舊的，這時再打開同一筆會帶出舊內容，存完之後一儲存就寫回去。
test("編輯還沒存完時不能再編輯，存完再編輯帶出的是新內容", async ({ page }) => {
  const reason = "E2E 還沒存完的舊原因";
  const saved = "E2E 晚存完的新原因";
  await openModal(page);
  await addBlockedPeriod(page, { device: "CH-04", reason });
  const id = await idOf(await apiAs(page), reason);
  const releaseSave = await hold(page, "PATCH", `${LIST_API}/${id}`);

  await rowOf(page, reason).getByRole("button", { name: "編輯" }).click();
  await reasonInput(page).fill(saved);
  await modal(page).getByRole("button", { name: "儲存變更" }).click();
  await modal(page).getByRole("button", { name: "取消" }).click();
  await expect(rowOf(page, reason).getByRole("button", { name: "編輯" })).toBeDisabled();

  await releaseSave();
  await rowOf(page, saved).getByRole("button", { name: "編輯" }).click();
  await expect(reasonInput(page)).toHaveValue(saved);
});

/** 改原因、按儲存，還沒存完就關掉視窗再打開。 */
async function saveThenReopen(page, reason, saved) {
  await rowOf(page, reason).getByRole("button", { name: "編輯" }).click();
  await reasonInput(page).fill(saved);
  await modal(page).getByRole("button", { name: "儲存變更" }).click();
  await page.keyboard.press("Escape");
  await expect(modal(page)).toBeHidden();
  await openModal(page);
}

test("編輯還沒存完就關掉視窗，再打開也不能編輯，存完再編輯帶出的是新內容", async ({ page }) => {
  const reason = "E2E 關窗前的舊原因";
  const saved = "E2E 關窗後才存好的原因";
  await openModal(page);
  await addBlockedPeriod(page, { device: "CH-04", reason });
  const id = await idOf(await apiAs(page), reason);
  const releaseSave = await hold(page, "PATCH", `${LIST_API}/${id}`);

  await saveThenReopen(page, reason, saved);
  await expect(rowOf(page, reason).getByRole("button", { name: "編輯" })).toBeDisabled();

  await releaseSave();
  await rowOf(page, saved).getByRole("button", { name: "編輯" }).click();
  await expect(reasonInput(page)).toHaveValue(saved);
});

// 重開時的那次讀取可能在存好之前就讀完、存好之後才傳回來，內容是舊的，不能蓋掉新的。
test("重開視窗時讀到的舊清單晚回來，不會蓋掉剛存好的內容", async ({ page }) => {
  const reason = "E2E 晚回來的舊原因";
  const saved = "E2E 不該被蓋掉的原因";
  await openModal(page);
  await addBlockedPeriod(page, { device: "CH-04", reason });
  const api = await apiAs(page);
  const id = await idOf(api, reason);
  const oldList = await api("GET", LIST_API);
  const releaseSave = await hold(page, "PATCH", `${LIST_API}/${id}`);
  // 扣住的是重開視窗的那次讀取，存完之後的重新讀取照常
  const releaseOldRead = await holdNext(page, LIST_PATH, (route) => route.fulfill({ json: oldList }));

  await saveThenReopen(page, reason, saved);
  await releaseSave();
  await expect(rowOf(page, saved)).toHaveCount(1);

  await releaseOldRead();
  await settle(page);
  await expect(rowOf(page, saved)).toHaveCount(1);
  await expect(rowOf(page, reason)).toHaveCount(0);
});

test("關掉視窗後才發現沒收到回應，再打開的視窗也會換成最新內容", async ({ page }) => {
  const reason = "E2E 關窗後斷線的舊原因";
  const saved = "E2E 關窗後斷線時存好的原因";
  await openModal(page);
  await addBlockedPeriod(page, { device: "CH-04", reason });
  const id = await idOf(await apiAs(page), reason);
  const loseResponse = await holdNext(page, ITEM_PATH, async (route) => {
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  });

  await saveThenReopen(page, reason, saved);
  await expect(rowOf(page, reason).getByRole("button", { name: "編輯" })).toBeDisabled();
  await loseResponse();

  await expect(page.getByText(MAYBE_SAVED_TEXT)).toBeVisible();
  await rowOf(page, saved).getByRole("button", { name: "編輯" }).click();
  await expect(reasonInput(page)).toHaveValue(saved);
  expect((await (await apiAs(page))("GET", LIST_API)).find((p) => p.id === id).reason).toBe(saved);
});

// 存檔途中關窗重開會重讀清單，可能已經先讀到那一筆，新增的回應才到，再放一次就變成兩列。
test("清單比新增的回應先讀到那一筆時，不會重複列出", async ({ page }) => {
  const reason = "E2E 清單先讀到";
  await openModal(page);
  const { isStored, release } = await holdResponse(page, "POST", LIST_PATH);
  await fillNew(page, reason);
  await submitNew(page).click();
  await isStored;
  await page.keyboard.press("Escape");
  await expect(modal(page)).toBeHidden();
  await openModal(page);
  await expect(rowOf(page, reason)).toHaveCount(1);

  await breakListReads(page, LIST_PATH); // 只讓新增之後的重新讀取失敗
  release();
  await expect(modal(page).getByText(STALE_TEXT)).toBeVisible();
  await expect(rowOf(page, reason)).toHaveCount(1);
});

// 從沒讀到過清單時只列剛存好的那一筆，會讓人以為其他時段都不存在。
test("存檔途中關窗重開、清單讀不到時，存好後仍說讀取失敗，不會只列出那一筆", async ({ page }) => {
  const reason = "E2E 重開後讀不到";
  await openModal(page);
  const releaseSave = await hold(page, "POST", LIST_API,
    (route) => (route.request().method() === "GET" ? route.fallback() : route.continue()));
  await fillNew(page, reason);
  await breakListReads(page, LIST_PATH);
  await submitNew(page).click();
  await page.keyboard.press("Escape");
  await expect(modal(page)).toBeHidden();
  await openModal(page);
  await expect(modal(page).getByText("連不到伺服器")).toBeVisible();

  await releaseSave();
  await expect(page.getByText("已新增")).toBeVisible();
  await settle(page);
  await expect(modal(page).getByText("連不到伺服器")).toBeVisible();
  await expect(rowOf(page, reason)).toHaveCount(0);
  await expect(newButton(page)).toBeDisabled();

  await restoreReadsAndRetry(page);
  await expect(rowOf(page, SEEDED_REASON)).toBeVisible();
  await expect(rowOf(page, reason)).toHaveCount(1);
});

test("前一筆晚被拒絕時，錯誤不會寫在後來新開的表單上", async ({ page }) => {
  const detail = "E2E 前一筆被拒絕";
  const second = "E2E 不該看到錯誤的表單";
  await openModal(page);
  const releaseSave = await hold(page, "POST", LIST_API,
    (route) => (route.request().method() === "POST"
      ? route.fulfill({ status: 400, json: { detail } }) : route.continue()));
  await fillNew(page, "E2E 會被拒絕");
  await submitNew(page).click();
  await modal(page).getByRole("button", { name: "取消" }).click();
  await fillNew(page, second);

  await releaseSave();
  await expect(page.getByText(detail)).toBeVisible();
  await expect(modal(page).getByText(detail)).toHaveCount(0);
  await expect(reasonInput(page)).toHaveValue(second);
});

test("存好之後清單還在重新讀取，就可以再新增下一筆", async ({ page }) => {
  const first = "E2E 清單讀很慢";
  const second = "E2E 不用等清單";
  await openModal(page);
  await expect(rowOf(page, SEEDED_REASON)).toBeVisible();
  const releaseRead = await hold(page, "GET", LIST_API);
  await addBlockedPeriod(page, { device: "CH-05", reason: first });

  await fillNew(page, second);
  await submitNew(page).click();
  await expect(modal(page).getByText("新增時段", { exact: true })).toBeHidden();

  await releaseRead();
  await expect(rowOf(page, first)).toHaveCount(1);
  await expect(rowOf(page, second)).toHaveCount(1);
});

test("後端明確拒絕編輯時，照樣說出原因，不說可能已經存好", async ({ page }) => {
  const reason = "E2E 編輯途中被刪掉";
  await openModal(page);
  await addBlockedPeriod(page, { device: "CH-03", reason });
  await rowOf(page, reason).getByRole("button", { name: "編輯" }).click();

  // 編輯到一半，別人把那一筆刪掉，後端會回「找不到」
  await deleteElsewhere(page, reason);
  await modal(page).getByRole("button", { name: "儲存變更" }).click();

  await expect(modal(page).getByText("找不到")).toBeVisible();
  await expectNotSaid(page, MAYBE_SAVED_TEXT);
});

// 清單已經讀到過，按重試時就算讀得很慢，還是可以新增。新增完會再讀一次，
// 重試的結果這時才回來就已經過期，不管成功或失敗都不能動到畫面。
for (const { name, respond } of [
  { name: "失敗", respond: (route) => route.abort() },
  { name: "舊清單", respond: (route) => route.fulfill({ json: [] }) },
]) {
  test(`重試晚回來的${name}，不會蓋掉新增後的清單`, async ({ page }) => {
    const reason = `E2E 晚到的${name}`;
    await openModal(page);
    await expect(rowOf(page, SEEDED_REASON)).toBeVisible();
    await breakListReads(page, LIST_PATH);
    await addBlockedPeriod(page, { device: "CH-05", reason: `E2E 重試前的${name}` });
    await expect(modal(page).getByText(STALE_TEXT)).toBeVisible();

    await page.unroute(LIST_PATH);
    const releaseRetry = await holdNext(page, LIST_PATH, respond);
    await modal(page).getByRole("button", { name: "重試" }).click();
    await fillNew(page, reason);
    await submitNew(page).click();
    await expect(rowOf(page, reason)).toBeVisible();

    await releaseRetry();
    await settle(page);

    await expect(rowOf(page, reason)).toBeVisible();
    await expect(modal(page).getByText(STALE_TEXT)).toBeHidden();
  });
}
