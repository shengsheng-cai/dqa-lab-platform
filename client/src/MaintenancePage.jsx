import { useState, useEffect, useRef } from "react";
import api from "./api";
import { DEVICE_IDS } from "./constants";
import { useToast } from "./components/useToast";
import ConfirmModal from "./components/ConfirmModal";
import ModalFrame from "./components/ModalFrame";
import DatePicker from "./components/fixture/DatePicker";
import DateTimePicker from "./components/schedule/DateTimePicker";
import { disabledStyle } from "./components/schedule/scheduleUtils";
import { localDateStamp } from "./utils/timezone";
import {
  dateOnlyToApi,
  formatDateOnly,
  formatLocalDateTime,
  isKnownMaintenanceType,
  localDateTimeToApi,
  maintenanceTypeLabel,
  toDateOnlyInput,
  toLocalDateTimeInput,
} from "./utils/maintenance";
import { isPositiveInteger } from "./utils/validation";
import { C } from "./styles/theme";
import { btnRowDanger, btnRowAction, btnSecondary, rowActions } from "./styles/common";
import { describeLoadError } from "./utils/loadError";
import { MAYBE_DELETED, MAYBE_SAVED } from "./utils/lostResponse";
import { ListStateRow, RetryFirstNotice, StaleBanner } from "./components/ListState";

const pickerStyle = {
  background: C.bg,
  border: `1px solid ${C.border}`,
  borderRadius: 5,
  color: C.textPrimary,
  fontSize: 12,
};

function FieldRow({ label, value, onChange, placeholder }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <label style={{ fontSize: 11, color: C.textMuted }}>{label}</label>
      <input
        type="text"
        value={value ?? ""}
        onChange={e => onChange(e.target.value)}
        placeholder={placeholder}
        style={{ background: C.bg, border: `1px solid ${C.border}`, borderRadius: 5, color: C.textPrimary, padding: "5px 8px", fontSize: 12 }}
      />
    </div>
  );
}

function DateFieldRow({ label, value, onChange, optional = false }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ fontSize: 11, color: C.textMuted }}>{label}{optional ? "（選填）" : " *"}</div>
      {optional && !value ? (
        <button
          type="button"
          onClick={() => onChange(localDateStamp("-"))}
          style={{ ...pickerStyle, alignSelf: "flex-start", padding: "5px 10px", cursor: "pointer" }}
        >
          ＋ 設定日期
        </button>
      ) : (
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <DatePicker label={label} value={value} onChange={onChange} style={pickerStyle} />
          {optional && (
            <button
              type="button"
              onClick={() => onChange("")}
              style={{ background: "transparent", border: "none", color: C.textMuted, cursor: "pointer", fontSize: 11 }}
            >
              清除
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function DateTimeFieldRow({ label, value, onChange }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ fontSize: 11, color: C.textMuted }}>{label} *</div>
      <DateTimePicker label={label} value={value} onChange={onChange} style={pickerStyle} />
    </div>
  );
}

/**
 * 會打開視窗、但有時要先鎖住的按鈕。用 aria-disabled 不用 disabled：按 Esc 關掉視窗時
 * 焦點要還給這顆，真的停用就收不到，會掉回頁面最上面。
 */
function LockableButton({ locked, onClick, style, children }) {
  return (
    <button
      onClick={() => { if (!locked) onClick(); }}
      aria-disabled={locked}
      style={{ ...style, ...(locked && disabledStyle) }}
    >
      {children}
    </button>
  );
}

/** 校驗與維護的編號各編各的，要連類型一起才認得出是哪一筆。 */
const recordKey = (type, record) => `${type}/${record?.id ?? "new"}`;

// loaded 是真的讀到過這台的清單，讀取失敗不算；reading 是重抓還沒回來
const NOTHING_READ = { records: [], error: "", loaded: false, reading: false };

// 表單蓋住清單，看不出清單更新了沒，所以更新好之後要換成這句
const CHECK_LIST = "剛才那次可能已經存好了。清單已經更新，請先關掉表單看有沒有存到，再決定要不要重送";

/**
 * 讀某一台設備的一張紀錄表。校驗與維護各用一次，各自記自己的失敗原因：
 * 校驗讀得到、維護讀不到時，不要兩張一起變成錯誤畫面。
 *
 * 換設備或重抓之後，前一次的回應不管成功或失敗都不再寫進畫面，否則快速切換時，
 * 晚回來的上一台會蓋掉目前這台。reload 抓的一律是目前選的那台，所以存檔途中換了設備，
 * 存完也不會把原本那台抓回來。
 */
function useDeviceRecords(deviceId, kind, active) {
  const [result, setResult] = useState({ deviceId, ...NOTHING_READ });
  const [reloadKey, setReloadKey] = useState(0);
  // 寫入沒收到回應、之後又還沒讀到最新清單的設備。這時手上的內容可能是舊的，先不能再新增、編輯或刪除。
  // 記設備而不是只記有沒有：換到別台再換回來，還是要先讀到才算數。
  const [unconfirmedDevices, setUnconfirmedDevices] = useState([]);

  // 換設備時先清掉手上的資料：讀取失敗時會保留上次讀到的內容，沒清的話那份會是
  // 「上一台設備的紀錄」掛在新設備底下，比空白更難發現。
  if (result.deviceId !== deviceId) setResult({ deviceId, ...NOTHING_READ });

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    api.get(`/api/devices/${deviceId}/${kind}`)
      .then((res) => {
        if (cancelled) return;
        setResult({ deviceId, records: res.data, error: "", loaded: true, reading: false });
        setUnconfirmedDevices((prev) => prev.filter((id) => id !== deviceId));
      })
      .catch((e) => {
        if (!cancelled) setResult((prev) => ({ ...prev, error: describeLoadError(e), reading: false }));
      });
    return () => { cancelled = true; };
  }, [active, deviceId, kind, reloadKey]);

  const reload = () => {
    setResult((prev) => ({ ...prev, reading: true }));
    setReloadKey((k) => k + 1);
  };

  // 存好後先換掉那一列，不等重新讀取：重讀失敗時舊資料會留在畫面上，再按編輯就會
  // 帶出改之前的內容，一儲存又寫回去。用編號找，存檔途中換了設備就找不到，不會放錯台。
  const replaceRecord = (saved) => setResult((prev) => ({
    ...prev, records: prev.records.map((r) => (r.id === saved.id ? saved : r)),
  }));

  // 新增的也先放進清單，不然重讀失敗時看不到它，會讓人再新增一次。後端由新到舊排，所以放最上面。
  // 途中換了設備就不放；清單從沒讀到過也不放，只列這一筆會像是沒有其他紀錄。
  // 清單可能已經先讀到它，所以先拿掉再放。
  const addRecord = (saved) => setResult((prev) => (
    prev.deviceId === saved.device_id && prev.loaded
      ? { ...prev, records: [saved, ...prev.records.filter((r) => r.id !== saved.id)] }
      : prev
  ));

  const markUnconfirmed = (id) => setUnconfirmedDevices((prev) => [...prev, id]);

  const unconfirmed = unconfirmedDevices.includes(deviceId);
  return {
    ...result, reload, replaceRecord, addRecord, markUnconfirmed, unconfirmed,
    // 沒有 error 代表第一次重抓還沒回來，那時還沒有「重試」可以按
    mustRetry: unconfirmed && result.error !== "",
  };
}

export default function MaintenancePage({ active, role, onCalibrationChange }) {
  const { showToast } = useToast();
  const [selectedDevice, setSelectedDevice] = useState("CH-01");
  const calibrations = useDeviceRecords(selectedDevice, "calibrations", active);
  const maintenances = useDeviceRecords(selectedDevice, "maintenances", active);
  const [showModal, setShowModal] = useState(false);
  const [modalType, setModalType] = useState("calibrations");
  const [editItem, setEditItem] = useState(null);
  const [form, setForm] = useState({});
  const [savingKey, setSavingKey] = useState(null); // 正在存的是哪一筆，沒在存就是 null
  const saving = savingKey !== null;
  const [maybeSaved, setMaybeSaved] = useState(false); // 畫面上這張表單送出過，但沒收到回應
  const [deleting, setDeleting] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState(null); // { record, type }
  const currentForm = useRef(0); // 每開一次表單就換號，晚存完的那次才認得出畫面上的已經不是自己那張

  const openForm = (type, item, values) => {
    currentForm.current += 1;
    setModalType(type);
    setEditItem(item);
    setForm(values);
    setMaybeSaved(false);
    setShowModal(true);
  };

  const openCreate = (type) => {
    const now = new Date();
    now.setSeconds(0, 0);
    now.setMinutes(Math.floor(now.getMinutes() / 5) * 5);
    const nextYear = new Date(now);
    nextYear.setFullYear(nextYear.getFullYear() + 1);
    openForm(type, null, type === "calibrations"
      ? { calibration_date: localDateStamp("-", now), next_calibration_date: localDateStamp("-", nextYear), interval_days: 365, result: "pass", notes: "", created_by: "admin" }
      : { maintenance_date: toLocalDateTimeInput(now), maintenance_type: "preventive", description: "", performed_by: "", next_maintenance_date: "" }
    );
  };

  const openEdit = (item, type) => {
    openForm(type, item, type === "calibrations"
      ? { calibration_date: toDateOnlyInput(item.calibration_date), next_calibration_date: toDateOnlyInput(item.next_calibration_date), interval_days: item.interval_days, result: item.result, notes: item.notes || "", created_by: item.created_by }
      : { maintenance_date: toLocalDateTimeInput(item.maintenance_date), maintenance_type: item.maintenance_type, description: item.description, performed_by: item.performed_by, next_maintenance_date: toDateOnlyInput(item.next_maintenance_date) }
    );
  };

  const tables = { calibrations, maintenances };
  const formTable = tables[modalType];

  const handleSave = async () => {
    // 這次的日期要排第一個，下面拿它跟下次日期比
    const requiredFields = modalType === "calibrations"
      ? [["calibration_date", "校驗日期"], ["next_calibration_date", "下次校驗日期"], ["created_by", "建立人"]]
      : [["maintenance_date", "維護日期"], ["description", "說明"], ["performed_by", "執行人員"]];
    for (const [field, label] of requiredFields) {
      if (!form[field]?.trim()) { showToast(`${label} 為必填`, "error"); return; }
    }
    // 不能用 parseInt 讀：「30天」會被讀成 30，打錯的內容就這樣存進去
    if (modalType === "calibrations" && !isPositiveInteger(form.interval_days)) {
      showToast("間隔(天)必須是大於 0 的整數", "error");
      return;
    }
    // 只比日期：維護日期帶時分，下次日期只有日期，同一天可以存
    const [dateField, dateLabel] = requiredFields[0];
    const nextDate = form[`next_${dateField}`];
    if (nextDate && nextDate < toDateOnlyInput(form[dateField])) {
      showToast(`下次${dateLabel}不能早於${dateLabel}`, "error");
      return;
    }
    // 舊資料可能帶著系統不認得的類型。後端會擋，但那是一個難看的 422，
    // 在這裡先說清楚要做什麼。
    if (modalType !== "calibrations" && !isKnownMaintenanceType(form.maintenance_type)) {
      showToast(`這筆的維護類型「${form.maintenance_type}」系統不認得，請重新選擇`, "error");
      return;
    }

    const submitted = currentForm.current;
    setSavingKey(recordKey(modalType, editItem));
    setMaybeSaved(false);
    try {
      const payload = { ...form };
      if (modalType === "calibrations") {
        payload.calibration_date = dateOnlyToApi(payload.calibration_date);
        payload.next_calibration_date = dateOnlyToApi(payload.next_calibration_date);
        payload.interval_days = Number(payload.interval_days);
      } else {
        payload.maintenance_date = localDateTimeToApi(payload.maintenance_date);
        payload.next_maintenance_date = dateOnlyToApi(payload.next_maintenance_date);
      }

      if (editItem) {
        const { data: saved } = await api.put(`/api/devices/${selectedDevice}/${modalType}/${editItem.id}`, payload);
        formTable.replaceRecord(saved);
        showToast("更新成功", "success");
      } else {
        const { data: saved } = await api.post(`/api/devices/${selectedDevice}/${modalType}`, payload);
        formTable.addRecord(saved);
        showToast("新增成功", "success");
      }
      if (submitted === currentForm.current) setShowModal(false);
      formTable.reload();
      onCalibrationChange?.();
    } catch (e) {
      // 可能已經存好，清單要重讀，不然再按編輯會帶出存檔前的內容
      if (!e.response) {
        showToast(MAYBE_SAVED, "error", 8000);
        if (submitted === currentForm.current) setMaybeSaved(true);
        formTable.markUnconfirmed(selectedDevice);
        formTable.reload();
        onCalibrationChange?.();
        return;
      }
      showToast(e.response.data?.detail || "操作失敗", "error");
    } finally {
      setSavingKey(null);
    }
  };

  // 確認視窗蓋住的就是要刪的那一列，所以刪的是哪一筆只能寫在訊息裡：
  // 兩張表都是一堆日期，離開那一列就認不出來了。
  const describeDeleteTarget = ({ record, type }) =>
    type === "calibrations"
      ? {
        title: "刪除校驗紀錄",
        lines: [`設備：${selectedDevice}`, "類型：校驗紀錄", `校驗日期：${formatDateOnly(record.calibration_date)}`],
      }
      : {
        title: "刪除維護紀錄",
        lines: [`設備：${selectedDevice}`, `類型：${maintenanceTypeLabel(record.maintenance_type)}`, `維護日期：${formatLocalDateTime(record.maintenance_date)}`],
      };

  const deleteInfo = deleteTarget ? describeDeleteTarget(deleteTarget) : null;
  const deleteTable = deleteTarget ? tables[deleteTarget.type] : null;

  const performDelete = async () => {
    if (!deleteTarget) return;
    const { record, type } = deleteTarget;
    setDeleting(true);
    try {
      await api.delete(`/api/devices/${selectedDevice}/${type}/${record.id}`);
      showToast("已刪除", "success");
    } catch (e) {
      if (e.response) {
        showToast(e.response.data?.detail || "刪除失敗", "error");
        return;
      }
      // 可能已經刪掉，那個編號會發給下一筆新增的紀錄。讀到最新清單之前要先鎖住，
      // 不然在舊的那一列再按一次，動到的是別人剛新增的那筆。
      showToast(MAYBE_DELETED, "error", 8000);
      tables[type].markUnconfirmed(selectedDevice);
    } finally {
      setDeleting(false);
    }
    // 只收掉這一筆的確認視窗：途中可能已經取消，到別台開了另一筆的
    setDeleteTarget((current) =>
      current?.type === type && current.record.id === record.id ? null : current);
    tables[type].reload();
    onCalibrationChange?.();
  };

  // 還沒存完時那一列仍是舊內容，這時重開同一筆，存完再儲存就會寫回去。
  // 沒收到回應、清單也還沒讀到最新時同理，而且不知道影響到哪一筆，所以整張表一起鎖。
  const editButton = (record, type) => (
    <LockableButton
      locked={tables[type].unconfirmed || savingKey === recordKey(type, record)}
      onClick={() => openEdit(record, type)}
      style={{ ...btnRowAction, background: C.surfaceHover }}
    >
      編輯
    </LockableButton>
  );

  const deleteButton = (record, type) => (
    <LockableButton
      locked={tables[type].unconfirmed}
      onClick={() => setDeleteTarget({ record, type })}
      style={{ ...btnRowDanger, marginLeft: 8 }}
    >
      刪除
    </LockableButton>
  );

  // 沒收到回應又還沒讀到最新清單時不能新增，不然會變成兩筆。清單從沒讀到過時也一樣：
  // 存好了也看不到那一筆，會讓人再新增一次
  const createButton = (type) => (
    <LockableButton locked={tables[type].unconfirmed || !tables[type].loaded} onClick={() => openCreate(type)} style={btnSecondary}>
      + 新增
    </LockableButton>
  );

  // 只有管理者會新增，訪客不用看到「先不能新增」
  const retryAboveTable = (table) => {
    const neverRead = role === "admin" && !table.loaded && table.error !== "";
    return (table.mustRetry || neverRead) && (
      <RetryFirstNotice neverRead={!table.mustRetry} style={{ marginBottom: 10 }} />
    );
  };

  // 視窗蓋住了清單上的原因和「重試」，視窗裡要自己帶
  const retryInDialog = (table, style) => table.mustRetry && (
    <RetryFirstNotice error={table.error} onRetry={table.reload} reading={table.reading} style={style} />
  );

  const thS = { padding: "6px 10px", textAlign: "left", color: C.textMuted, fontWeight: 600, fontSize: 11, borderBottom: `1px solid ${C.border}` };
  const tdS = { padding: "6px 10px", fontSize: 11, color: C.textPrimary, borderBottom: `1px solid ${C.surfaceHover}` };
  const sectionHeader = { display: "flex", alignItems: "center", justifyContent: "space-between", padding: "10px 0 6px" };
  const sectionTitle = { fontSize: 12, fontWeight: 700, color: C.textMuted, letterSpacing: 1 };
  const saveLocked = saving || formTable.unconfirmed;
  const modalTitle = `${editItem ? "編輯" : "新增"}${modalType === "calibrations" ? "校驗紀錄" : "維護紀錄"} — ${selectedDevice}`;

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", background: C.bg, color: C.textPrimary, overflow: "hidden" }}>
      {/* 設備切換 */}
      <div style={{ display: "flex", gap: 6, padding: "10px 16px", flexShrink: 0, borderBottom: `1px solid ${C.border}` }}>
        {DEVICE_IDS.map(id => (
          <button key={id} onClick={() => setSelectedDevice(id)} aria-current={selectedDevice === id ? "true" : undefined} style={{ padding: "4px 10px", fontSize: 12, borderRadius: 5, cursor: "pointer", background: selectedDevice === id ? C.accentDark : C.surfaceHover, border: `1px solid ${selectedDevice === id ? C.accentDark : C.border}`, color: selectedDevice === id ? C.white : C.textMuted, fontWeight: selectedDevice === id ? 700 : 400 }}>{id}</button>
        ))}
      </div>

      {/* 內容區：左右兩欄 */}
      <div style={{ flex: 1, display: "flex", gap: 0, overflow: "hidden" }}>

        {/* 左：校驗紀錄 */}
        <div style={{ flex: 1, overflowY: "auto", padding: "0 16px 16px", borderRight: `1px solid ${C.border}` }}>
          <div style={sectionHeader}>
            <span style={sectionTitle}>校驗紀錄</span>
            {role === "admin" && createButton("calibrations")}
          </div>
          {retryAboveTable(calibrations)}
          {calibrations.error && calibrations.records.length > 0 && (
            <StaleBanner error={calibrations.error} onRetry={calibrations.reload} />
          )}
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>{["校驗日期", "下次校驗日期", "間隔", "結果", ...(role === "admin" ? ["操作"] : [])].map(h => <th key={h} style={thS}>{h}</th>)}</tr>
            </thead>
            <tbody>
              {calibrations.records.length === 0 ? (
                <ListStateRow
                  colSpan={role === "admin" ? 5 : 4}
                  loading={!calibrations.loaded && !calibrations.error}
                  error={calibrations.error}
                  empty="尚無校驗紀錄"
                  onRetry={calibrations.reload}
                />
              ) : calibrations.records.map(c => (
                <tr key={c.id}>
                  <td style={tdS}>{formatDateOnly(c.calibration_date)}</td>
                  <td style={tdS}>{formatDateOnly(c.next_calibration_date)}</td>
                  <td style={tdS}>{c.interval_days}天</td>
                  <td style={tdS}>
                    <span style={{ fontSize: 10, padding: "2px 6px", borderRadius: 8, fontWeight: 700, background: c.result === "pass" ? C.successBg : C.errorBg, color: c.result === "pass" ? C.success : C.error, border: `1px solid ${c.result === "pass" ? "#2d5a3a" : "#5a2d2d"}` }}>{c.result === "pass" ? "通過" : "不通過"}</span>
                  </td>
                  {role === "admin" && (
                    <td style={tdS}>
                      <div style={rowActions}>
                        {editButton(c, "calibrations")}
                        {deleteButton(c, "calibrations")}
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* 右：維護紀錄 */}
        <div style={{ flex: 1, overflowY: "auto", padding: "0 16px 16px" }}>
          <div style={sectionHeader}>
            <span style={sectionTitle}>維護紀錄</span>
            {role === "admin" && createButton("maintenances")}
          </div>
          {retryAboveTable(maintenances)}
          {maintenances.error && maintenances.records.length > 0 && (
            <StaleBanner error={maintenances.error} onRetry={maintenances.reload} />
          )}
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>{["維護日期", "類型", "說明", "執行人員", "下次維護日期", ...(role === "admin" ? ["操作"] : [])].map(h => <th key={h} style={thS}>{h}</th>)}</tr>
            </thead>
            <tbody>
              {maintenances.records.length === 0 ? (
                <ListStateRow
                  colSpan={role === "admin" ? 6 : 5}
                  loading={!maintenances.loaded && !maintenances.error}
                  error={maintenances.error}
                  empty="尚無維護紀錄"
                  onRetry={maintenances.reload}
                />
              ) : maintenances.records.map(m => (
                <tr key={m.id}>
                  <td style={tdS}>{formatLocalDateTime(m.maintenance_date)}</td>
                  <td style={{ ...tdS, color: isKnownMaintenanceType(m.maintenance_type) ? C.textPrimary : C.warning }}>
                    {maintenanceTypeLabel(m.maintenance_type)}
                  </td>
                  <td style={{ ...tdS, maxWidth: 140, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.description}</td>
                  <td style={tdS}>{m.performed_by}</td>
                  <td style={tdS}>{formatDateOnly(m.next_maintenance_date)}</td>
                  {role === "admin" && (
                    <td style={tdS}>
                      <div style={rowActions}>
                        {editButton(m, "maintenances")}
                        {deleteButton(m, "maintenances")}
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Modal */}
      {showModal && (
        <ModalFrame
          title={modalTitle}
          zIndex={400}
          onClose={() => setShowModal(false)}
          boxStyle={{ width: "min(480px, 92vw)", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, gap: 14 }}
          bodyStyle={{ padding: "0 24px", display: "flex", flexDirection: "column", gap: 14 }}
          header={
            <div style={{ padding: "24px 24px 0", fontSize: 14, fontWeight: 700, color: C.textPrimary }}>
              {modalTitle}
            </div>
          }
          footer={
            <div style={{ padding: "0 24px 24px" }}>
              {retryInDialog(formTable, { marginBottom: 14 })}
              {maybeSaved && !formTable.mustRetry && (
                <div role="alert" style={{ color: C.warning, fontSize: 12, marginBottom: 14 }}>
                  {formTable.unconfirmed ? MAYBE_SAVED : CHECK_LIST}
                </div>
              )}
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button onClick={() => setShowModal(false)} style={{ padding: "5px 14px", fontSize: 12, borderRadius: 5, background: "transparent", border: `1px solid ${C.border}`, color: C.textMuted, cursor: "pointer" }}>取消</button>
                <button onClick={handleSave} disabled={saveLocked} style={{ padding: "5px 14px", fontSize: 12, borderRadius: 5, background: saveLocked ? C.surfaceHover : C.accentDark, border: "none", color: C.white, cursor: saveLocked ? "not-allowed" : "pointer", fontWeight: 600 }}>
                  {saving ? "儲存中..." : "儲存"}
                </button>
              </div>
            </div>
          }
        >
            {modalType === "calibrations" ? (
              <>
                <DateFieldRow label="校驗日期" value={form.calibration_date} onChange={v => setForm(f => ({ ...f, calibration_date: v }))} />
                <DateFieldRow label="下次校驗日期" value={form.next_calibration_date} onChange={v => setForm(f => ({ ...f, next_calibration_date: v }))} />
                <FieldRow label="間隔(天) *" value={form.interval_days} onChange={v => setForm(f => ({ ...f, interval_days: v }))} placeholder="365" />
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <label style={{ fontSize: 11, color: C.textMuted }}>結果</label>
                  <select value={form.result} onChange={e => setForm(f => ({ ...f, result: e.target.value }))} style={{ background: C.bg, border: `1px solid ${C.border}`, borderRadius: 5, color: C.textPrimary, padding: "5px 8px", fontSize: 12 }}>
                    <option value="pass">通過</option>
                    <option value="fail">不通過</option>
                  </select>
                </div>
                <FieldRow label="備註" value={form.notes} onChange={v => setForm(f => ({ ...f, notes: v }))} placeholder="選填" />
                <FieldRow label="建立人 *" value={form.created_by} onChange={v => setForm(f => ({ ...f, created_by: v }))} placeholder="admin" />
              </>
            ) : (
              <>
                <DateTimeFieldRow label="維護日期" value={form.maintenance_date} onChange={v => setForm(f => ({ ...f, maintenance_date: v }))} />
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <label style={{ fontSize: 11, color: C.textMuted }}>類型</label>
                  <select value={form.maintenance_type} onChange={e => setForm(f => ({ ...f, maintenance_type: e.target.value }))} style={{ background: C.bg, border: `1px solid ${C.border}`, borderRadius: 5, color: C.textPrimary, padding: "5px 8px", fontSize: 12 }}>
                    {/* 舊資料的值不在清單裡時，要讓它自己站一個選項並且不能送出。
                        沒有這一項的話下拉會自動停在第一個「預防性」，使用者只是想改說明，
                        一存檔類型就被悄悄換掉了。 */}
                    {!isKnownMaintenanceType(form.maintenance_type) && (
                      <option value={form.maintenance_type} disabled>
                        {maintenanceTypeLabel(form.maintenance_type)} — 請重新選擇
                      </option>
                    )}
                    <option value="preventive">預防性</option>
                    <option value="corrective">矯正性</option>
                    <option value="inspection">例行點檢</option>
                  </select>
                </div>
                <FieldRow label="說明 *" value={form.description} onChange={v => setForm(f => ({ ...f, description: v }))} placeholder="維護內容說明" />
                <FieldRow label="執行人員 *" value={form.performed_by} onChange={v => setForm(f => ({ ...f, performed_by: v }))} placeholder="王工程師" />
                <DateFieldRow label="下次維護日期" value={form.next_maintenance_date} onChange={v => setForm(f => ({ ...f, next_maintenance_date: v }))} optional />
              </>
            )}
        </ModalFrame>
      )}

      {deleteTarget && (
        <ConfirmModal
          title={deleteInfo.title}
          type="danger"
          confirmText={deleting ? "刪除中..." : "刪除"}
          confirmDisabled={deleting || deleteTable.unconfirmed}
          onConfirm={performDelete}
          onCancel={() => setDeleteTarget(null)}
        >
          {["刪除後這筆紀錄不會保留，此操作無法復原。", "", ...deleteInfo.lines].join("\n")}
          {/* 視窗開著時，同一張表的另一次寫入也可能沒收到回應。按鈕灰掉要說出在等什麼 */}
          {retryInDialog(deleteTable, { marginTop: 14 })}
          {deleteTable.unconfirmed && !deleteTable.mustRetry && (
            <div role="alert" style={{ color: C.warning, fontSize: 12, marginTop: 14 }}>
              剛才的操作可能已經完成了，正在重新讀取清單，讀完才能刪除
            </div>
          )}
        </ConfirmModal>
      )}
    </div>
  );
}
