import { test, expect } from "@playwright/test";

import { resetBackend } from "../helpers/backend.js";
import { loginAsAdmin } from "../helpers/login.js";

test.beforeAll(resetBackend);

const DEVICE = "CH-01"; // 維護頁預設選的那台，demo 重灌後校驗與維護各有一筆

const FORMS = [
  {
    title: "校驗紀錄",
    required: [{ placeholder: "admin", label: "建立人" }],
    date: "校驗日期",
  },
  {
    title: "維護紀錄",
    required: [
      { placeholder: "維護內容說明", label: "說明" },
      { placeholder: "王工程師", label: "執行人員" },
    ],
    date: "維護日期",
  },
];

/** 記下送出去的寫入。前端先擋的意思是這裡一筆都沒有，不是送出去再被後端退回。 */
function recordWrites(page) {
  const writes = [];
  page.on("request", (req) => {
    if (["POST", "PUT"].includes(req.method()) && /\/(calibrations|maintenances)/.test(req.url())) {
      writes.push(`${req.method()} ${new URL(req.url()).pathname}`);
    }
  });
  return writes;
}

const section = (page, title) => page.getByText(title, { exact: true }).locator("../..");

async function openForm(page, { title, required }, action) {
  await section(page, title).getByRole("button", { name: action === "新增" ? "+ 新增" : "編輯" }).first().click();
  const dialog = page.getByRole("dialog", { name: `${action}${title} — ${DEVICE}` });
  await expect(dialog).toBeVisible();
  for (const { placeholder } of required) {
    await dialog.getByPlaceholder(placeholder, { exact: true }).fill("E2E");
  }
  return dialog;
}

const save = (dialog) => dialog.getByRole("button", { name: "儲存", exact: true }).click();

const pick = (dialog, label, part, value) =>
  dialog.getByRole("combobox", { name: `${label}：${part}`, exact: true }).selectOption(String(value));

test.beforeEach(async ({ page }) => {
  await loginAsAdmin(page);
  await page.getByRole("button", { name: "維護", exact: true }).click();
  await expect(page.getByText("校驗紀錄", { exact: true })).toBeVisible();
});

for (const form of FORMS) {
  for (const action of ["新增", "編輯"]) {
    test(`${action}${form.title}：必填欄位空白時說出缺哪一欄，不送出`, async ({ page }) => {
      const writes = recordWrites(page);
      const dialog = await openForm(page, form, action);

      for (const { placeholder, label } of form.required) {
        const input = dialog.getByPlaceholder(placeholder, { exact: true });
        for (const blank of ["", "   "]) {
          await input.fill(blank);
          await save(dialog);
          await expect(page.getByText(`${label} 為必填`, { exact: true })).toBeVisible();
          // 關掉這一則，下一次看到的才確定是新跳出來的
          await page.getByRole("button", { name: "關閉通知" }).click();
          await expect(page.getByText(`${label} 為必填`, { exact: true })).toHaveCount(0);
        }
        await input.fill("E2E");
      }

      await expect(dialog).toBeVisible();
      expect(writes).toEqual([]);
    });

    test(`${action}${form.title}：下次日期早一天就擋下，同一天可以存`, async ({ page }) => {
      const writes = recordWrites(page);
      const dialog = await openForm(page, form, action);
      const year = new Date().getFullYear();
      const next = `下次${form.date}`;

      const setNext = dialog.getByRole("button", { name: "＋ 設定日期" });
      if (await setNext.isVisible()) await setNext.click();
      for (const [label, day] of [[form.date, 15], [next, 14]]) {
        await pick(dialog, label, "年", year);
        await pick(dialog, label, "月", 6);
        await pick(dialog, label, "日", day);
      }
      // 台北凌晨換成 UTC 是前一天，後端分不出早了一天，所以畫面要照本地日期自己比
      if (form.title === "維護紀錄") await pick(dialog, form.date, "時", "01");

      await save(dialog);
      await expect(page.getByText(`${next}不能早於${form.date}`, { exact: true })).toBeVisible();
      await expect(dialog).toBeVisible();
      expect(writes).toEqual([]);

      await pick(dialog, next, "日", 15);
      await save(dialog);
      await expect(page.getByText(`${action === "編輯" ? "更新" : action}成功`, { exact: true })).toBeVisible();
      await expect(dialog).toBeHidden();
    });
  }
}

// 以前打文字、填 0 或留白會變成 365 存進去，-5 照存，「30天」存成 30，畫面都說成功。
// 天數各用一個種子資料沒有的數字，表格裡看到的才確定是這次存的
for (const [action, success, days] of [["新增", "新增成功", "181"], ["編輯", "更新成功", "182"]]) {
  test(`${action}校驗紀錄：間隔不是大於 0 的整數就擋下，改對才存`, async ({ page }) => {
    const writes = recordWrites(page);
    const dialog = await openForm(page, FORMS[0], action);
    const interval = dialog.getByPlaceholder("365", { exact: true });
    const message = page.getByText("間隔(天)必須是大於 0 的整數", { exact: true });
    await expect(dialog.getByText("間隔(天) *", { exact: true })).toBeVisible();

    for (const bad of ["三十", "30天", "0", "-5", "1.5", "", "   "]) {
      await interval.fill(bad);
      await save(dialog);
      await expect(message).toBeVisible();
      await page.getByRole("button", { name: "關閉通知" }).click();
      await expect(message).toHaveCount(0);
    }
    await expect(dialog).toBeVisible();
    expect(writes).toEqual([]);

    await interval.fill(days);
    await save(dialog);
    await expect(page.getByText(success, { exact: true })).toBeVisible();
    await expect(page.getByRole("cell", { name: `${days}天`, exact: true })).toBeVisible();
  });
}
