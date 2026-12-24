import { useState, useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import ControlCenter from "./ControlCenter";
import { ToastProvider } from "./components/Toast";
import { API_BASE } from "./api";
import api from "./api";
import { clearSession } from "./utils/session";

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

async function fetchGuestHint() {
  const res = await fetch(`${API_BASE}/api/auth/guest-hint`);
  return (await res.json()).token;
}

function LoginPage({ onLogin }) {
  const [mode, setMode] = useState("user");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [pwdInput, setPwdInput] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [backendOffline, setBackendOffline] = useState(false);
  const [oneClickAvailable, setOneClickAvailable] = useState(false);
  // 缺欄位時要把焦點送回那一欄，不能只是靜靜地不做事
  const usernameRef = useRef(null);
  const passwordRef = useRef(null);
  const tokenRef = useRef(null);

  useEffect(() => {
    fetchGuestHint()
      .then((token) => setOneClickAvailable(Boolean(token)))
      .catch(() => {});
  }, []);

  const handleUserLogin = async () => {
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
      const res = await fetch(`${API_BASE}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.detail || "登入失敗");
      } else {
        localStorage.setItem("user_token", data.token);
        localStorage.setItem("user_role", data.role);
        localStorage.setItem("user_display_name", data.display_name);
        onLogin();
      }
    } catch {
      setBackendOffline(true);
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
        setError("一鍵體驗目前無法使用，請稍後再試");
        return;
      }
      const res = await fetch(`${API_BASE}/api/auth/demo-login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.detail || "登入失敗");
      } else {
        const keysToRemove = [
          "user_token",
          "user_role",
          "user_display_name",
          "dqa_ai_chats_v2",
        ];
        keysToRemove.forEach(k => localStorage.removeItem(k));

        // 存後端發的通行證，不是輸入的 Token：後端不認沒登入過的 Token
        localStorage.setItem("demo_password", data.token);
        localStorage.setItem("user_role", "guest");

        Promise.resolve().then(onLogin);
      }
    } catch {
      setBackendOffline(true);
    } finally {
      setLoading(false);
    }
  };

  const handleDemoLogin = () => {
    // 送出中按鈕會停用，但在 Token 欄按 Enter 不經過按鈕，要另外擋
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
            {error && (
              <span role="alert" style={{ color: "#f85149", fontSize: 13 }}>
                {error}
              </span>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function App() {
  const navigate = useNavigate();
  const [authed, setAuthed] = useState(() => hasSession());
  const [role, setRole] = useState(getCurrentRole);
  const [displayName, setDisplayName] = useState(
    () => localStorage.getItem("user_display_name") || ""
  );

  // 有 token 時，從後端驗證並刷新 role（防止 localStorage 被竄改）
  useEffect(() => {
    if (!authed) return;
    const token = localStorage.getItem("user_token");
    if (!token) return;
    api.get("/api/auth/me").then((res) => {
      const { role: r, display_name: dn } = res.data;
      localStorage.setItem("user_role", r);
      localStorage.setItem("user_display_name", dn);
      setRole(r);
      setDisplayName(dn);
    }).catch(() => {});
  }, [authed]);

  const handleLogout = async () => {
    const token = localStorage.getItem("user_token");
    if (token) {
      try { await api.post("/api/auth/logout"); } catch { /* ignore */ }
    }
    clearSession();
    navigate("/", { replace: true });
    setAuthed(false);
  };

  const handleLogin = () => {
    setRole(getCurrentRole());
    setDisplayName(localStorage.getItem("user_display_name") || "");
    setAuthed(true);
  };
  if (!authed) return <LoginPage onLogin={handleLogin} />;

  return (
    <ToastProvider>
      <div style={{ height: "100vh", backgroundColor: "#0d1117", overflow: "hidden" }}>
        <ControlCenter role={role} displayName={displayName} onLogout={handleLogout} />
      </div>
    </ToastProvider>
  );
}

export default App;
