import { test, expect } from "@playwright/test";

import { apiAs } from "../helpers/api.js";
import { resetBackend } from "../helpers/backend.js";
import { hold, settle } from "../helpers/hold.js";
import { loginAsAdmin } from "../helpers/login.js";
import { closeModal } from "../helpers/modal.js";

test.beforeAll(resetBackend);

// 詳情視窗開著的時候，別人已經把同一筆排程結案。以前在這裡按取消會真的改掉結果，
// 已完成的測試就變成已取消。現在後端會擋，畫面要說出原因，並換成最新的狀態。

const RUNNING = "PRJ-2025-087"; // seed 的進行中排程
const PENDING = "PRJ-2025-099"; // seed 的待審核排程
const CONFIRMED = "PRJ-2025-095"; // seed 的已確認排程，20 小時後才開始

const rowOf = (page, project) => page.getByRole("row").filter({ hasText: project });

/** 登入並打開那筆的詳情。回傳視窗，以及「另一個人」改這筆排程用的函式。 */
async function openDetail(page, project) {
  await loginAsAdmin(page);
  await page.getByRole("button", { name: /^排程/ }).click();
  await rowOf(page, project).click();
  const detail = page.getByRole("dialog", { name: "排程詳情" });
  await expect(detail).toBeVisible();

  const api = await apiAs(page);
  const { id } = (await api("GET", "/api/schedules")).find((s) => s.project_number === project);
  return {
    detail,
    id,
    patchElsewhere: (body) => api("PATCH", `/api/schedules/${id}`, body),
    current: () => api("GET", `/api/schedules/${id}`),
  };
}

test("別人已經完成的排程，在舊畫面按取消不會改掉，並換成最新狀態", async ({ page }) => {
  const { detail, patchElsewhere, current } = await openDetail(page, RUNNING);
  await detail.getByRole("button", { name: "取消排程" }).click();
  await detail.getByPlaceholder(/測試需求變更/).fill("不做了");

  await patchElsewhere({ status: "已完成", note: "別人寫的備註" });
  await expect(detail.getByText("進行中", { exact: true })).toBeVisible();
  await detail.getByRole("button", { name: "確認取消排程" }).click();

  await expect(page.getByRole("status")).toContainText("排程已是「已完成」");
  await expect(detail.getByText("已完成", { exact: true })).toBeVisible();
  await expect(rowOf(page, RUNNING)).toContainText("已完成");
  // 取消的那一段要整個收掉，不能留一個填了沒用的原因欄
  await expect(detail.getByPlaceholder(/測試需求變更/)).toBeHidden();
  await expect(detail.getByRole("button", { name: /取消排程|返回/ })).toHaveCount(0);
  // 沒動過備註的話也要換成最新的，否則按「儲存備註」會把別人寫的蓋掉
  await expect(detail.getByPlaceholder("可選")).toHaveValue("別人寫的備註");
  await expect(detail.getByRole("button", { name: "儲存備註" })).toBeDisabled();

  expect(await current()).toMatchObject({ status: "已完成", rejection_note: null });
});

test("別人已經取消的申請，在舊畫面按確認不會成立，並換成最新狀態", async ({ page }) => {
  const { detail, patchElsewhere, current } = await openDetail(page, PENDING);
  await detail.getByPlaceholder("可選").fill("我寫到一半的備註");

  await patchElsewhere({ status: "已取消", rejection_note: "樣品不來了" });
  await detail.getByRole("button", { name: "確認排程" }).click();

  await expect(page.getByRole("status")).toContainText("排程已是「已取消」");
  await expect(detail.getByText("已取消", { exact: true })).toBeVisible();
  await expect(detail.getByText("樣品不來了")).toBeVisible();
  await expect(detail.getByRole("button", { name: "確認排程" })).toHaveCount(0);
  // 自己打到一半的字不能被更新洗掉
  await expect(detail.getByPlaceholder("可選")).toHaveValue("我寫到一半的備註");

  expect((await current()).status).toBe("已取消");
});

test("還在讀最新狀態時關掉視窗，讀回來不會又把它打開", async ({ page }) => {
  const { detail, patchElsewhere, id } = await openDetail(page, CONFIRMED);
  await detail.getByRole("button", { name: "取消排程" }).click();
  await patchElsewhere({ status: "已完成" });

  const releaseLatest = await hold(page, "GET", `/api/schedules/${id}`);
  await detail.getByRole("button", { name: "確認取消排程" }).click();
  await expect(page.getByRole("status")).toContainText("排程已是「已完成」");
  await closeModal(page, "排程詳情");
  // 清單自己會更新，不用等那一筆
  await expect(rowOf(page, CONFIRMED)).toContainText("已完成");

  await releaseLatest();
  await settle(page);
  await expect(detail).toBeHidden();
});
