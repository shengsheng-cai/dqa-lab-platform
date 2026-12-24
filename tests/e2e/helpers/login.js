import { expect } from "@playwright/test";

// 讀測試專用的假密碼，由 run-e2e.sh 設定，不是 backend/.env 裡的真密碼。
// 直接跑 playwright（沒經過 run-e2e.sh）時會沒有這個變數，
// 這裡明講原因，不然只會看到 locator.fill 收到 undefined 的型別錯誤。
function requireEnv(name) {
  const v = process.env[name];
  if (!v) {
    throw new Error(
      `沒有 ${name}。請用 \`make test-e2e\` 執行；` +
      "要直接跑 playwright 的話，先自己 export 這個環境變數。",
    );
  }
  return v;
}

export const adminPassword = () => requireEnv("E2E_ADMIN_PASSWORD");

// 在目前這一頁填好管理員帳密送出，不管進不進得去。不換頁：有的測試要接著同一頁操作。
export async function submitAdminLogin(page, password = adminPassword()) {
  await page.getByPlaceholder("帳號").fill("admin");
  await page.getByPlaceholder("密碼").fill(password);
  await page.getByRole("button", { name: "登入", exact: true }).click();
}

// 用管理員身分登入。
//
// 註：smoke.spec.js 沒有用這個 helper，那支是在「測登入本身」，
// 步驟要攤開來看得到，不能藏在函式裡。
export async function loginAsAdmin(page) {
  await page.goto("/");
  await submitAdminLogin(page);
  await expect(page.getByPlaceholder("密碼")).toBeHidden();
}

export async function openGuestLogin(page) {
  await page.goto("/");
  await page.getByRole("button", { name: "訪客模式" }).click();
}

// 只把訪客 Token 送出去，不管進不進得去。要驗「進不來」的測試用這支。
export async function submitGuestToken(page, token) {
  await openGuestLogin(page);
  await page.getByPlaceholder(/訪客 Token/).fill(token);
  await page.getByRole("button", { name: "進入系統" }).click();
}

// 用訪客身分登入。沒給 Token 就按一鍵訪客體驗，不用先開 Token。
export async function loginAsGuest(page, token) {
  if (token) {
    await submitGuestToken(page, token);
  } else {
    await openGuestLogin(page);
    await page.getByRole("button", { name: "🚀 一鍵訪客體驗" }).click();
  }
  await expect(page.getByPlaceholder(/訪客 Token/)).toBeHidden();
}
