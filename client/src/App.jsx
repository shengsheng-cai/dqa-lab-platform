import { useState, useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import ControlCenter from "./ControlCenter";
import { ToastProvider } from "./components/Toast";
import { useToast } from "./components/useToast";
import { API_BASE, RESPONSE_TIMEOUT_MS, setSignedOut } from "./api";
import api from "./api";
import { claimChats } from "./ai/aiStorage";
import {
  clearSession, clearSessionExpired, loginAttemptId, onSessionOwnerChange, sessionExpiredReason, startSession,
} from "./utils/session";

// 只看有沒有登入痕跡，過期與否由後端決定。以前這裡會自己把登入滿 8 小時的訪客登出，
// 使用次數已經用完的人就再也進不來，而他的 Token 其實還沒到期。
function hasSession() {
  if (localStorage.getItem("user_token") || localStorage.getItem("demo_password")) return true;
  clearSession();
  return false;
}

function getCurrentRole() {
  return localStorage.getItem("user_role") || "guest";
}

// 登入用的請求。連不上後端時 fetch 自己會拋錯；拿得到回應就代表後端開著，
// 出錯要說是伺服器錯誤，不能說成 offline。那時的內容常常是純文字，不是 JSON。
// 一直不回應也要放棄並說出來，不然按鈕會永遠停在「驗證中」。
async function requestLogin(path, options) {
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    signal: AbortSignal.timeout(RESPONSE_TIMEOUT_MS),
  });
  const data = await res.json().catch((err) => {
    if (err instanceof SyntaxError) return null;
    throw err;  // 讀到一半逾時或斷線，不是內容格式的問題
  });
  if (res.ok && data) return data;
  // 只有打錯（401）和被鎖（429）的說明是寫給登入的人看的
  const reason = [401, 429].includes(res.status) && data?.detail;
  const err = new Error(reason || `伺服器錯誤（${res.status}），請稍後再試`);
  err.userFacing = true;
  throw err;
}

function postLogin(path, body) {
  return requestLogin(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function fetchGuestHint() {
  return (await requestLogin("/api/auth/guest-hint")).token;
}

function LoginPage({ onLogin, notice }) {
  const [mode, setMode] = useState("user");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [pwdInput, setPwdInput] = useState("");
  const [error, setError] = useState(sessionExpiredReason);
  const [loading, setLoading] = useState(false);
  const [backendOffline, setBackendOffline] = useState(false);
  const [oneClickAvailable, setOneClickAvailable] = useState(true);
  // 缺欄位時要把焦點送回那一欄，不能只是靜靜地不做事
  const usernameRef = useRef(null);
  const passwordRef = useRef(null);
  const tokenRef = useRef(null);

  // 說過一次就好，之後重新整理不再出現
  useEffect(() => clearSessionExpired(), []);

  useEffect(() => {
    fetchGuestHint()
      .then((token) => setOneClickAvailable(Boolean(token)))
      // 問不到不等於沒開放。按鈕照樣留著，按下去會重新問，還是不行才說原因
      .catch(() => {});
  }, []);

  const showLoginFailure = (err) => {
    if (err.userFacing) setError(err.message);
    // 等不到回應是 TimeoutError；回應讀到一半才逾時，Chrome 給的是 AbortError
    else if (["TimeoutError", "AbortError"].includes(err.name)) setError("伺服器沒有回應，請稍後再試");
    else setBackendOffline(true);
  };

  const handleUserLogin = async () => {
    // 送出中按鈕會停用，但在輸入欄按 Enter 不經過按鈕，要另外擋
    if (loading) return;
    if (!username.trim()) {
      setError("請輸入帳號");
      usernameRef.current?.focus();
      return;
    }
    if (!password.trim()) {
      setError("請輸入密碼");
      passwordRef.current?.focus();
      return;
    }
    setLoading(true);
    setError("");
    setBackendOffline(false);
    try {
      const data = await postLogin("/api/auth/login", { username, password });
      const owner = `user:${data.user_id}`;
      claimChats(owner);
      startSession({
        user_token: data.token,
        user_role: data.role,
        user_display_name: data.display_name,
      }, owner);
      onLogin();
    } catch (err) {
      showLoginFailure(err);
    } finally {
      setLoading(false);
    }
  };

  const enterAsGuest = async (getToken) => {
    setLoading(true);
    setError("");
    setBackendOffline(false);
    try {
      const token = await getToken();
      if (!token) {
        // 只有一鍵體驗會拿到空的：後端明確說沒開放，再按也沒用
        setOneClickAvailable(false);
        setError("目前沒有開放一鍵體驗");
        return;
      }
      const attemptId = loginAttemptId();
      const data = await postLogin("/api/auth/demo-login", { token, attempt_id: attemptId });
      const owner = `guest:${attemptId}`;
      claimChats(owner);
      // 存後端發的通行證，不是輸入的 Token：後端不認沒登入過的 Token
      startSession({ demo_password: data.token, user_role: "guest" }, owner);

      Promise.resolve().then(onLogin);
    } catch (err) {
      showLoginFailure(err);
    } finally {
      setLoading(false);
    }
  };

  const handleDemoLogin = () => {
    if (loading) return;
    if (!pwdInput.trim()) {
      setError("請輸入訪客 Token");
      tokenRef.current?.focus();
      return;
    }
    enterAsGuest(() => pwdInput);
  };

  // 按下去才拿 Token，不用開頁時那一個：登入頁開著放久了，那個可能已經快到期或失效
  const handleOneClickLogin = () => enterAsGuest(fetchGuestHint);

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        height: "100vh",
        backgroundColor: "#0d1117",
        flexDirection: "column",
        fontFamily: "system-ui, -apple-system, sans-serif",
      }}
    >
      <div
        style={{
          background: "#161b22",
          border: "1px solid #30363d",
          borderRadius: 12,
          padding: "40px 48px",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 16,
          minWidth: 340,
          maxWidth: 400,
        }}
      >
        <span style={{ color: "#58a6ff", fontWeight: 700, fontSize: 28, letterSpacing: -0.5 }}>
          DQA Lab
        </span>
        <span style={{ color: "#8b949e", fontSize: 12, marginTop: -6 }}>
          環境測試實驗室管理平台
        </span>

        {backendOffline ? (
          <div
            style={{
              width: "100%",
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
            <div
              style={{
                padding: "12px 14px",
                background: "#2d1f00",
                border: "1px solid #f0a50044",
                borderRadius: 8,
              }}
            >
              <div
                style={{
                  color: "#f0a500",
                  fontWeight: 700,
                  fontSize: 13,
                  marginBottom: 6,
                }}
              >
                後端目前 offline
              </div>
              <div style={{ color: "#8b949e", fontSize: 12, lineHeight: 1.6 }}>
                請在專案根目錄執行 <code>make dev</code> 啟動後端。
              </div>
            </div>
            <button
              onClick={() => setBackendOffline(false)}
              style={{
                padding: "7px",
                background: "transparent",
                color: "#8b949e",
                border: "1px solid #30363d",
                borderRadius: 6,
                cursor: "pointer",
                fontSize: 11,
              }}
            >
              返回登入
            </button>
          </div>
        ) : (
          <>
            <div style={{ display: "flex", gap: 6, width: "100%" }}>
              <button
                onClick={() => {
                  setMode("user");
                  setError("");
                }}
                aria-current={mode === "user" ? "true" : undefined}
                style={{
                  flex: 1,
                  fontSize: 12,
                  padding: "5px",
                  borderRadius: 6,
                  cursor: "pointer",
                  background: mode === "user" ? "#21262d" : "transparent",
                  color: mode === "user" ? "#cdd9e5" : "#8b949e",
                  border: `1px solid ${mode === "user" ? "#30363d" : "transparent"}`,
                  fontWeight: mode === "user" ? 600 : 400,
                }}
              >
                帳號登入
              </button>
              <button
                onClick={() => {
                  setMode("demo");
                  setError("");
                }}
                aria-current={mode === "demo" ? "true" : undefined}
                style={{
                  flex: 1,
                  fontSize: 12,
                  padding: "5px",
                  borderRadius: 6,
                  cursor: "pointer",
                  background: mode === "demo" ? "#21262d" : "transparent",
                  color: mode === "demo" ? "#cdd9e5" : "#8b949e",
                  border: `1px solid ${mode === "demo" ? "#30363d" : "transparent"}`,
                  fontWeight: mode === "demo" ? 600 : 400,
                }}
              >
                訪客模式
              </button>
            </div>

            {mode === "user" ? (
              <div
                style={{
                  width: "100%",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                }}
              >
                <input
                  ref={usernameRef}
                  type="text"
                  placeholder="帳號"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && handleUserLogin()}
                  style={{
                    padding: "10px 14px",
                    borderRadius: 6,
                    border: "1px solid #30363d",
                    background: "#0d1117",
                    color: "#cdd9e5",
                    fontSize: 14,
                    width: "100%",
                    boxSizing: "border-box",
                    transition: "border-color .15s",
                  }}
                />
                <input
                  ref={passwordRef}
                  type="password"
                  placeholder="密碼"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && handleUserLogin()}
                  style={{
                    padding: "10px 14px",
                    borderRadius: 6,
                    border: "1px solid #30363d",
                    background: "#0d1117",
                    color: "#cdd9e5",
                    fontSize: 14,
                    width: "100%",
                    boxSizing: "border-box",
                    transition: "border-color .15s",
                  }}
                />
                <button
                  onClick={handleUserLogin}
                  disabled={loading}
                  style={{
                    padding: "10px",
                    borderRadius: 6,
                    background: loading ? "#21262d" : "#238636",
                    color: loading ? "#484f58" : "#fff",
                    border: "none",
                    cursor: loading ? "not-allowed" : "pointer",
                    fontWeight: 700,
                    fontSize: 14,
                  }}
                >
                  {loading ? "驗證中..." : "登入"}
                </button>
              </div>
            ) : (
              <div
                style={{
                  width: "100%",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                }}
              >
                {oneClickAvailable && (
                  <button
                    onClick={handleOneClickLogin}
                    disabled={loading}
                    style={{
                      padding: "10px",
                      borderRadius: 6,
                      background: loading ? "#21262d" : "#1f6feb",
                      color: loading ? "#484f58" : "#fff",
                      border: "none",
                      cursor: loading ? "not-allowed" : "pointer",
                      fontWeight: 700,
                      fontSize: 14,
                    }}
                  >
                    {loading ? "驗證中..." : "🚀 一鍵訪客體驗"}
                  </button>
                )}
                <input
                  ref={tokenRef}
                  type="text"
                  placeholder="請輸入訪客 Token（8 碼）"
                  value={pwdInput}
                  onChange={(e) => setPwdInput(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && handleDemoLogin()}
                  style={{
                    padding: "10px 14px",
                    borderRadius: 6,
                    border: "1px solid #30363d",
                    background: "#0d1117",
                    color: "#cdd9e5",
                    fontSize: 14,
                    width: "100%",
                    boxSizing: "border-box",
                    transition: "border-color .15s",
                  }}
                />
                <button
                  onClick={handleDemoLogin}
                  disabled={loading}
                  style={{
                    padding: "10px",
                    borderRadius: 6,
                    background: loading ? "#21262d" : "#238636",
                    color: loading ? "#484f58" : "#fff",
                    border: "none",
                    cursor: loading ? "not-allowed" : "pointer",
                    fontWeight: 700,
                    fontSize: 14,
                  }}
                >
                  {loading ? "驗證中..." : "進入系統"}
                </button>
                <span style={{ color: "#8b949e", fontSize: 11 }}>
                  Token 由管理者生成，登入後可用到 Token 到期或停用
                </span>
              </div>
            )}
            {(error || notice) && (
              <span role="alert" style={{ color: "#f85149", fontSize: 13 }}>
                {error || notice}
              </span>
            )}
          </>
        )}
      </div>
    </div>
  );
}

// 登出的結果回來時，人可能已經換成訪客進到系統裡，看不到登入頁上的說明
function LogoutNotice({ notice }) {
  const { showToast } = useToast();
  useEffect(() => {
    if (notice) showToast(notice, "error", 8000);
  }, [notice, showToast]);
  return null;
}

function App() {
  const navigate = useNavigate();
  const [authed, setAuthed] = useState(() => hasSession());
  const [role, setRole] = useState(getCurrentRole);
  const [displayName, setDisplayName] = useState(
    () => localStorage.getItem("user_display_name") || ""
  );
  const [logoutNotice, setLogoutNotice] = useState("");

  // 有 token 時，從後端驗證並刷新 role（防止 localStorage 被竄改）
  useEffect(() => {
    if (!authed) return;
    const token = localStorage.getItem("user_token");
    if (!token) return;
    api.get("/api/auth/me").then((res) => {
      // 回答晚回來時，人可能已經登出或換人登入，那是上一個人的身分，不能寫進去
      if (localStorage.getItem("user_token") !== token) return;
      const { role: r, display_name: dn } = res.data;
      localStorage.setItem("user_role", r);
      localStorage.setItem("user_display_name", dn);
      setRole(r);
      setDisplayName(dn);
    }).catch(() => {});
  }, [authed]);

  // 分頁共用登入憑證，所以畫面要跟著目前登入的人換。不換的話，訪客那頁會出現停止測試的
  // 按鈕，按下去用的卻是另一個分頁裡管理者的權限
  useEffect(() => {
    if (!authed) return;
    return onSessionOwnerChange(() => window.location.reload());
  }, [authed]);

  // 先離開再通知後端：等後端回答的話，它卡住時畫面會一直停在原地
  const handleLogout = () => {
    setSignedOut(true);
    const token = localStorage.getItem("user_token");
    clearSession();
    navigate("/", { replace: true });
    setAuthed(false);
    if (!token) return;
    api.post("/api/auth/logout", null, {
      headers: { "X-User-Token": token }, timeout: RESPONSE_TIMEOUT_MS,
    }).catch((err) => {
      // 401 是那份登入本來就失效了；帳號已經重新登入的話，舊的那份也跟著作廢
      if (err.response?.status === 401 || localStorage.getItem("user_token")) return;
      setLogoutNotice("已離開，但後端沒有確認登出，原本的登入最長 8 小時後才失效");
    });
  };

  const handleLogin = () => {
    setSignedOut(false);
    setLogoutNotice("");
    setRole(getCurrentRole());
    setDisplayName(localStorage.getItem("user_display_name") || "");
    setAuthed(true);
  };
  if (!authed) return <LoginPage onLogin={handleLogin} notice={logoutNotice} />;

  return (
    <ToastProvider>
      <LogoutNotice notice={logoutNotice} />
      <div style={{ height: "100vh", backgroundColor: "#0d1117", overflow: "hidden" }}>
        <ControlCenter role={role} displayName={displayName} onLogout={handleLogout} />
      </div>
    </ToastProvider>
  );
}

export default App;
