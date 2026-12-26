import { useState, useEffect, useRef } from "react";
import api from "../../api";
import { useToast } from "../useToast";
import { DEVICE_IDS } from "../../constants";
import DateTimePicker from "./DateTimePicker";
import ScheduleModalShell from "./ScheduleModalShell";
import ConfirmModal from "../ConfirmModal";
import { ListState, StaleBanner } from "../ListState";
import {
  fmtDt, toLocalInput,
  inputStyle, labelStyle, primaryBtn, cancelBtn,
} from "./scheduleUtils";
import { C } from "../../styles/theme";
import { btnRowDanger, btnRowAction, rowActions } from "../../styles/common";
import { describeLoadError } from "../../utils/loadError";

const EMPTY_FORM = { device_id: DEVICE_IDS[0], start_time: "", end_time: "", reason: "" };

export default function ManageBlockedPeriodsModal({ onClose, onChanged }) {
  const { showToast } = useToast();
  const [list, setList] = useState(null); // null＝還沒讀成功過，跟「讀到了、一筆都沒有」分開
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [editingId, setEditingId] = useState(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [deletingId, setDeletingId] = useState(null);
  const [confirmTarget, setConfirmTarget] = useState(null);
  const latestFetch = useRef(0);

  // 讀取失敗在這裡就處理完，不往外拋：存檔與刪除成功後都會重抓一次，
  // 拋出去的話會被當成那次存檔或刪除失敗，讓人再送一次。
  // 只認最後一次讀取：前一次比較慢、晚回來的話，不管成功或失敗都已經過期。
  async function fetchList() {
    const current = ++latestFetch.current;
    const isStale = () => current !== latestFetch.current;
    setLoading(true);
    try {
      const res = await api.get("/api/device-blocked-periods");
      if (isStale()) return;
      setList(res.data);
      setLoadError("");
    } catch (e) {
      if (!isStale()) setLoadError(describeLoadError(e));
    } finally {
      if (!isStale()) setLoading(false);
    }
  }

  useEffect(() => { fetchList(); }, []);

  function openNew() {
    setEditingId(null);
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    setForm({
      device_id: DEVICE_IDS[0],
      start_time: fmt(now),
      end_time: fmt(new Date(now.getTime() + 8 * 3600000)),
      reason: "",
    });
    setError("");
    setShowForm(true);
  }

  function openEdit(item) {
    setEditingId(item.id);
    setForm({
      device_id: item.device_id,
      start_time: toLocalInput(item.start_time),
      end_time: toLocalInput(item.end_time),
      reason: item.reason || "",
    });
    setError("");
    setShowForm(true);
  }

  function cancelForm() {
    setShowForm(false);
    setEditingId(null);
    setError("");
  }

  async function submit() {
    if (!form.start_time || !form.end_time) return setError("請填入開始與結束時間");
    if (new Date(form.end_time) <= new Date(form.start_time)) return setError("結束時間必須晚於開始時間");
    setSaving(true);
    setError("");
    try {
      const payload = {
        device_id: form.device_id,
        start_time: new Date(form.start_time).toISOString(),
        end_time: new Date(form.end_time).toISOString(),
        // 清空要送空字串：後端把 null 當成「這欄不要動」
        reason: form.reason.trim(),
      };
      if (editingId !== null) {
        const { data: saved } = await api.patch(`/api/device-blocked-periods/${editingId}`, payload);
        // 先換掉那一列，不等下面的重新讀取：重讀失敗時舊資料會留在畫面上，
        // 再按編輯就會帶出改之前的內容，一儲存又寫回去。
        setList((prev) => prev.map((item) => (item.id === saved.id ? saved : item)));
        showToast("已更新", "success");
      } else {
        const { data: saved } = await api.post("/api/device-blocked-periods", payload);
        // 先放進清單，不等下面的重新讀取：重讀失敗時看不到這一筆，會讓人再新增一次。
        // 清單可能已經先讀到它，所以先拿掉再放；從沒讀成功過就不放，只列這一筆會像是沒有其他時段。
        setList((prev) => prev && [...prev.filter((item) => item.id !== saved.id), saved]);
        showToast("已新增", "success");
      }
      setShowForm(false);
      setEditingId(null);
      await Promise.all([fetchList(), onChanged()]);
    } catch (e) {
      // 沒收到回應時可能已經存好，說「操作失敗」會讓人再送一次。
      // 清單也要重讀，不然再按編輯會帶出存檔前的內容；不等它讀完，表單才不會卡在「儲存中」。
      if (!e.response) {
        const maybeSaved = "沒有收到伺服器回應，可能已經存好了；請等清單更新後，再決定要不要重送";
        setError(maybeSaved);
        showToast(maybeSaved, "error", 8000);
        fetchList();
        onChanged();
        return;
      }
      const msg = e.response.data?.detail || "操作失敗";
      setError(msg);
      showToast(msg, "error", 4000, e.response.data?.hint);
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(id) {
    setConfirmTarget(null);
    setDeletingId(id);
    try {
      await api.delete(`/api/device-blocked-periods/${id}`);
      showToast("已刪除", "success");
      await Promise.all([fetchList(), onChanged()]);
    } catch (e) {
      showToast(e.response?.data?.detail || "刪除失敗", "error", 4000, e.response?.data?.hint);
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <>
    <ScheduleModalShell
      title="管理設備不可用時段"
      width={560}
      maxHeight="80vh"
      onClose={onClose}
      bodyStyle={{ padding: "12px 20px" }}
    >
          <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 10 }}>
            <button onClick={openNew} style={primaryBtn}>+ 新增</button>
          </div>

          {loading || !list?.length ? (
            <ListState loading={loading} error={loadError} empty="目前無不可用時段" onRetry={fetchList} />
          ) : (
            <>
            {loadError && <StaleBanner error={loadError} onRetry={fetchList} />}
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
              <thead>
                <tr style={{ color: C.textMuted, borderBottom: `1px solid ${C.border}` }}>
                  <th style={{ padding: "4px 8px", textAlign: "left", fontWeight: 500 }}>設備</th>
                  <th style={{ padding: "4px 8px", textAlign: "left", fontWeight: 500 }}>開始</th>
                  <th style={{ padding: "4px 8px", textAlign: "left", fontWeight: 500 }}>結束</th>
                  <th style={{ padding: "4px 8px", textAlign: "left", fontWeight: 500 }}>原因</th>
                  <th style={{ padding: "4px 8px", width: 72 }}></th>
                </tr>
              </thead>
              <tbody>
                {list.map((item) => (
                  <tr key={item.id} style={{ borderBottom: `1px solid ${C.surfaceHover}`, color: C.textPrimary }}>
                    <td style={{ padding: "6px 8px", fontWeight: 600 }}>{item.device_id}</td>
                    <td style={{ padding: "6px 8px", whiteSpace: "nowrap" }}>{fmtDt(item.start_time)}</td>
                    <td style={{ padding: "6px 8px", whiteSpace: "nowrap" }}>{fmtDt(item.end_time)}</td>
                    <td style={{ padding: "6px 8px", color: C.textMuted }}>{item.reason || "—"}</td>
                    <td style={{ padding: "6px 8px", ...rowActions }}>
                      <button onClick={() => openEdit(item)}
                        style={btnRowAction}>編輯</button>
                      <button onClick={() => setConfirmTarget(item)}
                        disabled={deletingId === item.id}
                        style={{ ...btnRowDanger, marginLeft: 8 }}>
                        {deletingId === item.id ? "..." : "刪除"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </>
          )}

          {showForm && (
            <div style={{ borderTop: `1px solid ${C.border}`, marginTop: 14, paddingTop: 14, display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: C.textPrimary, marginBottom: 2 }}>
                {editingId !== null ? "編輯時段" : "新增時段"}
              </div>
              <div style={{ display: "flex", gap: 10 }}>
                <div style={{ flex: "0 0 100px" }}>
                  <div style={labelStyle}>設備</div>
                  <select value={form.device_id} onChange={(e) => setForm((f) => ({ ...f, device_id: e.target.value }))}
                    style={inputStyle}>
                    {DEVICE_IDS.map((id) => <option key={id} value={id}>{id}</option>)}
                  </select>
                </div>
                <div style={{ flex: 1 }}>
                  <div style={labelStyle}>原因</div>
                  <input value={form.reason} onChange={(e) => setForm((f) => ({ ...f, reason: e.target.value }))}
                    placeholder="e.g. 年度校正" style={inputStyle} />
                </div>
              </div>
              <div style={{ display: "flex", gap: 10 }}>
                <div style={{ flex: 1 }}>
                  <div style={labelStyle}>開始時間</div>
                  <DateTimePicker
                    value={form.start_time}
                    onChange={(v) => setForm((f) => ({ ...f, start_time: v }))}
                    style={inputStyle}
                  />
                </div>
                <div style={{ flex: 1 }}>
                  <div style={labelStyle}>結束時間</div>
                  <DateTimePicker
                    value={form.end_time}
                    onChange={(v) => setForm((f) => ({ ...f, end_time: v }))}
                    style={inputStyle}
                  />
                </div>
              </div>
              {error && <div style={{ color: C.error, fontSize: 12 }}>{error}</div>}
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button onClick={cancelForm} style={cancelBtn}>取消</button>
                <button onClick={submit} disabled={saving} style={primaryBtn}>
                  {saving ? "儲存中..." : editingId !== null ? "儲存變更" : "新增"}
                </button>
              </div>
            </div>
          )}
    </ScheduleModalShell>
    {confirmTarget && (
      <ConfirmModal
        title="刪除不可用時段"
        message={[
          "確定刪除這筆不可用時段？刪除後這台設備在這段時間會重新開放排程與啟動測試。",
          "",
          `設備：${confirmTarget.device_id}`,
          `開始：${fmtDt(confirmTarget.start_time)}`,
          `結束：${fmtDt(confirmTarget.end_time)}`,
          `原因：${confirmTarget.reason || "未填"}`,
        ].join("\n")}
        type="danger"
        confirmText="刪除"
        onConfirm={() => handleDelete(confirmTarget.id)}
        onCancel={() => setConfirmTarget(null)}
      />
    )}
    </>
  );
}
