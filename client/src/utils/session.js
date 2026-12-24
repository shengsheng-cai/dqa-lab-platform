// 登入狀態存在 localStorage 的哪幾個鍵，以及怎麼清乾淨。
//
// 以前這些鍵在兩個地方各列一次：App.jsx 的登出與 session 過期用一份，
// api.js 收到 401 時用另一份。少清一個鍵不會報錯，只會讓下一次進站
// 從殘留的值判斷身分。

const SESSION_KEYS = [
  "demo_password",
  "user_token",
  "user_role",
  "user_display_name",
];

/** 清掉所有登入痕跡。不負責導頁，呼叫端自己決定要去哪。 */
export function clearSession() {
  for (const key of SESSION_KEYS) {
    localStorage.removeItem(key);
  }
}

const OWNER_KEY = "session_owner";

/** 目前登入的是誰；登出後留著，就是上一個登入的人。帳號是固定的，訪客每次登入都不同。 */
export const sessionOwner = () => localStorage.getItem(OWNER_KEY);

/** 記下登入痕跡，前一個人的先清掉。owner 最後寫：別的分頁看到它變了，其他的都已經換好。 */
export function startSession(entries, owner) {
  clearSession();
  for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value);
  localStorage.setItem(OWNER_KEY, owner);
  localStorage.removeItem(LAST_END_KEY);
  sessionStorage.removeItem(ATTEMPT_KEY);
}

// 這次登入的編號，登入成功才換新的。沒收到回應時再試，後端才認得是同一次、不重複扣次數。
// 放 sessionStorage：重新整理之後再試也還是同一次。
const ATTEMPT_KEY = "login_attempt";

export function loginAttemptId() {
  let id = sessionStorage.getItem(ATTEMPT_KEY);
  if (!id) {
    id = `${Date.now()}-${Math.random()}`;
    sessionStorage.setItem(ATTEMPT_KEY, id);
  }
  return id;
}

/** 別的分頁換成另一個人登入時通知。只是登出不算：這一頁下一次請求就會被帶回登入頁。 */
export function onSessionOwnerChange(callback) {
  const owner = sessionOwner();
  const check = (e) => {
    if (e.key === OWNER_KEY && e.newValue && e.newValue !== owner) callback();
  };
  window.addEventListener("storage", check);
  return () => window.removeEventListener("storage", check);
}

// 被踢回登入頁時會整頁重新載入，原因要先存起來，登入頁才說得出來。
// 放 sessionStorage：只跟這個分頁有關，也不是登入痕跡。
const EXPIRED_KEY = "session_expired";
// 先被踢的分頁會清掉共用的憑證，別的分頁之後的請求沒帶憑證，後端說不出原因，所以留給它們看。
const LAST_END_KEY = "session_end_reason";

/** reason 是後端說得出來的特定原因；沒有的話沿用別的分頁知道的，再沒有就是過期。 */
export function markSessionExpired(reason) {
  const told = reason || localStorage.getItem(LAST_END_KEY) || "登入已過期，請重新登入";
  localStorage.setItem(LAST_END_KEY, told);
  sessionStorage.setItem(EXPIRED_KEY, told);
}

/** 上次被踢出來的原因，沒有就是空字串 */
export function sessionExpiredReason() {
  return sessionStorage.getItem(EXPIRED_KEY) || "";
}

export function clearSessionExpired() {
  sessionStorage.removeItem(EXPIRED_KEY);
}
