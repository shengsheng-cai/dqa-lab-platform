import React, { useMemo } from "react";

// 步驟名稱後面的補充說明（自動、選填）：純文字，不做成徽章
const noteStyle = { marginLeft: 6, fontSize: 11, fontWeight: 400, color: "#8b949e" };

const StepList = ({ steps, completedSteps, onToggle, editable = false, manualMode = false, isAdmin = false, savedExecutionId = null, uploadPhoto, photoUploading }) => {
  const totalSteps = steps.length;
  const doneCnt = Object.values(completedSteps).filter(Boolean).length;
  const allStepsDone = totalSteps > 0 && doneCnt === totalSteps;
  // 全部自動時標題講一次就夠，每一步都掛同一個標記只是在重複同一句話；全部人工時不提自動。
  // 有自動也有人工時，才需要逐步標出哪些是自動的
  const autoCount = steps.filter((s) => s.auto_trigger).length;
  const allAuto = totalSteps > 0 && autoCount === totalSteps;
  const heading = allAuto ? "測試進度（各步驟由系統自動確認）："
    : autoCount === 0 ? "測試進度："
    : "測試進度（標「⚡ 自動」的步驟由系統自動確認）：";

  const unlockedMap = useMemo(() => {
    // 選填步驟不阻擋後續流程；只有前面尚未完成的必填步驟會鎖住目前步驟。
    const map = {};
    for (let idx = 0; idx < steps.length; idx++) {
      let unlocked = true;
      for (let i = 0; i < idx; i++) {
        if (!steps[i].optional && !completedSteps[steps[i].step_id]) {
          unlocked = false;
          break;
        }
      }
      map[idx] = unlocked;
    }
    return map;
  }, [steps, completedSteps]);

  return (
    <div>
      <p style={{ color: "#8b949e", fontSize: 12, marginBottom: 14 }}>
        {heading}
      </p>

      {steps.map((step, idx) => {
        const unlocked = unlockedMap[idx];
        const checked = !!completedSteps[step.step_id];
        const isAuto = !!step.auto_trigger;
        // editable：管理者而且測試進行中。手動模式是整台設備的狀態，訪客也看得到，不代表他能勾
        const byHand = editable && (!isAuto || manualMode);
        const canToggle = byHand && unlocked;
        return (
          <label
            key={step.step_id}
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 10,
              marginBottom: 12,
              cursor: !byHand ? "default" : unlocked ? "pointer" : "not-allowed",
              color: checked ? "#57ab5a" : "#cdd9e5",
            }}
          >
            <input
              type="checkbox"
              checked={checked}
              disabled={!canToggle}
              onChange={() => onToggle(step.step_id)}
              style={{
                marginTop: 3,
                accentColor: "#57ab5a",
                flexShrink: 0,
                opacity: unlocked || checked ? 1 : 0.3,
              }}
            />
            <div style={{ opacity: unlocked || checked ? 1 : 0.55 }}>
              <div style={{ fontWeight: 700, fontSize: 12 }}>
                Step {step.step_id}. {step.name}
                {isAuto && !allAuto && (
                  <span style={noteStyle}>⚡ 自動</span>
                )}
                {step.optional && (
                  <span style={noteStyle}>
                    （選填）
                  </span>
                )}
                {!unlocked && !isAuto && (
                  <span
                    style={{
                      marginLeft: 6,
                      fontSize: 10,
                      padding: "1px 6px",
                      background: "#21262d",
                      color: "#8b949e",
                      borderRadius: 4,
                    }}
                  >
                    🔒 待前步驟完成
                  </span>
                )}
              </div>
              <div style={{ fontSize: 11, color: "#8b949e", marginTop: 2 }}>
                {step.description}
              </div>
              {step.requires_photo && !!completedSteps[step.step_id] && savedExecutionId && isAdmin && (
                <div style={{ marginTop: 6 }}>
                  <label style={{
                    display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer",
                    padding: "4px 10px", borderRadius: 4, fontSize: 11,
                    border: "1px dashed #2d5a3a", color: "#57ab5a", background: "#0f2318",
                  }}>
                    {photoUploading === "after" ? "⏳ 上傳中..." : "📷 上傳測試結束照片"}
                    <input type="file" accept="image/*" style={{ display: "none" }}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) uploadPhoto(savedExecutionId, "after", f);
                        e.target.value = "";
                      }}
                    />
                  </label>
                </div>
              )}
            </div>
          </label>
        );
      })}

      <div style={{ marginTop: 8, marginBottom: 4 }}>
        <div
          style={{
            height: 4,
            background: "#21262d",
            borderRadius: 2,
            overflow: "hidden",
          }}
        >
          <div
            style={{
              height: "100%",
              borderRadius: 2,
              background: allStepsDone ? "#57ab5a" : "#58a6ff",
              width: `${totalSteps > 0 ? (doneCnt / totalSteps) * 100 : 0}%`,
              transition: "width 0.3s ease",
            }}
          />
        </div>
        <div
          style={{
            color: allStepsDone ? "#57ab5a" : "#8b949e",
            fontSize: 12,
            marginTop: 6,
          }}
        >
          {doneCnt} / {totalSteps} 步驟完成{allStepsDone && " ✅"}
        </div>
      </div>
    </div>
  );
};

export default StepList;
