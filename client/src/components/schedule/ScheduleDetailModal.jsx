import { useState, useEffect, useCallback, useRef } from "react";
import api from "../../api";
import { useToast } from "../useToast";
import ConfirmModal from "../ConfirmModal";
import { DEVICE_IDS, deviceStatusZh, parseUtcDate } from "../../constants";
import ScheduleModalShell from "./ScheduleModalShell";
import {
  fmtDt, fmtHours, STATUS_COLOR,
  inputStyle, labelStyle, primaryBtn, cancelBtn, disabledStyle,
} from "./scheduleUtils";
import { conditionDisplayName, conditionNameFromSchedule } from "../../utils/conditionName";
import { C } from "../../styles/theme";
import { conditionProgress } from "../../utils/scheduleProgress";

function InfoRow({ label, value, muted }) {
  return (
    <div style={{ display: "flex", gap: 8, fontSize: 13 }}>
      <span style={{ color: C.textMuted, minWidth: 80, flexShrink: 0 }}>{label}</span>
      <span style={{ color: muted ? C.textMuted : C.textPrimary, wordBreak: "break-word", fontStyle: muted ? "italic" : "normal" }}>{value}</span>
    </div>
  );
}

/** 從甘特圖那份不可用時段裡，找出這台設備此刻最後才解除的那一段（沒有就回 null）。 */
function findActiveMaintenance(blockedPeriods, deviceId) {
  if (!deviceId) return null;
  const now = Date.now();
  return blockedPeriods.reduce((latest, block) => {
    if (block.device_id !== deviceId) return latest;
    const start = parseUtcDate(block.start_time)?.getTime();
    const end = parseUtcDate(block.end_time)?.getTime();
    if (start == null || end == null || start > now || end <= now) return latest;
    const latestEnd = latest ? parseUtcDate(latest.end_time)?.getTime() : null;
    return latestEnd == null || end > latestEnd ? block : latest;
  }, null);
}

/** 這台現在可以接新測試嗎。維護是另外判的（設備狀態裡沒有維護資訊）。 */
const canDeviceStart = (status) => status === "IDLE";

const NO_READINESS = { label: null, blocker: null };

/**
 * 指定設備現在的樣子：label 給「指定設備」那列，blocker 有值就代表現在按「立即開始」
 * 一定會被後端擋回來。兩個都從這裡出來，畫面才不會出現「寫著維護中卻按得下去」。
 * unavailable 只在維護時為 true：維護是「不可用」用紅色，其他兩種是「要等一下」用黃色。
 */
function describeDeviceReadiness({ deviceId, status, freeAt, maintenance, openSchedule }) {
  if (!deviceId) return NO_READINESS;
  if (maintenance) {
    const reason = maintenance.reason ? `（${maintenance.reason}）` : "";
    const until = maintenance.end_time ? `${fmtDt(maintenance.end_time)} 結束前` : "維護期間";
    return { label: "維護時段", blocker: `${deviceId} 在維護時段${reason}，${until}不能開始`, unavailable: true };
  }
  // 放在設備狀態之前：那筆在跑條件時設備不是待機，但等它回到待機也還不能開始，
  // 要講的是真正卡住的那件事。
  if (openSchedule) {
    return {
      label: status ? deviceStatusZh(status) : null,
      blocker: `${deviceId} 還有排程「${openSchedule.project_number} / ${openSchedule.sample_name}」尚未結案，結案後才能開始`,
    };
  }
  // 設備清單還沒載完時狀態是空的。空的意思是「還不知道」，不是「不能用」——這時維持
  // 可按、讓後端決定，否則按鈕會在剛打開頁面那幾秒假性壞掉，那比白按一次更難處理。
  if (!status) return NO_READINESS;
  if (canDeviceStart(status)) return { label: deviceStatusZh("IDLE"), blocker: null };
  const zh = deviceStatusZh(status);
  const until = freeAt ? `預計 ${fmtDt(freeAt)} 回到待機後` : "回到待機後";
  return { label: zh, blocker: `${deviceId} ${zh}，${until}才能開始` };
}

const SUCCESS_BANNER = { background: C.successBgDeep, border: `1px solid ${C.success}`, borderRadius: 8, padding: "12px 16px", fontSize: 13, color: C.successText, fontWeight: 600 };

function ResultScreen({ title, message, fields, onClose }) {
  return (
    <ScheduleModalShell
      title={title}
      width={540}
      onClose={onClose}
      bodyStyle={{ padding: "20px 24px 0", display: "flex", flexDirection: "column", gap: 14 }}
      footer={
        <div style={{ display: "flex", justifyContent: "flex-end", padding: "14px 24px 24px" }}>
          <button onClick={onClose} style={primaryBtn}>關閉</button>
        </div>
      }
    >
      <div style={SUCCESS_BANNER}>{message}</div>
      {fields.map(({ label, value }) => <InfoRow key={label} label={label} value={value} />)}
    </ScheduleModalShell>
  );
}

export default function ScheduleDetailModal({ schedule, schedules = [], role, deviceStatuses = {}, deviceFreeAt = {}, blockedPeriods = [], liveMaintenance = {}, liveMaintenanceReady = false, onClose, onUpdated, onDeleted, onMutation }) {
  const { showToast } = useToast();
  const [deviceId, setDeviceId] = useState(schedule.device_id || "");
  const [note, setNote] = useState(schedule.note || "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [previewState, setPreviewState] = useState({ data: null, loading: false, updatedAt: null });
  const [resultScreen, setResultScreen] = useState(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const canEdit = role === "admin";
  const isPending = schedule.status === "待審核";
  const isClosed = schedule.status === "已完成" || schedule.status === "已取消";
  // 填取消原因填到一半，排程可能已經被別人結案，這時整段要跟著收掉
  const isCancelling = cancelOpen && !isClosed;
  // 只有還沒跑完的排程才需要看設備現況；已完成／已取消那台現在在做什麼與這筆無關，
  // 顯示出來只會讓人以為那是這筆排程的狀態，所以那些狀態直接不給設備編號。
  const liveDeviceId = (schedule.status === "已確認" || schedule.status === "進行中")
    ? schedule.device_id
    : null;
  // 「這台在不在維護」只有這一份答案：設備狀態裡沒有維護資訊，上半部的可否開始與下面的
  // 指派下拉都從這裡問，兩邊才不會一個說待機、一個說不可用。
  const maintenanceFor = (id) => (liveMaintenanceReady
    ? liveMaintenance[id]
    : findActiveMaintenance(blockedPeriods, id));
  const liveDevice = describeDeviceReadiness({
    deviceId: liveDeviceId,
    status: deviceStatuses[schedule.device_id],
    freeAt: deviceFreeAt[schedule.device_id],
    maintenance: maintenanceFor(liveDeviceId),
    // 同台另一筆進行中的排程（含條件之間與等人確認）：後端排程啟動會等它結案
    openSchedule: schedules.find((s) => (
      s.id !== schedule.id && s.device_id === liveDeviceId && s.status === "進行中"
    )),
  });
  // 條件正在執行時不需要顯示銜接鈕；一旦不是 RUNNING，就讓操作留在原位並說明為何
  // 現在不能按。直接藏掉會讓暫停、收尾、緊急停止看起來像功能憑空消失。
  const showContinuation = schedule.status === "進行中"
    && deviceStatuses[schedule.device_id] !== "RUNNING";
  // 兩顆按鈕在「現在不能開始」時的處理完全一樣，寫一份就好。
  const blockedAttrs = {
    disabled: saving || !!liveDevice.blocker,
    title: liveDevice.blocker || undefined,
  };
  const blockedStyle = liveDevice.blocker ? disabledStyle : null;
  // 跟 DB 裡現在那份一樣就停用「儲存備註」：同一份內容重複送出，人也分不出這次到底有沒有存到。
  // 存好之後父層會把後端回來的那筆送回 schedule prop，所以這裡讀 prop 就是讀最新的真值。
  const noteUnchanged = note === (schedule.note || "");
  const previewConditions = schedule.conditions?.join(",") || "";

  // 只認最後一次預覽：換設備後，前一台的結果可能比較晚回來，蓋掉目前選的那台
  const latestPreview = useRef(0);
  const fetchPreview = useCallback(() => {
    if (!isPending) return;
    if (!previewConditions) return;
    const current = ++latestPreview.current;
    const isStale = () => current !== latestPreview.current;
    setPreviewState(s => ({ ...s, loading: true }));
    api
      .get("/api/schedules/preview", { params: { conditions: previewConditions, device_id: deviceId || undefined } })
      .then((r) => { if (!isStale()) setPreviewState({ data: r.data, loading: false, updatedAt: new Date() }); })
      .catch(() => { if (!isStale()) setPreviewState(s => ({ ...s, data: null, loading: false })); });
  }, [deviceId, isPending, previewConditions]);

  useEffect(() => {
    fetchPreview();
  }, [fetchPreview]);

  // 確認或取消被擋下來，常常是別人已經動過這筆，而這裡還停在打開時的樣子。
  // 說出原因之外也要換成最新的，不然人只會對著舊狀態再按一次。
  async function reportStatusFailure(e) {
    setError(e.response?.data?.detail || "操作失敗");
    showToast(e.response?.data?.detail || "操作失敗", "error", 4000, e.response?.data?.hint);
    if (e.response?.status !== 409) return;
    const refreshThis = async () => {
      try {
        const { data: latest } = await api.get(`/api/schedules/${schedule.id}`);
        // 沒動過的備註跟著換新，否則之後按「儲存備註」會把別人寫的蓋掉；自己打到一半的留著
        setNote((typed) => typed === (schedule.note || "") ? latest.note || "" : typed);
        onUpdated(latest);
      } catch { /* 讀不到就留著舊畫面，上面那句已經說了為什麼不能改 */ }
    };
    await Promise.all([refreshThis(), onMutation()]);
  }

  async function confirm() {
    setSaving(true);
    setError("");
    try {
      const payload = { status: "已確認", note: note || null };
      if (deviceId) payload.device_id = deviceId;
      const res = await api.patch(`/api/schedules/${schedule.id}`, payload);
      showToast("排程已確認", "success");
      onUpdated(res.data);
      // 後端會回傳啟動嘗試後的最終狀態；仍重抓列表以同步其他排程與設備。
      await onMutation();
      setResultScreen({ type: "confirmed", data: res.data });
    } catch (e) {
      await reportStatusFailure(e);
    } finally {
      setSaving(false);
    }
  }

  async function cancel() {
    if (!cancelOpen) { setCancelOpen(true); return; }
    setSaving(true);
    try {
      const res = await api.patch(`/api/schedules/${schedule.id}`, {
        status: "已取消",
        note: note || null,
        rejection_note: cancelReason.trim() || null,
      });
      showToast("排程已取消", "success");
      onUpdated(res.data);
      await onMutation();
      onClose();
    } catch (e) {
      await reportStatusFailure(e);
    } finally {
      setSaving(false);
    }
  }

  async function saveNote() {
    setSaving(true);
    setError("");
    try {
      // 送空字串不送 null：後端把 null 當成「這個欄位不要動」，轉了就永遠清不掉備註，
      // 而畫面還是會跳出「備註已儲存」。
      const res = await api.patch(`/api/schedules/${schedule.id}`, { note });
      showToast("備註已儲存", "success");
      onUpdated(res.data);
    } catch (e) {
      setError(e.response?.data?.detail || "操作失敗");
      showToast(e.response?.data?.detail || "操作失敗", "error", 4000, e.response?.data?.hint);
    } finally {
      setSaving(false);
    }
  }

  async function confirmCondition() {
    setSaving(true);
    setError("");
    try {
      const res = await api.post(`/api/schedules/${schedule.id}/confirm-condition`);
      if (res.data.status === "completed") {
        showToast("排程全部條件完成！", "success");
        onUpdated({ ...schedule, status: "已完成" });
        setResultScreen({ type: "completed" });
      } else {
        showToast(
          `已啟動下一條件：${conditionNameFromSchedule(schedule, res.data.sop_id)}`,
          "success",
        );
        onUpdated({ ...schedule });
      }
      await onMutation();
    } catch (e) {
      setError(e.response?.data?.detail || "操作失敗");
      showToast(e.response?.data?.detail || "操作失敗", "error", 4000, e.response?.data?.hint);
    } finally {
      setSaving(false);
    }
  }

  async function startNow() {
    setSaving(true);
    setError("");
    try {
      await api.post(`/api/schedules/${schedule.id}/start`);
      showToast("排程已立即啟動", "success");
      await onMutation();
      onClose();
    } catch (e) {
      setError(e.response?.data?.detail || "操作失敗");
      showToast(e.response?.data?.detail || "操作失敗", "error", 4000, e.response?.data?.hint);
    } finally {
      setSaving(false);
    }
  }

  function del() {
    setShowDeleteConfirm(true);
  }

  async function performDel() {
    setShowDeleteConfirm(false);
    try {
      await api.delete(`/api/schedules/${schedule.id}`);
      onDeleted(schedule.id);
      await onMutation();
    } catch (e) {
      setError(e.response?.data?.detail || "刪除失敗");
      showToast(e.response?.data?.detail || "刪除失敗", "error", 4000, e.response?.data?.hint);
    }
  }

  const color = STATUS_COLOR[schedule.status] || STATUS_COLOR["待審核"];

  if (resultScreen?.type === "completed") {
    const total = (schedule.conditions || []).length;
    return (
      <ResultScreen
        title="測試完成"
        message={`✅ 全部 ${total} 個條件已完成，排程結束`}
        fields={[
          { label: "專案", value: `${schedule.project_number} / ${schedule.sample_name}` },
          { label: "設備", value: schedule.device_id || "—" },
          { label: "條件數", value: `${total} 個` },
        ]}
        onClose={onClose}
      />
    );
  }

  if (resultScreen?.type === "confirmed") {
    const r = resultScreen.data;
    return (
      <ResultScreen
        title="排程已確認"
        message="排程確認成功，以下為最終分配結果："
        fields={[
          { label: "專案", value: `${r.project_number} / ${r.sample_name}` },
          { label: "指定設備", value: r.device_id || "—" },
          { label: "開始時間", value: fmtDt(r.start_time) },
          { label: "結束時間", value: fmtDt(r.end_time) },
          { label: "預估時長", value: fmtHours(r.total_hours) },
        ]}
        onClose={onClose}
      />
    );
  }

  const footer = canEdit ? (
    <div style={{ display: "flex", flexDirection: "column", gap: 10, padding: "14px 20px 20px" }}>
      {error && <div style={{ color: C.error, fontSize: 13 }}>{error}</div>}
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
      {role === "admin" && isClosed && (
        <button onClick={del} style={{ ...cancelBtn, color: C.error, borderColor: C.errorDark }}>
          刪除
        </button>
      )}
      {!isClosed && (
        <button onClick={cancel} disabled={saving} style={cancelOpen ? { ...cancelBtn, color: C.error, borderColor: C.errorDark } : cancelBtn}>
          {cancelOpen ? (saving ? "取消中..." : "確認取消排程") : "取消排程"}
        </button>
      )}
      {isCancelling && (
        <button onClick={() => { setCancelOpen(false); setCancelReason(""); }} style={cancelBtn}>
          返回
        </button>
      )}
      {schedule.status === "待審核" && (
        <button onClick={confirm} disabled={saving} style={primaryBtn}>
          {saving ? "處理中..." : "確認排程"}
        </button>
      )}
      {schedule.status === "已確認" && (
        <button
          onClick={startNow}
          {...blockedAttrs}
          style={{ ...primaryBtn, background: C.accentDark, ...blockedStyle }}
        >
          {saving ? "啟動中..." : "▶ 立即開始"}
        </button>
      )}
      {showContinuation && (() => {
        const { isLast, actionLabel } = conditionProgress(schedule);
        return (
          <button
            onClick={confirmCondition}
            {...blockedAttrs}
            style={{ ...primaryBtn, background: isLast ? C.successDark : C.accentDark, ...blockedStyle }}
          >
            {saving ? "處理中..." : actionLabel}
          </button>
        );
      })()}
      {schedule.status !== "待審核" && (
        <button
          onClick={saveNote}
          disabled={saving || noteUnchanged}
          style={{ ...primaryBtn, ...(noteUnchanged ? disabledStyle : null) }}
        >
          {saving ? "儲存中..." : "儲存備註"}
        </button>
      )}
      </div>
    </div>
  ) : null;

  return (
    <>
    <ScheduleModalShell
      title="排程詳情"
      width={540}
      maxHeight="88vh"
      onClose={onClose}
      bodyStyle={{ display: "flex", flexDirection: "column", gap: 12 }}
      footer={footer}
    >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <span style={{
              padding: "3px 10px", borderRadius: 12, fontSize: 12, fontWeight: 700,
              background: color.bg, color: color.text, border: `1px solid ${color.border}`,
            }}>{schedule.status}</span>
            <span style={{ fontSize: 13, color: C.textPrimary, fontWeight: 700 }}>
              {schedule.project_number} / {schedule.sample_name}
            </span>
          </div>

          <InfoRow label="申請人" value={schedule.applicant_name || "—"} />
          <InfoRow label="法規標準" value={schedule.standard} />
          <div style={{ display: "flex", gap: 8, fontSize: 13 }}>
            <span style={{ color: C.textMuted, minWidth: 80, flexShrink: 0 }}>測試條件</span>
            <div style={{ flex: 1, maxHeight: 200, overflowY: "auto" }}>
              {(schedule.conditions || schedule.condition_names || []).length > 0
                ? (schedule.conditions || schedule.condition_names).map((sopId, i) => (
                    <div key={i} style={{ color: C.textPrimary, lineHeight: 1.6, paddingBottom: 2 }}>
                      {i + 1}. {conditionDisplayName(schedule.condition_names?.[i], sopId)}
                    </div>
                  ))
                : <span style={{ color: C.textPrimary }}>—</span>}
            </div>
          </div>
          {schedule.fixtures?.length > 0 && (
            <InfoRow label="預約治具" value={
              schedule.fixtures.map((fx) =>
                `${fx.interface_type || ""} ${fx.form_factor || ""}`.trim() + ` ×${fx.quantity}`
              ).join("、")
            } />
          )}
          <InfoRow label="預估時長" value={fmtHours(schedule.total_hours)} />
          <InfoRow
            label="指定設備"
            value={
              isPending
                ? previewState.loading ? "計算中..." : (previewState.data?.device_id || "—")
                : schedule.device_id
                  ? `${schedule.device_id}${liveDevice.label ? `（${liveDevice.label}）` : ""}`
                  : "（自動排程）"
            }
          />
          <InfoRow
            label="開始時間"
            value={
              isPending
                ? previewState.loading ? "計算中..." : (previewState.data ? fmtDt(previewState.data.start_time) : "—")
                : fmtDt(schedule.start_time)
            }
            muted={isPending}
          />
          <InfoRow
            label="結束時間"
            value={
              isPending
                ? previewState.loading ? "計算中..." : (previewState.data ? fmtDt(previewState.data.end_time) : "—")
                : fmtDt(schedule.end_time)
            }
            muted={isPending}
          />

          {isPending && (
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 11, color: C.textMuted }}>
                {previewState.updatedAt
                  ? `預覽計算於 ${previewState.updatedAt.getHours().toString().padStart(2,"0")}:${previewState.updatedAt.getMinutes().toString().padStart(2,"0")}:${previewState.updatedAt.getSeconds().toString().padStart(2,"0")}，確認前建議刷新`
                  : "預覽計算中..."}
              </span>
              <button
                onClick={fetchPreview}
                disabled={previewState.loading}
                style={{ ...cancelBtn, fontSize: 11, padding: "2px 8px" }}
              >
                {previewState.loading ? "計算中..." : "↻ 刷新預覽"}
              </button>
            </div>
          )}

          <InfoRow label="申請時間" value={fmtDt(schedule.created_at)} />

          {canEdit && (
            <>
              <hr style={{ border: "none", borderTop: `1px solid ${C.surfaceHover}`, margin: "4px 0" }} />

              {schedule.status === "待審核" && (
                <div>
                  <div style={labelStyle}>指定設備（留空自動排程）</div>
                  <select
                    value={deviceId}
                    onChange={(e) => setDeviceId(e.target.value)}
                    style={inputStyle}
                  >
                    <option value="">自動選擇最早可用設備</option>
                    {DEVICE_IDS.map((id) => {
                      const st = deviceStatuses[id];
                      // 只有維護與緊急停止擋得住指派。身上有排程沒結案不算——指派的是
                      // 未來的時段，到點時那筆若還沒結案，後端會等它結案再開始。
                      const maint = maintenanceFor(id);
                      const blocked = st === "EMERGENCY" || !!maint;
                      return (
                        <option key={id} value={id} disabled={blocked}>
                          {id}{maint ? "（不可用）" : st ? `（${deviceStatusZh(st)}）` : ""}
                        </option>
                      );
                    })}
                  </select>
                </div>
              )}

              <div>
                <div style={labelStyle}>備註</div>
                <textarea
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  rows={2}
                  style={{ ...inputStyle, resize: "vertical" }}
                  placeholder="可選"
                />
              </div>

              {schedule.rejection_note && (
                <div style={{ padding: "8px 10px", borderRadius: 6, background: C.surfaceAlt, border: `1px solid ${C.border}`, fontSize: 12, color: C.textPrimary }}>
                  <span style={{ fontWeight: 600, color: C.textMuted }}>取消原因：</span>{schedule.rejection_note}
                </div>
              )}

              {isCancelling && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {schedule.status === "進行中" && (
                    <div style={{ fontSize: 12, color: C.error, background: C.errorBg, border: `1px solid ${C.error}`, borderRadius: 6, padding: "8px 10px", fontWeight: 600 }}>
                      ⚠️ {schedule.device_id} 正在執行測試中，取消將強制停止目前的溫度循環
                    </div>
                  )}
                  <div style={{ fontSize: 12, color: C.error }}>請填寫取消原因（選填），再次點擊確認取消</div>
                  <textarea
                    value={cancelReason}
                    onChange={(e) => setCancelReason(e.target.value)}
                    rows={2}
                    placeholder="例：測試需求變更、設備衝突..."
                    style={{ ...inputStyle, resize: "vertical", borderColor: C.error }}
                  />
                </div>
              )}


              {(schedule.status === "已確認" || showContinuation) && liveDevice.blocker && (
                <div style={{
                  fontSize: 12, borderRadius: 6, padding: "8px 10px",
                  ...(liveDevice.unavailable
                    ? { color: C.errorLight, background: C.errorBg, border: `1px solid ${C.error}` }
                    : { color: C.warningAlt, background: C.warningBg, border: `1px solid ${C.warning}` }),
                }}>
                  {liveDevice.unavailable ? "🔒" : "⏳"} {liveDevice.blocker}
                </div>
              )}

            </>
          )}
    </ScheduleModalShell>
    {showDeleteConfirm && (
      <ConfirmModal
        title="刪除排程"
        message={[
          "刪除後這筆排程不會留下紀錄，此動作無法復原。",
          "",
          `專案：${schedule.project_number} / ${schedule.sample_name}`,
          `設備：${schedule.device_id || "—"}`,
          `狀態：${schedule.status}`,
        ].join("\n")}
        type="danger"
        confirmText="刪除"
        onConfirm={performDel}
        onCancel={() => setShowDeleteConfirm(false)}
      />
    )}
    </>
  );
}
