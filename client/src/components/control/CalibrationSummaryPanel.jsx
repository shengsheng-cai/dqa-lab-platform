import { calibrationStatusLabel } from "../../utils/calibration";

export default function CalibrationSummaryPanel({ calibrationStatusMap }) {
  const counts = { ok: 0, due_soon: 0, overdue: 0, failed: 0, unknown: 0 };
  Object.values(calibrationStatusMap || {}).forEach(v => {
    if (counts[v.status] !== undefined) counts[v.status]++;
    else counts.unknown++;
  });
  // 文字走共用對照表，這裡只管數字與顏色：以前這份跟設備卡各翻一次，
  // 同一台沒有校驗紀錄的設備在卡片上寫「未校驗」、在這裡寫「未知」。
  const items = [
    { label: calibrationStatusLabel("ok"), value: counts.ok, color: "#3fb950" },
    { label: calibrationStatusLabel("due_soon"), value: counts.due_soon, color: counts.due_soon > 0 ? "#e3b341" : "#8b949e" },
    { label: calibrationStatusLabel("overdue"), value: counts.overdue, color: counts.overdue > 0 ? "#f85149" : "#8b949e" },
    { label: calibrationStatusLabel("failed"), value: counts.failed, color: counts.failed > 0 ? "#f85149" : "#8b949e" },
    { label: calibrationStatusLabel("unknown"), value: counts.unknown, color: "#8b949e" },
  ];
  return (
    <div style={{ padding: "0 8px", display: "flex", flexDirection: "column", gap: 4 }}>
      {items.map(({ label, value, color }) => (
        <div key={label} style={{ padding: "5px 8px", borderRadius: 5, background: "#161b22", border: "1px solid #30363d", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span style={{ fontSize: 10, color: "#8b949e" }}>{label}</span>
          <span style={{ fontSize: 18, fontWeight: 700, color }}>{value}</span>
        </div>
      ))}
    </div>
  );
}
