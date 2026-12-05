import { useState } from "react";
import { C } from "../styles/theme";
import { btnSecondary } from "../styles/common";

const NARROW_SCREEN = "(max-width: 767px)";

/**
 * 版面是照電腦寬度做的，手機打開會擠成一個字一行，看起來像壞掉。先講清楚再讓人決定要不要看。
 * 只在開站時判斷一次：看到一半把視窗拉窄就整個換掉畫面的話，填到一半的東西會不見。
 */
export default function MobileNotice({ children }) {
  const [blocked, setBlocked] = useState(() => window.matchMedia(NARROW_SCREEN).matches);
  if (!blocked) return children;
  return (
    <main
      style={{
        flex: 1,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 16,
        padding: 24,
        textAlign: "center",
        background: C.bg,
        color: C.textPrimary,
      }}
    >
      <h1 style={{ fontSize: 20, margin: 0 }}>建議用電腦開啟</h1>
      <p style={{ fontSize: 14, color: C.textMuted, margin: 0, maxWidth: 320 }}>
        DQA Lab 是實驗室的操作畫面，在手機寬度下版面會擠在一起。請用電腦瀏覽器開啟同一個網址。
      </p>
      <button type="button" style={btnSecondary} onClick={() => setBlocked(false)}>
        仍要繼續
      </button>
    </main>
  );
}
