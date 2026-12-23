import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
import api from "./api";
import { useToast } from "./components/useToast";
import MonitorSide from "./components/sop/MonitorSide";
import ControlPanel from "./components/sop/ControlPanel";
import ConditionCard from "./components/sop/ConditionCard";
import SelectGroup from "./components/sop/SelectGroup";
import StepList from "./components/sop/StepList";
import ExecutionPanel from "./components/sop/ExecutionPanel";
import SafetyChecklist from "./components/sop/SafetyChecklist";
import "./SOPPage.css";
import { DEVICE_IDS, ACTIVE_STATUSES, IDLE_STATUS, FINISHING_STATUS, EMERGENCY_STATUS, deviceScheduleNote } from "./constants";
import ConfirmModal from "./components/ConfirmModal";
import { buildExecutionPayload } from "./utils/executionPayload";
import { conditionProgress, isWaitingForConfirm } from "./utils/scheduleProgress";
import { ListState } from "./components/ListState";
import { describeLoadError } from "./utils/loadError";

const initDeviceState = () => ({
  activeSop: null,
  completedSteps: {},
  manualMode: false,
  curveFinished: false,
  savedExecutionId: null,
  autoSave: false,
  safetyChecked: [false, false, false, false],
  chartHistory: [],
  chartStartedAt: null,
  selectedStd: null,
  selectedVer: null,
  selectedTest: null,
  conditionConfirmed: false,
});

// 後端送的是已完成的步驟編號，畫面用「編號 → 有沒有完成」來查
const toStepMap = (ids) => Object.fromEntries((ids || []).map((id) => [id, true]));

const sameSteps = (a, b) => Object.keys(a).join() === Object.keys(b).join();

function restoreSelectionFromSopId(sopId, standardTree) {
  if (!sopId || !standardTree) return null;
  for (const [stdKey, stdData] of Object.entries(standardTree)) {
    for (const [verKey, verData] of Object.entries(stdData.versions || {})) {
      for (const [testKey, testData] of Object.entries(verData.tests || {})) {
        if (testData.sop_id === sopId)
          return {
            selectedStd: stdKey,
            selectedVer: verKey,
            selectedTest: testKey,
          };
      }
    }
  }
  return null;
}


// 等待確認的排程（pendingSchedule）與確認動作都由 ControlCenter 給：那邊本來就每 3 秒
// 輪詢一次進行中排程，設備卡與頂部橫幅都吃同一份。這裡以前自己再抓一次、自己送一次確認，
// 於是在橫幅按過確認之後，這張卡片還留在畫面上，再按一次就回 400。
const SOPPage = ({ active = true, externalDevice, onOpenExecutions, onScheduleChanged, liveDevices = [], pendingSchedule = null, onConfirmCondition }) => {
  const { showToast } = useToast();
  const [selectedDevice, setSelectedDevice] = useState(externalDevice || DEVICE_IDS[0]);
  const [confirmingSched, setConfirmingSched] = useState(false);

  // 同步外部設備選擇（ControlCenter LeftPanel 點選時）
  useEffect(() => {
    if (externalDevice && externalDevice !== selectedDevice) {
      setSelectedDevice(externalDevice);
    }
  }, [externalDevice]); // eslint-disable-line
  const [allDevices, setAllDevices] = useState({});
  const [deviceStates, setDeviceStates] = useState(() =>
    Object.fromEntries(DEVICE_IDS.map((id) => [id, initDeviceState()])),
  );
  const [emergencyFlash, setEmergencyFlash] = useState(false);
  const [standardTree, setStandardTree] = useState({});
  const [treeLoaded, setTreeLoaded] = useState(false);
  const [treeError, setTreeError] = useState("");
  const [startError, setStartError] = useState("");
  const [starting, setStarting] = useState(false);
  const [pauseOptimistic, setPauseOptimistic] = useState(null);
  const [operator, setOperator] = useState(
    () => localStorage.getItem("dqa_operator") || "",
  );
  const [confirmModal, setConfirmModal] = useState(null);
  const [photoUploading, setPhotoUploading] = useState(null);
  const role = localStorage.getItem("user_role") || "guest";
  const isAdmin = role === "admin";
  const liveDeviceMap = useMemo(() => {
    const map = {};
    liveDevices.forEach((d) => {
      if (d?.device_id) map[d.device_id] = d;
    });
    return map;
  }, [liveDevices]);

  const historyFetchingRef = useRef(null);
  const lastHistoryMinuteRef = useRef(-1);
  const prevSimPhaseRef = useRef("");
  const savingExecutionRef = useRef(new Set());
  // 每台設備最後一次看到的測試開始時間。設備回 IDLE 時 started_at 會被清掉，
  // 但補存報告仍需要它去撈那段期間的感測資料，所以在測試進行中先留一份。
  // 不共用 chartStartedAt：那是圖表自己的狀態，緊急停止時 started_at 被清掉、
  // 狀態又不是 FINISHING，它會先被歸零；這份 ref 在那條路徑上仍然留著。
  const lastStartedAtRef = useRef({});

  const data = allDevices[selectedDevice] || {
    status: "OFFLINE",
    temperature: 0,
    humidity: 0,
    running_sop_name: "未連線",
    description: "等待連線...",
    timestamp: "--:--:--",
  };
  const ds = deviceStates[selectedDevice];
  const isActive = ACTIVE_STATUSES.includes(data.status);
  const isFinishing = data.status === FINISHING_STATUS;
  const isEmergency = data.status === EMERGENCY_STATUS;
  const isBlocked = data.maintenance_blocked && data.status === IDLE_STATUS;
  // 有排程掛著時後端會拒絕手動啟動（sop.py 回 409，叫人去排程頁面），所以下面連測試選擇
  // 整段一起收起來——留著等於邀請使用者走一條一定被擋回來的路。
  const scheduleNote = deviceScheduleNote(data);
  const effectiveStatus = pauseOptimistic ?? data.status;
  const effectiveIsActive = ACTIVE_STATUSES.includes(effectiveStatus);
  const doneCnt = Object.values(ds.completedSteps).filter(Boolean).length;
  const allStepsDone =
    ds.activeSop &&
    (ds.activeSop?.steps?.length ?? 0) > 0 &&
    doneCnt === (ds.activeSop?.steps?.length ?? 0);
  const { selectedStd, selectedVer, selectedTest, manualMode } = ds;
  const stdData = selectedStd ? standardTree[selectedStd] : null;
  const verData = selectedVer ? stdData?.versions?.[selectedVer] : null;
  const testData = selectedTest ? verData?.tests?.[selectedTest] : null;

  const updateDS = (id, patch) =>
    setDeviceStates((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));

  useEffect(() => {
    if (!isEmergency) {
      setEmergencyFlash(false);
      return;
    }
    const t = setInterval(() => setEmergencyFlash((f) => !f), 600);
    return () => clearInterval(t);
  }, [isEmergency]);

  // WebSocket 確認後才清掉 optimistic 狀態，避免 API 回應早於設備廣播時畫面跳回舊值。
  useEffect(() => {
    if (pauseOptimistic && data.status === effectiveStatus) {
      setPauseOptimistic(null);
    }
  }, [data.status, pauseOptimistic, effectiveStatus]);

  const fetchStandardTree = useCallback(() => {
    api
      .get("/api/sop/standards/tree")
      .then((r) => {
        setStandardTree(r.data);
        setTreeError("");
      })
      .catch((e) => setTreeError(describeLoadError(e)))
      // 失敗也要放行：還原上次選擇的 effect 等 treeLoaded 才起跑，卡在 false 那段就永遠不執行
      .finally(() => setTreeLoaded(true));
  }, []);

  useEffect(() => {
    fetchStandardTree();
  }, [fetchStandardTree]);

  const fetchHistory = useCallback((deviceId, startedAt) => {
    if (!startedAt) return;
    historyFetchingRef.current = deviceId;
    api
      .get(`/api/devices/${deviceId}/history`)
      .then((res) => {
        if (historyFetchingRef.current === deviceId)
          setDeviceStates((prev) => ({
            ...prev,
            [deviceId]: {
              ...prev[deviceId],
              chartHistory: res.data,
              chartStartedAt: startedAt,
            },
          }));
      })
      .catch(() => {});
  }, []);

  const syncDeviceSnapshot = useCallback((map) => {
    setAllDevices(map);
    setDeviceStates((prev) => {
      let changed = false;
      const next = { ...prev };
      DEVICE_IDS.forEach((id) => {
        const cur = map[id];
        if (!cur) return;
        const p = prev[id];
        let restoredSop = p.activeSop;
        if (!restoredSop && cur.active_sop_json) {
          try {
            restoredSop = JSON.parse(cur.active_sop_json);
          } catch {
            /* ignore */
          }
        }
        // EMERGENCY 清除；測試自然完成（IDLE + 執行紀錄已存）也清除，跳回選擇畫面
        if (!cur.active_sop_json && p.activeSop && cur.status === "EMERGENCY")
          restoredSop = null;
        const completedCleanup =
          cur.status === "IDLE" && !cur.active_sop_json && p.activeSop && p.savedExecutionId;
        if (completedCleanup) restoredSop = null;
        const selPatch =
          restoredSop && !p.selectedStd && cur.active_sop_json
            ? { _pendingRestoreSopId: restoredSop.sop_id }
            : {};
        // 步驟與手動模式以後端為準，這裡只是照著顯示。只在測試進行中同步：回待機時後端會清空，
        // 但補存執行紀錄還要用測試結束前的那一份。也只同步正在看的這台：補存是看「手上有沒有
        // 步驟」決定要不要存，沒看過的設備也帶著步驟的話，切過去就會多存一筆
        const runPatch = {};
        if (id === selectedDevice && ACTIVE_STATUSES.includes(cur.status)) {
          const steps = toStepMap(cur.completed_step_ids);
          if (!sameSteps(p.completedSteps, steps)) runPatch.completedSteps = steps;
          if (p.manualMode !== !!cur.manual_mode) runPatch.manualMode = !!cur.manual_mode;
          const curveFinished = ["ramp_to_ambient", "stabilize"].includes(cur.sim_phase);
          if (p.curveFinished !== curveFinished) runPatch.curveFinished = curveFinished;
        }
        if (
          restoredSop === p.activeSop && !completedCleanup &&
          Object.keys(selPatch).length === 0 && Object.keys(runPatch).length === 0
        )
          return;
        changed = true;
        next[id] = {
          ...p,
          activeSop: restoredSop,
          ...(completedCleanup ? { savedExecutionId: null, chartHistory: [], chartStartedAt: null } : {}),
          ...selPatch,
          ...runPatch,
        };
      });
      return changed ? next : prev;
    });

    const now = new Date();
    const min = now.getHours() * 60 + now.getMinutes();
    if (now.getSeconds() < 5 && min !== lastHistoryMinuteRef.current) {
      lastHistoryMinuteRef.current = min;
      if (map[selectedDevice]?.started_at) {
        fetchHistory(selectedDevice, map[selectedDevice].started_at);
      }
    }
  }, [selectedDevice, fetchHistory]);

  // SOPPage 不再自行 poll；ControlCenter 持有 WebSocket 生命週期
  useEffect(() => {
    if (!active || liveDevices.length === 0) return;
    syncDeviceSnapshot(liveDeviceMap);
  }, [active, liveDevices, liveDeviceMap, syncDeviceSnapshot]);

  // 設備回到 IDLE 時補齊 savedExecutionId
  useEffect(() => {
    if (data.status !== IDLE_STATUS) return;
    // 快速跳轉 poll 漏掉 ramp_to_ambient 時，IDLE 後補存報告
    // autoSave=true 而且步驟全部完成，代表 ExecutionPanel 正在處理；savingExecutionRef 防止並發重複存
    const panelIsSaving = ds.autoSave && allStepsDone;
    if (
      ds.activeSop && !ds.savedExecutionId && !panelIsSaving && doneCnt > 0 &&
      !savingExecutionRef.current.has(selectedDevice)
    ) {
      savingExecutionRef.current.add(selectedDevice);
      const steps = ds.activeSop.steps || [];
      // 最後看到的是溫度曲線已經走完，手上的步驟就是最終結果，照實際的存。
      // 沒看到那一段（例如切去別的頁），自動步驟可能是舊的，設備既然回到待機就當成做完了；
      // 人工步驟不管哪種情況都不代勾
      const finalSteps = Object.fromEntries(
        steps
          .filter((s) => ds.completedSteps[s.step_id] || (!ds.curveFinished && s.auto_trigger))
          .map((s) => [s.step_id, true]),
      );
      api.post("/api/sop-executions/", buildExecutionPayload({
        sop: ds.activeSop,
        deviceId: selectedDevice,
        operator,
        startedAt: lastStartedAtRef.current[selectedDevice],
        manualMode,
        completedSteps: finalSteps,
      })).then((res) => {
        setDeviceStates((p) => ({
          ...p,
          [selectedDevice]: { ...p[selectedDevice], savedExecutionId: res.data.id, autoSave: false, completedSteps: finalSteps },
        }));
      }).catch(() => {}).finally(() => {
        savingExecutionRef.current.delete(selectedDevice);
      });
    }
  }, [data.status, selectedDevice]); // eslint-disable-line

  useEffect(() => {
    if (!treeLoaded) return;
    setDeviceStates((prev) => {
      const next = { ...prev };
      DEVICE_IDS.forEach((id) => {
        const pending = prev[id]._pendingRestoreSopId;
        if (pending && !prev[id].selectedStd) {
          const restored = restoreSelectionFromSopId(pending, standardTree);
          if (restored)
            next[id] = {
              ...prev[id],
              ...restored,
              _pendingRestoreSopId: undefined,
            };
        }
      });
      return next;
    });
  }, [treeLoaded, standardTree]);

  useEffect(() => {
    if (!active) return;
    lastHistoryMinuteRef.current = -1;
    const d = allDevices[selectedDevice];
    if (d?.started_at) fetchHistory(selectedDevice, d.started_at);
    else updateDS(selectedDevice, { chartHistory: [], chartStartedAt: null });
  }, [selectedDevice]); // eslint-disable-line

  const startedAt = allDevices[selectedDevice]?.started_at;
  const currentStatus = allDevices[selectedDevice]?.status;
  useEffect(() => {
    if (!startedAt) {
      if (currentStatus !== FINISHING_STATUS)
        updateDS(selectedDevice, { chartHistory: [], chartStartedAt: null });
      return;
    }
    lastStartedAtRef.current[selectedDevice] = startedAt;
    fetchHistory(selectedDevice, startedAt);
  }, [startedAt, currentStatus]); // eslint-disable-line

  const simPhase = allDevices[selectedDevice]?.sim_phase || "";

  // 切換設備時重置，避免把「換了一台」當成「相位變了」
  useEffect(() => {
    prevSimPhaseRef.current = simPhase;
  }, [selectedDevice]); // eslint-disable-line

  // 開始回常溫 = 溫度曲線走完（或被提前結束），標記自動存報告
  useEffect(() => {
    const prevPhase = prevSimPhaseRef.current;
    prevSimPhaseRef.current = simPhase;
    if (!prevPhase || prevPhase === simPhase || simPhase !== "ramp_to_ambient") return;
    if (!ds.activeSop || !isActive) return;
    updateDS(selectedDevice, { autoSave: true });
  }, [simPhase]); // eslint-disable-line

  const startSop = async (confirmedOperator) => {
    if (!testData || starting) return;
    const sopSteps = testData.steps || [];
    if (!sopSteps.length) {
      setStartError("⚠️ SOP 步驟資料不完整，請確認後端設定後重試。");
      return;
    }
    setStartError("");
    setStarting(true);
    try {
      await api.post("/api/sop/start", {
        sop_id: testData.sop_id,
        device_id: selectedDevice,
        operator: confirmedOperator || "",
      });
      updateDS(selectedDevice, {
        activeSop: { ...testData, steps: sopSteps },
        completedSteps: {},
        savedExecutionId: null,
      });
      await onScheduleChanged();
      showToast("測試已啟動", "success");
    } catch (err) {
      const msg = err?.response?.data?.detail || err?.message || "未知錯誤";
      setStartError(`❌ 啟動失敗：${msg}`);
      showToast(`啟動失敗：${msg}`, "error");
    } finally {
      setStarting(false);
    }
  };

  const runAction = async (type) => {
    if (type === "pause")
      setPauseOptimistic(effectiveStatus === "RUNNING" ? "PAUSED" : "RUNNING");
    try {
      await api.post(`/api/stop/${selectedDevice}/${type}`);
      if (type === "normal" || type === "emergency") {
        const patch = { completedSteps: {}, autoSave: false, safetyChecked: [false, false, false, false] };
        if (type === "emergency") { patch.savedExecutionId = null; patch.activeSop = null; }
        if (type === "normal") patch.activeSop = null; // 手動停止清掉步驟區；自然完成/跳轉由 IDLE effect 處理
        updateDS(selectedDevice, patch);
        setStartError("");
        const msg = type === "emergency" ? "緊急停止已執行" : "測試已停止";
        showToast(msg, "success");
      } else if (type === "pause") {
        const msg = effectiveStatus === "RUNNING" ? "測試已暫停" : "測試已繼續";
        showToast(msg, "success");
      }
    } catch (e) {
      console.error("[SOPPage] action:", e);
      const msg = e.response?.data?.detail || "操作失敗";
      showToast(msg, "error");
    } finally {
      setPauseOptimistic(null);
    }
  };

  // 正常停止會跳過剩餘步驟、立刻開始降溫，先讓人核對停的是哪一台、哪一支測試。
  // 緊急停止後那顆按鈕變成「確認安全，開始降溫」，走的也是 normal，但那是事故處理，
  // 維持單擊生效——所以這裡看的是設備狀態，不是動作名稱。
  const handleAction = (type) => {
    if (type !== "normal" || isEmergency) return runAction(type);
    setConfirmModal({
      title: "停止測試",
      type: "warning",
      message:
        `要停止 ${selectedDevice} 上的「${ds.activeSop?.name || "目前測試"}」嗎？\n\n` +
        "剩餘步驟會被跳過，設備立刻開始降溫回到待機。",
      onConfirm: () => runAction(type),
    });
  };

  const uploadPhoto = async (exId, photoType, file) => {
    setPhotoUploading(photoType);
    try {
      const form = new FormData();
      form.append("photo_type", photoType);
      form.append("file", file);
      await api.post(`/api/sop-executions/${exId}/photos`, form);
      showToast("照片已上傳", "success");
    } catch (e) {
      showToast(e.response?.data?.detail || "上傳失敗", "error");
    } finally {
      setPhotoUploading(null);
    }
  };

  // 勾選存在後端，存成功才改畫面：每個人看到的都是同一份，存失敗也不會留下假的勾
  const saveStep = async (stepId, completed) => {
    try {
      const res = await api.post(`/api/devices/${selectedDevice}/progress`, { step_id: stepId, completed });
      updateDS(selectedDevice, { completedSteps: toStepMap(res.data.completed_step_ids) });
    } catch (e) {
      showToast(e.response?.data?.detail || "進度更新失敗", "error");
    }
  };

  const handleToggleStep = (stepId) => {
    if (!ds.completedSteps[stepId]) return saveStep(stepId, true);
    setConfirmModal({
      title: "取消步驟",
      message: `取消「Step ${stepId}」將清除後續所有步驟，確定？`,
      onConfirm: () => saveStep(stepId, false),
    });
  };

  const toggleManualMode = async () => {
    try {
      const res = await api.post(`/api/devices/${selectedDevice}/manual-mode`, { enabled: !manualMode });
      updateDS(selectedDevice, { manualMode: res.data.manual_mode });
      showToast(`${selectedDevice} 已切換為${res.data.manual_mode ? "手動" : "自動"}模式`, "success");
    } catch (e) {
      showToast(e.response?.data?.detail || "切換手動模式失敗", "error");
    }
  };

  return (
    <div className="sop-page-layout">
      {confirmModal && (
        <ConfirmModal
          {...confirmModal}
          onConfirm={() => {
            setConfirmModal(null);
            confirmModal.onConfirm();
          }}
          onCancel={() => setConfirmModal(null)}
        />
      )}

      <MonitorSide
        data={data}
        ds={ds}
        doneCnt={doneCnt}
      />

      <main className="control-side embedded">
        <div className="scroll-wrapper">
          {role === "guest" ? (
            <section className="operation-box warn" style={{ textAlign: "center" }}>
              <div style={{ color: "#f0a500", fontSize: 13, fontWeight: 700, marginBottom: 10 }}>
                🔒 訪客模式
              </div>
              <div style={{ color: "#8b949e", fontSize: 12, lineHeight: 1.6 }}>
                訪客可查看設備狀態、測試歷史、排程及治具，並可使用 AI 諮詢。<br />
                無法進行啟動、暫停或停止等操作。
              </div>
            </section>
          ) : (
            <ControlPanel
              selectedDevice={selectedDevice}
              data={data}
              emergencyFlash={emergencyFlash}
              effectiveStatus={effectiveStatus}
              effectiveIsActive={effectiveIsActive}
              onAction={handleAction}
              isBlocked={isBlocked}
              scheduleNote={scheduleNote}
            />
          )}

          {ds.activeSop && (
            <section className="operation-box">
              <div className="box-header" style={{ justifyContent: "space-between" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span>📋</span>
                  <h2 style={{ fontSize: 13 }}>{ds.activeSop.name}</h2>
                </div>
                {isAdmin && isActive && (
                  <div style={{ display: "flex", gap: 6 }}>
                    <button
                      onClick={toggleManualMode}
                      title="手動接管模式：解鎖 Auto 步驟，允許手動勾選"
                      style={{
                        padding: "3px 8px", fontSize: 10, borderRadius: 4, cursor: "pointer",
                        background: manualMode ? "#0f2318" : "#21262d",
                        color: manualMode ? "#57ab5a" : "#8b949e",
                        border: `1px solid ${manualMode ? "#2d5a3a" : "#30363d"}`,
                      }}
                    >
                      {manualMode ? "🔓 手動中" : "🔒 自動"}
                    </button>
                    <button
                      onClick={() => {
                        setConfirmModal({
                          title: "提前結束測試",
                          message: "確定提前結束測試？設備將跳過剩餘步驟，立即開始降溫回待機狀態。",
                          onConfirm: async () => {
                            try {
                              await api.post(`/api/devices/${selectedDevice}/set-phase`, { phase: "ramp_to_ambient" });
                              showToast("已提前結束，設備開始降溫", "success");
                            } catch (e) {
                              const msg = e?.response?.data?.detail || "操作失敗";
                              showToast(msg, "error");
                            }
                          },
                        });
                      }}
                      title="提前結束測試，設備立即開始降溫回待機"
                      style={{
                        padding: "3px 8px", fontSize: 10, borderRadius: 4, cursor: "pointer",
                        background: "#21262d", color: "#58a6ff",
                        border: "1px solid #1f6feb",
                      }}
                    >
                      ⏭ 提前結束測試
                    </button>
                  </div>
                )}
              </div>
              <StepList
                steps={ds.activeSop.steps || []}
                completedSteps={ds.completedSteps}
                onToggle={handleToggleStep}
                editable={isAdmin && isActive}
                manualMode={manualMode}
                isAdmin={isAdmin}
                savedExecutionId={ds.savedExecutionId}
                uploadPhoto={uploadPhoto}
                photoUploading={photoUploading}
              />
              {((allStepsDone && (isActive || isFinishing)) || (ds.savedExecutionId && !ds.activeSop && !isActive)) && (
                <ExecutionPanel
                  activeSop={ds.activeSop}
                  selectedDevice={selectedDevice}
                  completedSteps={ds.completedSteps}
                  operator={operator}
                  startedAt={data.started_at}
                  savedExecutionId={ds.savedExecutionId}
                  autoSave={ds.autoSave}
                  manualMode={manualMode}
                  onSaved={(id) => {
                    updateDS(selectedDevice, { savedExecutionId: id, autoSave: false });
                  }}
                  onError={setStartError}
                />
              )}
            </section>
          )}

          {/* 整張卡片是操作入口，訪客按不動（後端 confirm-condition 要管理者），所以不顯示。
              留著只是告訴訪客「這裡有事要處理，但不干你的事」，還會讓人按下去才吃 403。

              訪客目前連 pendingSchedule 都拿不到——ControlCenter 的輪詢對訪客直接 return。
              但那行的用意是別為唯讀身分多打一支 API，是省請求不是管權限；這裡自己判一次，
              免得哪天那邊為了讓訪客看到狀態而開始輪詢，這張操作卡就跟著漏出去。 */}
          {isAdmin && isWaitingForConfirm(data, pendingSchedule) && (() => {
            const { isLast, actionLabel, nextConditionName } = conditionProgress(pendingSchedule);
            return (
              <section className="operation-box warn">
                <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12 }}>
                  <div>
                    {/* 不寫「條件 N 已完成」：被人按停時一條都沒完成，那句是假的。
                        設備已經回到待機，這裡只說在等人決定接下來做什麼。 */}
                    <div style={{ color: "#f0a500", fontWeight: 700, fontSize: 13, marginBottom: 6 }}>
                      ⚠️ 等待確認
                    </div>
                    <div style={{ color: "#8b949e", fontSize: 12, marginBottom: 4 }}>
                      {pendingSchedule.project_number} / {pendingSchedule.sample_name}
                    </div>
                    <div style={{ color: "#cdd9e5", fontSize: 12 }}>
                      {isLast ? "所有條件都跑完了，確認後結案" : `下一條件：${nextConditionName}`}
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
                    {onOpenExecutions && (
                      <button
                        onClick={onOpenExecutions}
                        style={{
                          padding: "6px 12px", fontSize: 12, borderRadius: 6, cursor: "pointer",
                          background: "#21262d", color: "#cdd9e5", border: "1px solid #30363d",
                        }}
                      >
                        📋 查看報告
                      </button>
                    )}
                    <button
                      onClick={async () => {
                        setConfirmingSched(true);
                        // 成功訊息、失敗訊息與確認後的重抓都在 ControlCenter 那支裡，
                        // 這裡只負責在送出期間擋住重複點擊
                        try { await onConfirmCondition(pendingSchedule.id); } finally { setConfirmingSched(false); }
                      }}
                      disabled={confirmingSched}
                      style={{
                        padding: "6px 12px", fontSize: 12, borderRadius: 6, cursor: "pointer",
                        background: isLast ? "#238636" : "#1f6feb",
                        color: "#fff", border: "none", fontWeight: 600,
                      }}
                    >
                      {confirmingSched ? "處理中..." : actionLabel}
                    </button>
                  </div>
                </div>
              </section>
            );
          })()}

          {/* 緊急停止中不給選下一次的測試：這時畫面要講的是現場安全與怎麼降溫，
              夾一整段「選法規 → 確認條件 → 安全確認 → 確認啟動」只會讓人以為還能開新測試。
              上方控制面板已經寫了發生什麼事、下一步按哪一顆。 */}
          {!isActive && !isFinishing && !isBlocked && !scheduleNote && !isEmergency && (
            <>
              <section className="operation-box">
                <div className="box-header">
                  <span>🔬</span>
                  <h2>選擇測試標準</h2>
                </div>
                {!treeLoaded || treeError || Object.keys(standardTree).length === 0 ? (
                  <ListState
                    loading={!treeLoaded}
                    error={treeError}
                    empty="尚無可用的測試標準"
                    onRetry={fetchStandardTree}
                  />
                ) : (
                  <SelectGroup
                    step={1}
                    title="選擇法規"
                    accent="#58a6ff"
                    items={Object.entries(standardTree).map(([k, v]) => [
                      k,
                      v.label,
                    ])}
                    selected={selectedStd}
                    onSelect={(k) =>
                      updateDS(selectedDevice, {
                        selectedStd: k,
                        selectedVer: null,
                        selectedTest: null,
                        conditionConfirmed: false,
                      })
                    }
                  />
                )}
                {stdData && (
                  <>
                    <div
                      style={{
                        borderTop: "1px solid #21262d",
                        margin: "4px 0 14px",
                      }}
                    />
                    <div
                      style={{
                        fontSize: 11,
                        color: "#8b949e",
                        marginBottom: 10,
                        lineHeight: 1.5,
                      }}
                    >
                      {stdData.description}
                    </div>
                    <SelectGroup
                      step={2}
                      title="選擇版本 / Class"
                      accent="#f0a500"
                      items={Object.entries(stdData.versions).map(([k, v]) => [
                        k,
                        v.label,
                      ])}
                      selected={selectedVer}
                      onSelect={(k) =>
                        updateDS(selectedDevice, {
                          selectedVer: k,
                          selectedTest: null,
                          conditionConfirmed: false,
                        })
                      }
                    />
                  </>
                )}
                {verData && (
                  <>
                    <div
                      style={{
                        borderTop: "1px solid #21262d",
                        margin: "4px 0 14px",
                      }}
                    />
                    <div
                      style={{
                        fontSize: 11,
                        color: "#8b949e",
                        marginBottom: 10,
                        lineHeight: 1.5,
                      }}
                    >
                      {verData.description}
                    </div>
                    <SelectGroup
                      step={3}
                      title="選擇測試條件"
                      accent="#57ab5a"
                      items={Object.entries(verData.tests).map(([k, v]) => [
                        k,
                        v.name,
                      ])}
                      selected={selectedTest}
                      onSelect={(k) =>
                        updateDS(selectedDevice, { selectedTest: k, conditionConfirmed: false })
                      }
                    />
                  </>
                )}
                {testData && (
                  <>
                    <ConditionCard test={testData} />
                    {!ds.conditionConfirmed && (
                      <button
                        onClick={() => updateDS(selectedDevice, { conditionConfirmed: true })}
                        style={{
                          width: "100%",
                          marginTop: 12,
                          padding: "10px",
                          backgroundColor: "#238636",
                          color: "#fff",
                          border: "1px solid #2ea043",
                          borderRadius: 6,
                          cursor: "pointer",
                          fontSize: 14,
                          fontWeight: 600,
                        }}
                      >
                        ✅ 確認選擇，進入安全確認
                      </button>
                    )}
                  </>
                )}
              </section>

              {testData && ds.conditionConfirmed && role !== "guest" && (
                <SafetyChecklist
                  operator={operator}
                  onOperatorChange={(val) => {
                    setOperator(val);
                    if (val) localStorage.setItem("dqa_operator", val);
                  }}
                  safetyChecked={ds.safetyChecked}
                  onSafetyChange={(i) => {
                    const u = [...ds.safetyChecked];
                    u[i] = !u[i];
                    updateDS(selectedDevice, { safetyChecked: u });
                  }}
                  testData={testData}
                  selectedDevice={selectedDevice}
                  starting={starting}
                  startError={startError}
                  onStart={startSop}
                />
              )}
            </>
          )}
        </div>
      </main>
    </div>
  );
};

export default SOPPage;
