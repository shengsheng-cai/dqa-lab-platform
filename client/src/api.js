import axios from "axios";
import { translateErrorMessage, getRecoveryHint } from "./errorMessages";
import { clearSession, markSessionExpired } from "./utils/session";

const API_BASE = import.meta.env.VITE_API_URL ?? "http://localhost:8000";

const api = axios.create({
  baseURL: API_BASE,
});

// 後端一直不回應時，讀取等這麼久就算失敗，不然畫面會永遠停在載入中。
// 寫入不設：等不到回應不代表沒存到，自動放棄會讓人再送一次，變成兩筆。
export const RESPONSE_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;

api.interceptors.request.use((config) => {
  const userToken = localStorage.getItem("user_token");
  if (userToken) {
    config.headers["X-User-Token"] = userToken;
  } else {
    const pwd = localStorage.getItem("demo_password") || "";
    if (pwd) config.headers["X-Demo-Password"] = pwd;
  }
  if (config.method === "get" && !config.timeout) {
    config.timeout = config.responseType === "blob" ? DOWNLOAD_TIMEOUT_MS : RESPONSE_TIMEOUT_MS;
  }
  return config;
});

api.interceptors.response.use(
  (res) => res,
  (err) => {
    if (err.response?.status === 401) {
      const stale = handleUnauthorized(err.config.headers, err.response.data);
      if (stale) err.response.data = { detail: stale };
    }
    // 轉譯錯誤訊息為使用者友善版本，並附上恢復建議
    if (err.response?.data?.detail) {
      const translated = translateErrorMessage(err.response.data.detail);
      err.response.data.detail = translated;
      err.response.data.hint = getRecoveryHint(translated);
    }
    return Promise.reject(err);
  },
);

// 使用者在這一頁自己按了登出。登出後 Token 就作廢，還沒回來的請求會收到 401，
// 那不是過期，不能再把人踢一次、說「登入已過期」。重新登入時要改回 false。
let signedOut = false;

export function setSignedOut(value) {
  signedOut = value;
}

/**
 * Token 失效時：清掉登入痕跡並回登入頁，由登入頁說明登入已過期。
 *
 * 跟 buildAuthHeaders 同一個理由放在這裡——走原生 fetch 的呼叫（AI 串流要邊收邊顯示，
 * 用不了 axios）繞過上面的攔截器，請求那一半靠 buildAuthHeaders，回應這一半靠這支。
 * 沒有它的話，Token 過期只會在畫面上留下一句話，人得等下一次背景輪詢才被踢回登入頁。
 *
 * 要傳那個請求送出時的標頭：登出再登入之後，上一次登入送的請求可能這時才被拒絕，
 * 失效的是舊憑證，不能把剛登入的人踢出去。這種情況回傳要顯示的訊息，由呼叫端當一般失敗處理；
 * 後端那句會叫人重新登入，可是人還在登入中，不能直接顯示。其他情況回傳 null，呼叫端不用再說什麼。
 *
 * body 是後端的回應內容，用來分辨是過期，還是同一個帳號在別處登入。
 */
export function handleUnauthorized(sentHeaders, body) {
  if (signedOut) return null;
  const current = credentialIn(buildAuthHeaders());
  if (current && current !== credentialIn(sentHeaders)) return "剛才重新登入過，請再試一次";
  markSessionExpired(body?.code === "signed_in_elsewhere" && "這個帳號已在別處登入，請重新登入");
  clearSession();
  window.location.href = "/";
  return null;
}

const credentialIn = (headers) => headers["X-User-Token"] || headers["X-Demo-Password"];

export function buildAuthHeaders() {
  const userToken = localStorage.getItem("user_token");
  if (userToken) {
    return { "Content-Type": "application/json", "X-User-Token": userToken };
  }
  const pwd = localStorage.getItem("demo_password") || "";
  return {
    "Content-Type": "application/json",
    ...(pwd ? { "X-Demo-Password": pwd } : {}),
  };
}

const WS_BASE = import.meta.env.VITE_WS_BASE_URL
  || (API_BASE === ""
    ? (window.location.protocol === "https:" ? "wss://" : "ws://") + window.location.host
    : API_BASE.replace(/^http/, "ws"));

export default api;
export { API_BASE, WS_BASE };
