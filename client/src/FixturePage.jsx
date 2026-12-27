import { useState, useEffect, useCallback, useRef, Fragment } from "react";
import api from "./api";
import { downloadOrFail } from "./utils/download";
import { describeLoadError } from "./utils/loadError";
import { FieldLoadError, ListState, ListStateRow, StaleBanner, UnknownStat } from "./components/ListState";
import { formatLocal, parseUTC, parseDateOnlyLocal } from "./utils/timezone";
import { isNonnegativeInteger } from "./utils/validation";
import { useToast } from "./components/useToast";
import ImportModal from "./components/fixture/ImportModal";
import LoanModal from "./components/fixture/LoanModal";

// 四份資料各自成敗：一份讀不到不該把另外三份一起清掉，但也不能安靜地留著舊資料，
// 所以把失敗原因一起帶回去，由呼叫點決定要標在哪一張表上。
const settle = (p) => p.then((r) => ({ data: r.data })).catch((e) => ({ error: describeLoadError(e) }));
import SetKeeperModal from "./components/fixture/SetKeeperModal";
import ReturnModal from "./components/fixture/ReturnModal";
import AddEditModal from "./components/fixture/AddEditModal";
import StocktakeModal from "./components/fixture/StocktakeModal";
import CreatePurchaseModal from "./components/fixture/CreatePurchaseModal";
import ConfirmModal from "./components/ConfirmModal";
import { inputStyle, labelStyle } from "./components/fixture/modalStyles";
import { C } from "./styles/theme";
import { thStyle, tdStyle, btnPrimary, btnSecondary, btnRowDanger, btnRowAction, rowActions, btnBare } from "./styles/common";
import { isUnlinkedKeeper } from "./utils/keeper";
import { describeStocktakeCorrection, invalidCountMessage, missingReasonMessage, stocktakeFailureHint } from "./utils/stocktakeCorrection";
import { fixtureBadgeStatus, isStocktakeCountable, matchesStatusFilter, scheduleLoanedQuantity } from "./utils/fixtureStatus";

// 治具總表欄位多，左右內距比其他表格窄，1280 寬才放得下整列。內容預設不換行：欄寬由瀏覽器
// 分配，可換行的短字串會被擠成一字一行，只有尺寸這種長度不定的欄才放行
const mainTh = { ...thStyle, padding: "8px 6px" };
const mainTd = { ...tdStyle, padding: "9px 6px", whiteSpace: "nowrap" };

function ResizableTh({ children, defaultWidth, style, onClick, ariaSort }) {
  const cleanupRef = useRef(null);

  useEffect(() => {
    return () => { cleanupRef.current?.(); };
  }, []);

  const onMouseDown = (e) => {
    if (!e.target.dataset.resize) return;
    e.preventDefault();
    const th = e.currentTarget;
    // 一開始版面由瀏覽器照內容分配，那時欄寬只是建議值。開始拖就把各欄現在的寬度釘住、
    // 改成 fixed，拖寬拖窄才跟得上滑鼠
    const heads = [...th.parentElement.children];
    const widths = heads.map((h) => h.offsetWidth);
    heads.forEach((h, i) => {
      h.style.boxSizing = "border-box";
      h.style.width = `${widths[i]}px`;
    });
    th.closest("table").style.tableLayout = "fixed";
    const startX = e.clientX;
    const startW = th.offsetWidth;
    const onMove = (me) => {
      th.style.width = `${Math.max(40, startW + me.clientX - startX)}px`;
    };
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      cleanupRef.current = null;
    };
    cleanupRef.current = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  };

  // 排序是一個動作，要用按鈕承載，鍵盤才排得動。可排序時內距要跟著移到按鈕上，
  // 整格才都按得到——留在 <th> 上的話，游標一路說可以按，實際上只有文字那一小塊有反應。
  const { padding, ...thRest } = style || {};
  return (
    <th
      style={{ ...thRest, padding: onClick ? 0 : padding, width: defaultWidth, position: "relative", overflow: "hidden" }}
      // eslint-disable-next-line no-restricted-syntax -- 這是拖曳調欄寬，不是入口；欄寬是視覺便利，不做鍵盤版本
      onMouseDown={onMouseDown}
      aria-sort={ariaSort}
    >
      {onClick ? (
        <button onClick={onClick} style={{ ...btnBare, display: "block", width: "100%", textAlign: "left", padding }}>
          {children}
        </button>
      ) : children}
      <span
        data-resize="1"
        style={{
          position: "absolute",
          right: 0,
          top: 0,
          width: 6,
          height: "100%",
          cursor: "col-resize",
          userSelect: "none",
          background: "transparent",
          zIndex: 1,
        }}
      />
    </th>
  );
}

const STATUS_COLORS = {
  ok:           { bg: C.successBgMid, color: C.success, label: "庫存足夠" },
  shortage:     { bg: C.warningBg,    color: C.warning, label: "即將不足" },
  out_of_stock: { bg: C.errorSurface,      color: C.error,   label: "缺貨" },
  loaned:       { bg: "#1a1f2d",      color: C.accent,  label: "借出中" },
  reserved:     { bg: "#1a252d",      color: C.reserved, label: "預約中" },
};

// 治具在訊息與無障礙名稱裡的稱呼。同一支治具在不同地方要叫同一個名字，
// 各處自己組會漂走。
const fixtureLabel = (f) => `${f.interface_type} — ${f.form_factor}`;

function Badge({ status }) {
  const s = STATUS_COLORS[status] || STATUS_COLORS.ok;
  return (
    <span
      style={{
        background: s.bg,
        color: s.color,
        fontSize: 11,
        padding: "2px 8px",
        borderRadius: 4,
        fontWeight: 600,
        whiteSpace: "nowrap",
      }}
    >
      {s.label}
    </span>
  );
}

export default function FixturePage({ active, role, onFixtureChanged }) {
  const { showToast } = useToast();
  const [fixtures, setFixtures] = useState([]);
  const [activeLoans, setActiveLoans] = useState([]);
  const [search, setSearch] = useState("");
  const [filterInterface, setFilterInterface] = useState("");
  const [filterStatus, setFilterStatus] = useState("");
  const [interfaceTypes, setInterfaceTypes] = useState([]);
  const [activeTab, setActiveTab] = useState("inventory");
  const [expandedFixtureId, setExpandedFixtureId] = useState(null);
  const [recordsSubTab, setRecordsSubTab] = useState("damaged");
  const [showLoanModal, setShowLoanModal] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  const [returnTarget, setReturnTarget] = useState(null);
  const [keeperTarget, setKeeperTarget] = useState(null);
  const [editTarget, setEditTarget] = useState(null); // null=關閉, false=新增, object=編輯
  const [inventoryEdits, setInventoryEdits] = useState({});
  const [loading, setLoading] = useState(false);
  // 治具總表同時吃治具與借出兩份，其中一份失敗那張表的數字就不完整
  const [loadErrors, setLoadErrors] = useState({ fixtures: "", orders: "" });
  const [purchaseOrders, setPurchaseOrders] = useState([]);
  const [showPurchaseModal, setShowPurchaseModal] = useState(false);
  const [purchasePreFill, setPurchasePreFill] = useState(null);
  const [showStocktakeModal, setShowStocktakeModal] = useState(false);
  const [invLogRefreshKey, setInvLogRefreshKey] = useState(0);
  const [deleteFixtureTarget, setDeleteFixtureTarget] = useState(null);
  const canOperate = role === "admin";
  // 手上一種治具都沒有、而且是讀取失敗造成的。有舊資料時不算，那時由總表上方的橫幅說明
  const fixturesUnreadError = fixtures.length === 0 ? loadErrors.fixtures : "";
  const [sortKey, setSortKey] = useState("interface_type");
  const [sortDir, setSortDir] = useState("asc");
  const handleSort = (key) => {
    if (sortKey === key) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else { setSortKey(key); setSortDir("asc"); }
  };
  // 不能排的欄位不給 aria-sort；能排但目前沒排在這一欄的是 "none"
  const ariaSortFor = (key) =>
    !key ? undefined
    : sortKey !== key ? "none"
    : sortDir === "asc" ? "ascending" : "descending";
  const fetchAll = useCallback(async () => {
    if (!active) return;
    setLoading(true);
    try {
      const [fixtures, loans, types, orders] = await Promise.all([
        settle(api.get("/api/fixtures/")),
        settle(api.get("/api/fixtures/loans/active")),
        settle(api.get("/api/fixtures/interface-types")),
        settle(api.get("/api/purchase-orders/")),
      ]);
      if (fixtures.data) setFixtures(fixtures.data);
      if (loans.data) setActiveLoans(loans.data);
      if (types.data) setInterfaceTypes(types.data);
      if (orders.data) setPurchaseOrders(orders.data);
      setLoadErrors({
        // 介面類型讀不到時，介面篩選會縮成只剩「全部介面」，跟「沒建過介面分類」
        // 長得一樣，所以跟著治具總表一起標
        fixtures: fixtures.error || loans.error || types.error || "",
        orders: orders.error || "",
      });
    } finally {
      setLoading(false);
    }
  }, [active]);

  const refreshAfterMutation = useCallback(
    () => Promise.all([fetchAll(), onFixtureChanged()]),
    [fetchAll, onFixtureChanged],
  );

  const handleDeleteFixture = async () => {
    try {
      await api.delete(`/api/fixtures/${deleteFixtureTarget.id}`);
      setDeleteFixtureTarget(null);
      await refreshAfterMutation();
    } catch (e) {
      showToast(e.response?.data?.detail || "刪除失敗", "error");
    }
  };

  useEffect(() => {
    fetchAll();
  }, [fetchAll]);

  // 這一格送出去就建立一筆盤點紀錄並改動庫存，跟月盤點留下的是同一種紀錄。
  // 所以填錯不能靜靜吞掉，成功也要說出動到的數字——不然人分不出剛才到底存進去沒有。
  const submitInventory = async (f) => {
    const val = inventoryEdits[f.id];
    if (val === undefined || val === "") return;
    if (!isNonnegativeInteger(val)) {
      showToast("快速盤點的實際數量請填 0 或正整數", "error");
      return;
    }
    const num = Number(val);
    // f 是送出前那一份，所以「現有」講的是盤點前的數字，不會被下面的重新整理蓋掉
    const before = f.total_quantity;
    try {
      await api.post(`/api/fixtures/${f.id}/inventory?actual_quantity=${num}`);
      await refreshAfterMutation();
      showToast(`${fixtureLabel(f)} 已盤點：現有 ${before} → 實際 ${num}`, "success");
    } catch (e) {
      const msg = e.response?.data?.detail || "盤點失敗";
      showToast(msg, "error");
    } finally {
      setInventoryEdits((prev) => { const n = { ...prev }; delete n[f.id]; return n; });
    }
  };

  const filtered = fixtures.filter((f) => {
    if (filterInterface && f.interface_type !== filterInterface) return false;
    if (filterStatus && !matchesStatusFilter(f, filterStatus)) return false;
    if (search) {
      const q = search.toLowerCase();
      return (
        f.interface_type.toLowerCase().includes(q) ||
        f.form_factor.toLowerCase().includes(q)
      );
    }
    return true;
  });

  const sorted = [...filtered].sort((a, b) => {
    let va = a[sortKey] ?? "";
    let vb = b[sortKey] ?? "";
    if (typeof va === "number" || typeof vb === "number") {
      va = va ?? 0; vb = vb ?? 0;
      return sortDir === "asc" ? va - vb : vb - va;
    }
    va = String(va).toLowerCase(); vb = String(vb).toLowerCase();
    return sortDir === "asc" ? va.localeCompare(vb) : vb.localeCompare(va);
  });

  const tabStyle = (t) => ({
    padding: "6px 16px",
    borderRadius: 6,
    cursor: "pointer",
    fontSize: 13,
    fontWeight: activeTab === t ? 600 : 400,
    background: activeTab === t ? C.surfaceHover : "transparent",
    color: activeTab === t ? C.textPrimary : C.textMuted,
    border: `1px solid ${activeTab === t ? C.border : "transparent"}`,
  });

  return (
    <div
      style={{
        padding: "20px 24px",
        height: "100%",
        overflowY: "auto",
        backgroundColor: C.bg,
        fontFamily: "system-ui, -apple-system, sans-serif",
      }}
    >
      <div style={{ marginBottom: 12 }}>
        <div style={{ fontSize: 18, fontWeight: 700, color: C.textPrimary }}>治具管理</div>
        <div style={{ fontSize: 12, color: C.textMuted, marginTop: 2 }}>
          {fixturesUnreadError
            ? <UnknownStat label="治具種類數" error={fixturesUnreadError} />
            : `共 ${fixtures.length} 種治具`}
        </div>
      </div>

      <div style={{ display: "flex", gap: 8, marginBottom: 14, alignItems: "center" }}>
        <button
          style={tabStyle("inventory")}
          onClick={() => setActiveTab("inventory")}
          aria-current={activeTab === "inventory" ? "true" : undefined}
        >
          治具總表
        </button>
        {canOperate && (
          <button style={tabStyle("records")} onClick={() => setActiveTab("records")} aria-current={activeTab === "records" ? "true" : undefined}>
            記錄
          </button>
        )}
        <div style={{ flex: 1 }} />
        {canOperate && (
          <>
            <select
              defaultValue=""
              onChange={(e) => {
                if (e.target.value === "export") {
                  downloadOrFail("/api/fixtures/export", "fixtures_export.xlsx",
                    (msg) => showToast(msg, "error"));
                } else if (e.target.value === "import") {
                  setShowImportModal(true);
                }
                e.target.value = "";
              }}
              style={{
                padding: "5px 10px",
                borderRadius: 6,
                background: C.surface,
                color: C.textMuted,
                border: `1px solid ${C.border}`,
                cursor: "pointer",
                fontSize: 12,
              }}
            >
              <option value="" disabled>Excel 操作</option>
              <option value="export">匯出 Excel</option>
              <option value="import">匯入 Excel</option>
            </select>
            <button
              onClick={() => setEditTarget(false)}
              style={btnSecondary}
            >
              + 新增治具
            </button>
            <button
              onClick={() => setShowLoanModal(true)}
              style={btnPrimary}
            >
              + 借出登記
            </button>
          </>
        )}
      </div>

      {activeTab === "inventory" && (
        <>
          <div style={{ display: "flex", gap: 8, marginBottom: 12, alignItems: "center" }}>
            <input
              placeholder="搜尋治具..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              style={{
                flex: 1,
                padding: "7px 12px",
                borderRadius: 6,
                border: `1px solid ${C.border}`,
                background: C.surface,
                color: C.textPrimary,
                fontSize: 13,
              }}
            />
            {canOperate && (
              <button
                onClick={() => setShowStocktakeModal(true)}
                style={{
                  padding: "7px 12px",
                  borderRadius: 6,
                  border: `1px solid ${C.border}`,
                  background: "#1a3828",
                  color: C.success,
                  cursor: "pointer",
                  fontSize: 12,
                  fontWeight: 600,
                  whiteSpace: "nowrap",
                }}
              >
                📋 開始月盤點
              </button>
            )}
            <select
              value={filterInterface}
              onChange={(e) => setFilterInterface(e.target.value)}
              style={{
                padding: "7px 10px",
                borderRadius: 6,
                border: `1px solid ${C.border}`,
                background: C.surface,
                color: C.textPrimary,
                fontSize: 13,
              }}
            >
              <option value="">全部介面</option>
              {interfaceTypes.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
            <select
              value={filterStatus}
              onChange={(e) => setFilterStatus(e.target.value)}
              style={{
                padding: "7px 10px",
                borderRadius: 6,
                border: `1px solid ${C.border}`,
                background: C.surface,
                color: C.textPrimary,
                fontSize: 13,
              }}
            >
              <option value="">全部狀態</option>
              <option value="ok">庫存足夠</option>
              <option value="shortage">即將不足</option>
              <option value="out_of_stock">缺貨</option>
              <option value="loaned">借出中</option>
            </select>
          </div>
          {loadErrors.fixtures && fixtures.length > 0 && (
            <StaleBanner error={loadErrors.fixtures} onRetry={fetchAll} />
          )}
          <div
            style={{
              background: C.surface,
              border: `1px solid ${C.border}`,
              borderRadius: 8,
              overflowX: "auto",
            }}
          >
            <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 900 }}>
              <thead>
                <tr style={{ background: C.surfaceHover }}>
                  {[
                    // 欄寬讓瀏覽器照內容分配，這裡的 width 只是空間夠時的建議值。不要改回
                    // tableLayout: "fixed"：沒給寬度的數字欄會被右邊的寬欄擠到剩半個字。
                    { label: "介面", key: "interface_type", width: 84 },
                    { label: "型態", key: "form_factor", width: 96 },
                    { label: "尺寸", key: "size", width: 100 },
                    { label: "現有", key: "total_quantity" },
                    // 借出那格是展開明細的入口，裡面要放得下「明細」兩個字，比別欄寬一點
                    { label: "借出", key: "loaned_quantity", width: 92 },
                    { label: "預約", key: "reserved_quantity" },
                    { label: "可借", key: "available_quantity" },
                    { label: "缺貨", key: "shortage" },
                    // 放得下「庫存足夠」那顆標籤
                    { label: "狀態", key: null, width: 84 },
                    { label: "使用率", key: "usage_frequency" },
                    { label: "汰換", key: "estimated_replacement_date" },
                    { label: "保管人", key: "keeper_name", width: 88 },
                    // 輸入框加「確認」鈕要並排放得下
                    { label: "快速盤點", key: null, width: 148 },
                  ].map(({ label, key, width }) => (
                    <ResizableTh
                      key={label}
                      defaultWidth={width}
                      style={{ ...mainTh, userSelect: "none" }}
                      onClick={key ? () => handleSort(key) : undefined}
                      ariaSort={ariaSortFor(key)}
                    >
                      {label}
                      {/* 方向已經由 aria-sort 講清楚了，這個箭頭只服務眼睛 */}
                      {key && sortKey === key && (
                        <span aria-hidden="true" style={{ marginLeft: 3, fontSize: 9 }}>
                          {sortDir === "asc" ? "↑" : "↓"}
                        </span>
                      )}
                    </ResizableTh>
                  ))}
                  {/* 缺貨時會多出「採購」，四顆要排得成一列：rowActions 不換行，欄寬由按鈕撐開 */}
                  {canOperate && <ResizableTh defaultWidth={250} style={mainTh}>操作</ResizableTh>}
                </tr>
              </thead>
              <tbody>
                {loading || sorted.length === 0 ? (
                  <ListStateRow
                    colSpan={canOperate ? 14 : 13}
                    loading={loading}
                    error={fixturesUnreadError}
                    empty="無符合資料"
                    onRetry={fetchAll}
                  />
                ) : (
                  sorted.map((f) => {
                    const editVal = inventoryEdits[f.id];
                    const parsedVal = parseInt(editVal);
                    const isDiff = editVal !== undefined && editVal !== "" &&
                      !isNaN(parsedVal) && parsedVal !== f.total_quantity;
                    const isExpanded = expandedFixtureId === f.id;
                    // 只列手動借出：排程的預約與借出由排程取消或結案時釋放，在這裡按「歸還」
                    // 會讓排程詳情還顯示著預約、測試開始時卻已經沒有預約可以轉成借出。
                    const fixtureLoans = isExpanded
                      ? activeLoans.filter((l) => l.fixture_id === f.id && l.schedule_id == null)
                      : [];
                    const scheduleLoaned = isExpanded ? scheduleLoanedQuantity(activeLoans, f.id) : 0;
                    // 表頭與空狀態的 colSpan 共用這份，欄位增減時不會有一邊忘了改
                    const loanDetailCols = canOperate
                      ? ["借用人", "專案", "數量", "借出日", "到期日", "操作"]
                      : ["借用人", "專案", "數量", "借出日", "到期日"];
                    const keeperUnlinked = isUnlinkedKeeper(f);
                    // 一個字串同時給 aria-label 和 title：滑鼠提示和螢幕閱讀器唸出來的
                    // 應該是同一句，兩份會各自漂走。測試也是靠這個名稱定位那顆按鈕。
                    // 不把「歸還」寫進名稱：這個數字含排程借出，而明細只列手動借出，
                    // 全是排程時打開會沒有半筆可還，名稱先承諾了就變成騙人。
                    const loansLabel = isExpanded
                      ? "收合借用明細"
                      : `借出 ${f.loaned_quantity} 個，查看借用明細`;
                    return (
                    <Fragment key={f.id}>
                    <tr
                      style={{ transition: "background .1s" }}
                      onMouseEnter={(e) =>
                        (e.currentTarget.style.background = C.surface)
                      }
                      onMouseLeave={(e) =>
                        (e.currentTarget.style.background = "transparent")
                      }
                    >
                      <td style={{ ...mainTd, color: C.accent }}>
                        {f.interface_type}
                      </td>
                      <td style={mainTd}>{f.form_factor}</td>
                      <td style={{ ...mainTd, color: C.textMuted, whiteSpace: "normal" }}>
                        {f.size || "—"}
                      </td>
                      <td style={mainTd}>{f.total_quantity}</td>
                      {/* 借出明細與「歸還」的唯一入口。以前是可點的數字加一個 9px 三角形，
                          得先猜到數字能點才找得到歸還。改成真的按鈕：有文字、能聚焦、
                          Enter／Space 直接生效（原生按鈕自帶），展開狀態走 aria-expanded。 */}
                      <td style={{ ...mainTd, color: f.loaned_quantity > 0 ? C.warning : C.textMuted }}>
                        {f.loaned_quantity > 0 ? (
                          <button
                            onClick={() => setExpandedFixtureId(isExpanded ? null : f.id)}
                            aria-expanded={isExpanded}
                            aria-controls={`fixture-loans-${f.id}`}
                            aria-label={loansLabel}
                            title={loansLabel}
                            style={{
                              ...btnRowAction,
                              display: "inline-flex", alignItems: "center", gap: 4,
                              color: "inherit", font: "inherit", cursor: "pointer",
                            }}
                          >
                            <span>{f.loaned_quantity}</span>
                            <span style={{ fontSize: 11 }}>{isExpanded ? "收合" : "明細"}</span>
                            <span aria-hidden="true" style={{ fontSize: 9, color: C.textMuted }}>
                              {isExpanded ? "▲" : "▼"}
                            </span>
                          </button>
                        ) : f.loaned_quantity}
                      </td>
                      <td
                        style={{
                          ...mainTd,
                          color: f.reserved_quantity > 0 ? C.reserved : C.textMuted,
                        }}
                      >
                        {f.reserved_quantity}
                      </td>
                      <td
                        style={{
                          ...mainTd,
                          color: f.available_quantity > 0 ? C.success : C.error,
                          fontWeight: 600,
                        }}
                      >
                        {f.available_quantity}
                      </td>
                      <td
                        style={{
                          ...mainTd,
                          color: f.shortage > 0 ? C.error : C.textMuted,
                        }}
                      >
                        {f.shortage || "—"}
                      </td>
                      <td style={mainTd}>
                        <Badge status={fixtureBadgeStatus(f)} />
                      </td>
                      <td style={{ ...mainTd, color: C.textMuted }}>
                        {["", "每天", "週", "月", "季", "年"][
                          f.usage_frequency
                        ] || "—"}
                      </td>
                      <td style={mainTd}>
                        {(() => {
                          if (!f.estimated_replacement_date) return <span style={{ color: C.textMuted }}>—</span>;
                          const today = new Date();
                          today.setHours(0, 0, 0, 0);
                          const due = parseDateOnlyLocal(f.estimated_replacement_date);
                          if (!due || Number.isNaN(due.getTime())) {
                            return <span style={{ color: C.textMuted }}>{f.estimated_replacement_date}</span>;
                          }
                          const daysLeft = Math.ceil((due - today) / 86400000);
                          const color = daysLeft < 0 ? C.error : daysLeft <= 30 ? C.warning : C.textMuted;
                          return <span style={{ color, fontWeight: daysLeft <= 30 ? 600 : 400 }}>{f.estimated_replacement_date}</span>;
                        })()}
                      </td>
                      <td style={{ ...mainTd, color: keeperUnlinked ? C.warning : f.keeper_name ? C.accent : C.textMuted }}>
                        {f.keeper_name || "未設定"}
                        {keeperUnlinked && (
                          <span style={{ display: "block", fontSize: 11 }} title="這個名字沒有連到系統裡的人員，開啟「保管人」可以連起來">
                            （未連結人員）
                          </span>
                        )}
                      </td>
                      <td style={mainTd}>
                        {!canOperate ? (
                          <span style={{ color: C.textMuted }}>{f.total_quantity}</span>
                        ) : !isStocktakeCountable(f) ? (
                          // 跟月盤點同一條規則：有東西在外，現場數不到完整數量。後端也會擋，
                          // 這裡先把原因寫出來，不讓人填完送出才被拒絕。
                          <span style={{ fontSize: 11, color: C.textMuted, lineHeight: 1.4 }}>
                            有借出或預約，<br />歸還後再盤
                          </span>
                        ) : (
                          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                            <input
                              type="number"
                              min={0}
                              value={editVal ?? ""}
                              placeholder={String(f.total_quantity)}
                              onChange={(e) =>
                                setInventoryEdits((prev) => ({ ...prev, [f.id]: e.target.value }))
                              }
                              onKeyDown={(e) => e.key === "Enter" && submitInventory(f)}
                              aria-label={`${fixtureLabel(f)} 的盤點實際數量`}
                              style={{
                                width: 60,
                                padding: "3px 6px",
                                borderRadius: 4,
                                border: `1px solid ${isDiff ? C.error : C.border}`,
                                background: C.bg,
                                color: isDiff ? C.error : C.textPrimary,
                                fontSize: 12,
                              }}
                            />
                            {editVal !== undefined && editVal !== "" && (
                              <button
                                onClick={() => submitInventory(f)}
                                aria-label={`送出 ${fixtureLabel(f)} 的盤點`}
                                style={{
                                  ...btnRowAction,
                                  border: `1px solid ${C.successDark}`,
                                  background: C.successDark,
                                  color: C.white,
                                }}
                              >
                                確認
                              </button>
                            )}
                          </div>
                        )}
                      </td>
                      {canOperate && (
                        <td style={mainTd}>
                          <div style={rowActions}>
                            <button
                              onClick={() => setEditTarget(f)}
                              style={{ ...btnRowAction, border: `1px solid ${C.accent}44`, color: C.accent }}
                            >
                              編輯
                            </button>
                            <button
                              onClick={() => setKeeperTarget(f)}
                              style={btnRowAction}
                            >
                              保管人
                            </button>
                            {f.available_quantity === 0 && (
                              <button
                                onClick={() => { setPurchasePreFill(f); setShowPurchaseModal(true); }}
                                style={{ ...btnRowAction, border: `1px solid ${C.warning}`, color: C.warning }}
                              >
                                採購
                              </button>
                            )}
                            <button
                              onClick={() => setDeleteFixtureTarget(f)}
                              style={{ ...btnRowDanger, marginLeft: 8 }}
                            >
                              刪除
                            </button>
                          </div>
                        </td>
                      )}
                    </tr>
                    {isExpanded && (
                      <tr key={`${f.id}-loans`} id={`fixture-loans-${f.id}`}>
                        <td colSpan={canOperate ? 14 : 13} style={{ padding: 0, background: C.surfaceAlt, borderBottom: `1px solid ${C.border}` }}>
                          <div style={{ padding: "8px 16px 12px 32px" }}>
                            <table style={{ width: "100%", borderCollapse: "collapse" }}>
                              <thead>
                                <tr>
                                  {loanDetailCols.map((h) => (
                                    <th key={h} style={{ ...thStyle, fontSize: 11 }}>{h}</th>
                                  ))}
                                </tr>
                              </thead>
                              <tbody>
                                {fixtureLoans.length === 0 ? (
                                  // 借出數量含排程已開始的那些，所以這個入口可能開得起來卻沒有
                                  // 手動借出可列。空白一片會讓人以為明細壞了，要寫出東西在哪。
                                  <ListStateRow
                                    colSpan={loanDetailCols.length}
                                    empty="這支治具目前只有排程借用中，請到排程頁面處理"
                                  />
                                ) : (() => {
                                  const now = new Date();
                                  return fixtureLoans.map((loan) => {
                                  const dueDate = loan.due_date ? parseUTC(loan.due_date) : null;
                                  const isOverdue = Boolean(dueDate) && !Number.isNaN(dueDate.getTime()) && dueDate < now;
                                  const overdueDays = isOverdue ? Math.floor((now - dueDate) / 86400000) : 0;
                                  return (
                                    <tr key={loan.id}>
                                      <td style={{ ...tdStyle, fontSize: 12, color: isOverdue ? C.error : C.textPrimary, fontWeight: isOverdue ? 600 : 400 }}>{loan.borrower_name}</td>
                                      <td style={{ ...tdStyle, fontSize: 12, color: C.textMuted }}>{loan.project_name || "—"}</td>
                                      <td style={{ ...tdStyle, fontSize: 12 }}>{loan.quantity}</td>
                                      <td style={{ ...tdStyle, fontSize: 12, color: C.textMuted }}>{loan.loan_date ? formatLocal(loan.loan_date, "date") : "—"}</td>
                                      <td style={{ ...tdStyle, fontSize: 12, color: isOverdue ? C.error : C.textMuted }}>
                                        {loan.due_date ? formatLocal(loan.due_date, "date") : "—"}
                                        {isOverdue && <span style={{ marginLeft: 4, fontSize: 10 }}>逾期{overdueDays > 0 ? ` ${overdueDays}天` : ""}</span>}
                                      </td>
                                      {canOperate && (
                                        <td style={{ ...tdStyle, fontSize: 12 }}>
                                          <button
                                            onClick={() => setReturnTarget(loan)}
                                            style={{ ...btnRowAction, border: `1px solid ${C.success}44`, color: C.success }}
                                          >
                                            歸還
                                          </button>
                                        </td>
                                      )}
                                    </tr>
                                  );
                                  });
                                })()}
                                {fixtureLoans.length > 0 && scheduleLoaned > 0 && (
                                  <tr>
                                    <td colSpan={loanDetailCols.length} style={{ ...tdStyle, fontSize: 12, color: C.textMuted }}>
                                      另有 {scheduleLoaned} 件是排程借用中，請到排程頁面查看
                                    </td>
                                  </tr>
                                )}
                              </tbody>
                            </table>
                          </div>
                        </td>
                      </tr>
                    )}
                    </Fragment>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </>
      )}

      {activeTab === "records" && (
        <div>
          <div style={{ display: "flex", gap: 6, marginBottom: 12 }}>
            {[["damaged", "損壞／遺失"], ["inv_log", "盤點紀錄"]].map(([key, label]) => (
              <button key={key} onClick={() => setRecordsSubTab(key)} aria-current={recordsSubTab === key ? "true" : undefined} style={{ padding: "5px 14px", fontSize: 12, borderRadius: 6, cursor: "pointer", background: recordsSubTab === key ? C.surfaceHover : "transparent", color: recordsSubTab === key ? C.textPrimary : C.textMuted, border: `1px solid ${recordsSubTab === key ? C.border : "transparent"}` }}>
                {label}
              </button>
            ))}
          </div>
          {recordsSubTab === "damaged" && <DamagedList />}
          {recordsSubTab === "inv_log" && <InventoryLogTab refreshKey={invLogRefreshKey} allFixtures={fixtures} fixturesError={fixturesUnreadError} onRetryFixtures={fetchAll} onChanged={refreshAfterMutation} />}
          <div style={{ marginTop: 24, borderTop: `1px solid ${C.border}`, paddingTop: 16 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: C.textMuted, marginBottom: 12, letterSpacing: "0.03em" }}>採購清單</div>
            <PurchaseTab
              orders={purchaseOrders}
              fixtures={fixtures}
              canOperate={canOperate}
              role={role}
              listLoading={loading}
              loadError={loadErrors.orders}
              onRetry={fetchAll}
              onRefresh={refreshAfterMutation}
              onNew={() => { setPurchasePreFill(null); setShowPurchaseModal(true); }}
            />
          </div>
        </div>
      )}

      {showImportModal && (
        <ImportModal
          onClose={() => setShowImportModal(false)}
          onSuccess={refreshAfterMutation}
        />
      )}
      {editTarget !== null && (
        <AddEditModal
          fixture={editTarget || null}
          onClose={() => setEditTarget(null)}
          onSuccess={refreshAfterMutation}
        />
      )}
      {showLoanModal && (
        <LoanModal
          fixtures={fixtures}
          fixturesError={fixturesUnreadError}
          onRetryFixtures={fetchAll}
          onClose={() => setShowLoanModal(false)}
          onSubmit={() => {
            setShowLoanModal(false);
            refreshAfterMutation();
          }}
        />
      )}
      {returnTarget && (
        <ReturnModal
          loan={returnTarget}
          onClose={() => setReturnTarget(null)}
          onSubmit={() => {
            setReturnTarget(null);
            refreshAfterMutation();
          }}
        />
      )}
      {keeperTarget && (
        <SetKeeperModal
          fixture={keeperTarget}
          onClose={() => setKeeperTarget(null)}
          onSubmit={() => {
            setKeeperTarget(null);
            refreshAfterMutation();
          }}
        />
      )}
      {showPurchaseModal && (
        <CreatePurchaseModal
          fixtures={fixtures}
          fixturesError={fixturesUnreadError}
          onRetryFixtures={fetchAll}
          preFill={purchasePreFill}
          onClose={() => { setShowPurchaseModal(false); setPurchasePreFill(null); }}
          onSubmit={() => {
            setShowPurchaseModal(false);
            setPurchasePreFill(null);
            refreshAfterMutation();
          }}
        />
      )}
      {showStocktakeModal && (
        <StocktakeModal
          fixtures={fixtures}
          fixturesLoading={loading}
          fixturesError={fixturesUnreadError}
          onRetryFixtures={fetchAll}
          onClose={() => setShowStocktakeModal(false)}
          onComplete={() => {
            setShowStocktakeModal(false);
            refreshAfterMutation();
            setInvLogRefreshKey((k) => k + 1);
          }}
          onFailed={refreshAfterMutation}
        />
      )}
      {deleteFixtureTarget && (
        <ConfirmModal
          title="刪除治具"
          message={`確定刪除「${deleteFixtureTarget.interface_type} — ${deleteFixtureTarget.form_factor}」？`}
          type="danger"
          confirmText="刪除"
          onConfirm={handleDeleteFixture}
          onCancel={() => setDeleteFixtureTarget(null)}
        />
      )}
    </div>
  );
}


// ── 損壞／遺失 tab ───────────────────────────────────────────
const CONDITION_LABEL = {
  damaged: { label: "損壞", color: C.warning },
  lost: { label: "遺失", color: C.error },
};

function DamagedList() {
  const [loadError, setLoadError] = useState("");
  const [loans, setLoans] = useState([]);
  const [loading, setLoading] = useState(true);

  // 回傳取消函式讓 effect 當 cleanup 用：卸載後或下一次重抓開始後，
  // 前一發的回應不該再寫回畫面
  const fetchDamaged = useCallback(() => {
    let cancelled = false;
    api
      .get("/api/fixtures/loans/damaged")
      .then((r) => { if (!cancelled) { setLoans(r.data); setLoadError(""); } })
      .catch((e) => { if (!cancelled) setLoadError(describeLoadError(e)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => fetchDamaged(), [fetchDamaged]);

  return (
    <div
      style={{
        background: C.surface,
        border: `1px solid ${C.border}`,
        borderRadius: 8,
        overflow: "hidden",
      }}
    >
      <table style={{ width: "100%", borderCollapse: "collapse" }}>
        <thead>
          <tr style={{ background: C.surfaceHover }}>
            <th style={thStyle}>治具</th>
            <th style={thStyle}>借用人</th>
            <th style={thStyle}>綁定設備</th>
            <th style={thStyle}>專案</th>
            <th style={thStyle}>數量</th>
            <th style={thStyle}>歸還日</th>
            <th style={thStyle}>狀態</th>
            <th style={thStyle}>備註</th>
          </tr>
        </thead>
        <tbody>
          {loading || loans.length === 0 ? (
            <ListStateRow
              colSpan={8}
              loading={loading}
              error={loadError}
              empty="目前無損壞或遺失紀錄"
              // 載入狀態在這裡開，不能放進 fetchDamaged：這支的 effect 沒有外部依賴，
              // setLoading 進去會被 react-hooks/set-state-in-effect 擋下來
              // （下面 InventoryLogTab 的 deps 有 refreshKey，才放得進去）
              onRetry={() => { setLoading(true); fetchDamaged(); }}
            />
          ) : (
            loans.map((loan) => {
              const cond = CONDITION_LABEL[loan.status] || { label: loan.status, color: C.textMuted };
              return (
                <tr key={loan.id}>
                  <td style={tdStyle}>
                    {loan.fixture_interface} — {loan.fixture_form_factor}
                  </td>
                  <td style={tdStyle}>{loan.borrower_name}</td>
                  <td style={{ ...tdStyle, color: C.textMuted }}>{loan.device_id || "—"}</td>
                  <td style={{ ...tdStyle, color: C.textMuted }}>{loan.project_name || "—"}</td>
                  <td style={{ ...tdStyle, fontWeight: 600 }}>{loan.quantity}</td>
                  <td style={{ ...tdStyle, color: C.textMuted }}>
                    {loan.return_date
                      ? formatLocal(loan.return_date, "date")
                      : "—"}
                  </td>
                  <td style={tdStyle}>
                    <span
                      style={{
                        background: cond.color + "22",
                        color: cond.color,
                        borderRadius: 4,
                        padding: "2px 8px",
                        fontSize: 11,
                        fontWeight: 600,
                      }}
                    >
                      {cond.label}
                    </span>
                  </td>
                  <td style={{ ...tdStyle, color: C.textMuted, fontSize: 12 }}>
                    {loan.keeper_note || "—"}
                  </td>
                </tr>
              );
            })
          )}
        </tbody>
      </table>
    </div>
  );
}

// ── 盤點紀錄 tab ────────────────────────────────────────────
const batchInputStyle = { width: 80, padding: "5px 8px", borderRadius: 4, border: `1px solid ${C.border}`, background: C.bg, color: C.textPrimary, fontSize: 13, textAlign: "center" };
const batchSelectStyle = { padding: "5px 8px", borderRadius: 4, border: `1px solid ${C.border}`, background: C.bg, color: C.textPrimary, fontSize: 13, width: "100%" };
const reasonInputStyle = { ...batchSelectStyle, boxSizing: "border-box", minWidth: 180 };

const logLabel = (log) => `${log.fixture_interface} ${log.fixture_form_factor}`;

/** 這筆盤點被改過幾次、每次怎麼改的；沒改過就不佔位置。 */
function InventoryLogEdits({ edits }) {
  return edits.map((e) => (
    <div key={e.id} style={{ fontSize: 11, color: C.textMuted, marginTop: 3, wordBreak: "break-word" }}>
      {e.old_quantity} → {e.new_quantity}・{e.edited_by || "-"}・{formatLocal(e.edited_at, "datetime")}・原因：{e.reason}
    </div>
  ));
}

/** rows 一定要給整批：篩選（isShown）只決定看得到哪幾列，編輯與儲存都以整批為準，不然被篩掉的變更會漏存。 */
function BatchTable({ rows, isShown, setLogs, allFixtures, fixturesError, onRetryFixtures, onChanged }) {
  const { showToast } = useToast();
  const [editMode, setEditMode] = useState(false);
  const [drafts, setDrafts] = useState({});
  const [deleted, setDeleted] = useState(new Set());
  const [reasons, setReasons] = useState({});
  const [newRows, setNewRows] = useState([]);
  const [saving, setSaving] = useState(false);

  const isInvalidDraft = (r) => !deleted.has(r.id) && !isNonnegativeInteger(drafts[r.id]);
  const isCorrected = (r) => !deleted.has(r.id) && Number(drafts[r.id]) !== r.counted_quantity;
  const reasonOf = (r) => (reasons[r.id] ?? "").trim();

  const enterEdit = () => {
    const init = {};
    rows.forEach((r) => { init[r.id] = String(r.counted_quantity); });
    setDrafts(init);
    setEditMode(true);
  };

  // 填過的修改原因要清掉，不然會直接被當成刪除原因存進去
  const markDeleted = (id) => {
    setDeleted((p) => new Set([...p, id]));
    setReasons((p) => ({ ...p, [id]: "" }));
  };

  // 取消與存好都走這裡，上一次填的原因才不會留到下一次
  const exitEdit = () => {
    setEditMode(false);
    setDrafts({});
    setDeleted(new Set());
    setReasons({});
    setNewRows([]);
  };

  const addNewRow = () => {
    setNewRows((p) => [...p, { _key: Date.now(), fixture_id: "", qty: "" }]);
  };

  const handleSaveAll = async () => {
    // 沒選治具的那一筆不能默默丟掉，不然畫面說「已更新」，人會以為那筆也存進去了。
    // 選好之後治具被別人刪掉的，選單會變回沒選，一樣算沒選
    const added = newRows.map((nr, i) => ({
      no: i + 1,
      qty: nr.qty,
      fixture: allFixtures.find((f) => f.id === Number(nr.fixture_id)),
    }));
    const unpicked = added.filter((a) => !a.fixture);
    if (unpicked.length > 0) {
      showToast(`新增的第 ${unpicked.map((a) => a.no).join("、")} 筆還沒選治具`, "error", 8000);
      return;
    }
    const invalidLabels = [
      ...rows.filter(isInvalidDraft).map(logLabel),
      ...added
        .filter((a) => !isNonnegativeInteger(a.qty))
        .map((a) => `${a.fixture.interface_type} ${a.fixture.form_factor}`),
    ];
    if (invalidLabels.length > 0) {
      showToast(invalidCountMessage(invalidLabels), "error", 8000);
      return;
    }
    const withoutReason = rows.filter((r) => (deleted.has(r.id) || isCorrected(r)) && !reasonOf(r));
    if (withoutReason.length > 0) {
      showToast(missingReasonMessage(withoutReason.map(logLabel)), "error", 8000);
      return;
    }
    setSaving(true);
    try {
      // 修改、刪除、新增一起送：有一筆不行就全部不存，編輯中的內容留著，修正後再按一次就好
      const { data } = await api.post("/api/fixtures/inventory-logs/batch", {
        corrections: rows
          .filter(isCorrected)
          .map((r) => ({ log_id: r.id, fixture_id: r.fixture_id, actual_quantity: Number(drafts[r.id]), reason: reasonOf(r) })),
        deletions: rows
          .filter((r) => deleted.has(r.id))
          .map((r) => ({ log_id: r.id, fixture_id: r.fixture_id, reason: reasonOf(r) })),
        counts: added.map((a) => ({ fixture_id: a.fixture.id, actual_quantity: Number(a.qty) })),
      });
      const corrected = new Map(data.corrected.map((c) => [c.id, c]));
      const corrections = rows.filter((r) => corrected.has(r.id)).map((r) =>
        describeStocktakeCorrection(logLabel(r), corrected.get(r.id))
      ).join("；");

      setLogs((prev) => [
        ...prev.filter((l) => !deleted.has(l.id)).map((l) => {
          const result = corrected.get(l.id);
          return result ? { ...l, counted_quantity: result.counted_quantity, difference: result.difference, edits: result.edits } : l;
        }),
        ...data.created,
      ]);

      exitEdit();
      await onChanged();
      // 有更正時多留幾秒，不然庫存變化還沒讀完就消失了
      if (corrections) showToast("已更新", "success", 8000, corrections);
      else showToast("已更新", "success");
    } catch (e) {
      showToast(e.response?.data?.detail || "更新失敗", "error", 8000, stocktakeFailureHint(e));
      // 途中被借走的治具，「新增一筆」的選單要跟著變成不能選
      await onChanged();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <div style={{ padding: "8px 14px", display: "flex", justifyContent: "flex-end", gap: 8, borderBottom: `1px solid ${C.surfaceHover}` }}>
        {editMode ? (
          <>
            <button onClick={addNewRow} style={{ padding: "5px 14px", borderRadius: 5, border: `1px solid ${C.successDark}`, background: "transparent", color: C.success, fontSize: 12, cursor: "pointer" }}>＋ 新增一筆</button>
            <button onClick={exitEdit} disabled={saving} style={{ padding: "5px 14px", borderRadius: 5, border: `1px solid ${C.border}`, background: "transparent", color: C.textMuted, fontSize: 12, cursor: "pointer" }}>取消</button>
            <button onClick={handleSaveAll} disabled={saving} style={{ padding: "5px 14px", borderRadius: 5, border: "none", background: C.successDark, color: C.white, fontSize: 12, cursor: saving ? "not-allowed" : "pointer", opacity: saving ? 0.7 : 1 }}>{saving ? "儲存中..." : "儲存"}</button>
          </>
        ) : (
          <button onClick={enterEdit} style={{ padding: "5px 14px", borderRadius: 5, border: `1px solid ${C.border}`, background: "transparent", color: C.textPrimary, fontSize: 12, cursor: "pointer" }}>編輯</button>
        )}
      </div>
      <div style={{ overflowX: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead>
            <tr>
              <th style={thStyle}>治具</th>
              <th style={thStyle}>盤點前</th>
              <th style={thStyle}>盤點後</th>
              <th style={thStyle}>差異</th>
              <th style={thStyle}>盤點人</th>
              {editMode && <th style={thStyle}>原因（有改或刪除必填）</th>}
              {editMode && <th style={thStyle}></th>}
            </tr>
          </thead>
          <tbody>
            {rows.filter(isShown).map((log) => {
              const draftVal = drafts[log.id];
              // 要刪的列留在畫面上等人填原因，存檔後才消失
              const isDeleted = deleted.has(log.id);
              const isInvalid = editMode && isInvalidDraft(log);
              const diff = editMode && !isDeleted ? (Number(draftVal) - log.previous_quantity) : log.difference;
              return (
                <tr key={log.id}
                  onMouseEnter={(e) => (e.currentTarget.style.background = C.surfaceAlt)}
                  onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")}
                >
                  <td style={tdStyle}>
                    <span style={isDeleted ? { textDecoration: "line-through", color: C.textMuted } : undefined}>{logLabel(log)}</span>
                    <InventoryLogEdits edits={log.edits} />
                  </td>
                  <td style={tdStyle}>{log.previous_quantity}</td>
                  <td style={{ ...tdStyle, padding: "6px 12px" }}>
                    {editMode && !isDeleted ? (
                      <input type="number" min="0" value={draftVal} onChange={(e) => setDrafts((p) => ({ ...p, [log.id]: e.target.value }))} style={batchInputStyle} />
                    ) : log.counted_quantity}
                  </td>
                  <td style={{ ...tdStyle, color: isInvalid || diff < 0 ? C.error : diff > 0 ? C.success : C.textMuted, fontWeight: 600 }}>
                    {isInvalid ? "需重填" : diff > 0 ? `+${diff}` : diff}
                  </td>
                  <td style={{ ...tdStyle, color: C.textMuted }}>{log.counted_by || "-"}</td>
                  {editMode && (
                    <td style={{ ...tdStyle, padding: "6px 12px" }}>
                      {/* 數字清空重打的途中也留著，不然打到一半輸入格會閃一下 */}
                      {(isDeleted || isCorrected(log) || isInvalid) && (
                        <input
                          value={reasons[log.id] ?? ""}
                          onChange={(e) => setReasons((p) => ({ ...p, [log.id]: e.target.value }))}
                          aria-label={`${logLabel(log)} 的${isDeleted ? "刪除" : "修改"}原因`}
                          placeholder={isDeleted ? "刪除原因 *" : "修改原因 *"}
                          style={reasonInputStyle}
                        />
                      )}
                    </td>
                  )}
                  {editMode && (
                    <td style={tdStyle}>
                      {isDeleted
                        ? <span style={{ color: C.error, fontSize: 12 }}>將刪除</span>
                        : <button style={btnRowDanger} onClick={() => markDeleted(log.id)}>刪除</button>}
                    </td>
                  )}
                </tr>
              );
            })}
            {editMode && newRows.map((nr, i) => (
              <tr key={nr._key} style={{ background: C.successBg }}>
                <td style={{ ...tdStyle, padding: "6px 12px" }}>
                  <select value={nr.fixture_id} onChange={(e) => setNewRows((p) => p.map((r, idx) => idx === i ? { ...r, fixture_id: e.target.value } : r))} style={batchSelectStyle}>
                    <option value="">選擇治具...</option>
                    {allFixtures.map((f) => {
                      // 有借出或預約在外的治具後端不收盤點，留著可選只會在儲存時被擋回來
                      const countable = isStocktakeCountable(f);
                      return (
                        <option key={f.id} value={f.id} disabled={!countable}>
                          {f.interface_type} / {f.form_factor}{countable ? "" : "（有借出或預約，不能盤）"}
                        </option>
                      );
                    })}
                  </select>
                </td>
                <td style={tdStyle}>—</td>
                <td style={{ ...tdStyle, padding: "6px 12px" }}>
                  <input type="number" min="0" value={nr.qty} onChange={(e) => setNewRows((p) => p.map((r, idx) => idx === i ? { ...r, qty: e.target.value } : r))} style={batchInputStyle} />
                </td>
                <td style={tdStyle}>—</td>
                <td style={tdStyle}>—</td>
                <td style={tdStyle}>—</td>
                <td style={tdStyle}><button style={btnRowDanger} onClick={() => setNewRows((p) => p.filter((_, idx) => idx !== i))}>刪除</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {/* 新增好幾筆時每一筆的選單都是空的，原因在表格下方講一次就好 */}
      {editMode && newRows.length > 0 && fixturesError && (
        <div style={{ padding: "16px 12px 8px" }}>
          <FieldLoadError label="治具" error={fixturesError} onRetry={onRetryFixtures} />
        </div>
      )}
    </div>
  );
}

/** 整批共用一個刪除原因。失敗時不關，填好的原因才不會不見。 */
function DeleteBatchModal({ count, deleting, onConfirm, onCancel }) {
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");

  const confirm = () => {
    if (!reason.trim()) {
      setError("請填刪除原因");
      return;
    }
    setError("");
    onConfirm(reason.trim());
  };

  return (
    <ConfirmModal
      title="刪除盤點紀錄"
      type="danger"
      confirmText={deleting ? "刪除中..." : "刪除"}
      confirmDisabled={deleting}
      onConfirm={confirm}
      onCancel={onCancel}
    >
      <div>{`確定要刪除此批次共 ${count} 筆盤點紀錄？此操作無法復原。`}</div>
      <label style={{ ...labelStyle, marginTop: 12 }}>
        刪除原因 *
        <input
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          style={{ ...inputStyle, marginTop: 4 }}
        />
      </label>
      {error && <div role="alert" style={{ color: C.error, fontSize: 12, marginTop: 6 }}>{error}</div>}
    </ConfirmModal>
  );
}

function InventoryLogTab({ refreshKey, allFixtures, fixturesError, onRetryFixtures, onChanged }) {
  const { showToast } = useToast();
  const [logs, setLogs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [filterFixture, setFilterFixture] = useState("");
  const [loadError, setLoadError] = useState("");
  const [expandedBatch, setExpandedBatch] = useState(null);
  const [deletingBatch, setDeletingBatch] = useState(null);
  const [pendingBatch, setPendingBatch] = useState(null);

  const handleDeleteBatch = (e, key, batchRows) => {
    e.stopPropagation();
    setPendingBatch({ key, batchRows });
  };

  const performDeleteBatch = async (reason) => {
    const { key, batchRows } = pendingBatch;
    setDeletingBatch(key);
    try {
      const { data } = await api.post("/api/fixtures/inventory-logs/batch", {
        deletions: batchRows.map((r) => ({ log_id: r.id, fixture_id: r.fixture_id, reason })),
      });
      const deletedIds = new Set(batchRows.map((r) => r.id));
      setLogs((prev) => prev.filter((l) => !deletedIds.has(l.id)));
      // 刪除途中可能已經關掉、改開另一批的視窗，那一個不能關
      setPendingBatch((current) => (current === pendingBatch ? null : current));
      await onChanged();
      const alreadyGone = batchRows.length - data.deleted.length;
      showToast(
        `已刪除 ${data.deleted.length} 筆紀錄${alreadyGone ? `，另外 ${alreadyGone} 筆先前已經被刪除` : ""}`,
        "success",
      );
    } catch (e) {
      showToast(e.response?.data?.detail || "刪除失敗", "error", 8000, stocktakeFailureHint(e));
    } finally {
      setDeletingBatch(null);
    }
  };

  // 同上：回傳取消函式，盤點後重抓與手動重試不會互相蓋
  const fetchLogs = useCallback(() => {
    let cancelled = false;
    setLoading(true);
    api.get("/api/fixtures/inventory-logs").then((res) => {
      if (!cancelled) {
        setLogs(res.data);
        setLoadError("");
        if (res.data.length > 0) setExpandedBatch(res.data[0].counted_at?.slice(0, 16));
      }
    }).catch((e) => { if (!cancelled) setLoadError(describeLoadError(e)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => fetchLogs(), [fetchLogs, refreshKey]);

  // 按分鐘分組
  const batches = logs.reduce((acc, log) => {
    const key = log.counted_at?.slice(0, 16) ?? "unknown";
    if (!acc[key]) acc[key] = [];
    acc[key].push(log);
    return acc;
  }, {});
  const batchKeys = Object.keys(batches).sort((a, b) => b.localeCompare(a));

  const keyword = filterFixture.toLowerCase();
  const matchesFilter = (l) =>
    l.fixture_interface.toLowerCase().includes(keyword) ||
    l.fixture_form_factor.toLowerCase().includes(keyword);

  return (
    <div style={{ background: C.surface, borderRadius: 8, overflow: "hidden", border: `1px solid ${C.surfaceHover}` }}>
      <div style={{ padding: "10px 12px", borderBottom: `1px solid ${C.surfaceHover}`, display: "flex", gap: 8, alignItems: "center" }}>
        <input
          placeholder="篩選治具..."
          value={filterFixture}
          onChange={(e) => setFilterFixture(e.target.value)}
          style={{ padding: "5px 10px", borderRadius: 5, border: `1px solid ${C.border}`, background: C.bg, color: C.textPrimary, fontSize: 12, width: 180 }}
        />
        <span style={{ fontSize: 12, color: C.textMuted }}>
          {loadError && logs.length === 0
            ? <UnknownStat label="盤點紀錄筆數" error={loadError} />
            : `${batchKeys.length} 次盤點 · 共 ${logs.length} 筆`}
        </span>
      </div>
      {loading || batchKeys.length === 0 ? (
        <ListState
          loading={loading}
          error={loadError}
          empty="目前無盤點紀錄"
          onRetry={fetchLogs}
        />
      ) : batchKeys.map((key, i) => {
        const allBatchRows = batches[key];
        const shownRows = allBatchRows.filter(matchesFilter);
        const diffCount = shownRows.filter((l) => l.difference !== 0).length;
        const isOpen = expandedBatch === key;
        const isDeleting = deletingBatch === key;
        const batchTime = formatLocal(key, "datetime");
        return (
          // 整批都不符合篩選時只藏起來、不移除：移除的話，編輯到一半的內容會跟著不見
          <div key={key} style={{ display: shownRows.length === 0 ? "none" : "block", borderBottom: `1px solid ${C.surfaceHover}` }}>
            {/* 這一列裡已經有「刪除此批次」按鈕，按鈕不能包按鈕，所以整列不能改成按鈕 */}
            <div
              // eslint-disable-next-line no-restricted-syntax -- 整列可點是滑鼠的便利，鍵盤入口是批次時間那顆按鈕
              onClick={() => setExpandedBatch(isOpen ? null : key)}
              style={{ padding: "10px 14px", display: "flex", alignItems: "center", gap: 10, cursor: "pointer", background: isOpen ? C.surfaceAlt : "transparent", userSelect: "none" }}
            >
              <button
                onClick={(e) => { e.stopPropagation(); setExpandedBatch(isOpen ? null : key); }}
                aria-expanded={isOpen}
                aria-controls={`stocktake-batch-${i}`}
                style={{ ...btnBare, fontSize: 12, color: "#adbac7", fontWeight: 600 }}
              >
                {i === 0 ? "最新　" : ""}{batchTime}
              </button>
              <span style={{ fontSize: 11, color: C.textMuted }}>{shownRows.length} 筆</span>
              {diffCount > 0 && <span style={{ fontSize: 11, color: C.error, fontWeight: 600 }}>差異 {diffCount} 筆</span>}
              <button
                onClick={(e) => handleDeleteBatch(e, key, allBatchRows)}
                disabled={isDeleting}
                style={{
                  ...btnRowDanger,
                  marginLeft: "auto",
                  ...(isDeleting && { color: C.textDisabled, cursor: "not-allowed" }),
                }}
              >
                {isDeleting ? "刪除中..." : "刪除此批次"}
              </button>
              <span style={{ color: C.textMuted, fontSize: 12 }}>{isOpen ? "▲" : "▼"}</span>
            </div>
            <div id={`stocktake-batch-${i}`}>
              {isOpen && <BatchTable rows={allBatchRows} isShown={matchesFilter} setLogs={setLogs} allFixtures={allFixtures} fixturesError={fixturesError} onRetryFixtures={onRetryFixtures} onChanged={onChanged} />}
            </div>
          </div>
        );
      })}
      {pendingBatch && (
        <DeleteBatchModal
          key={pendingBatch.key}
          count={pendingBatch.batchRows.length}
          deleting={deletingBatch === pendingBatch.key}
          onConfirm={performDeleteBatch}
          onCancel={() => setPendingBatch(null)}
        />
      )}
    </div>
  );
}

// ── 採購清單 tab ────────────────────────────────────────────
const PO_STATUS = {
  pending:   { label: "待採購", color: C.warning,  bg: C.warningBg },
  arrived:   { label: "已到貨", color: C.success,  bg: C.successBgMid },
  cancelled: { label: "已取消", color: C.textMuted, bg: C.surfaceHover },
};

function PurchaseTab({ orders, fixtures, canOperate, role, onRefresh, onNew, listLoading, loadError, onRetry }) {
  const { showToast } = useToast();
  const [loading, setLoading] = useState(false);
  const [deletePOTarget, setDeletePOTarget] = useState(null);
  const [arriveTarget, setArriveTarget] = useState(null);

  const handleArrive = async (order) => {
    setArriveTarget(null);
    setLoading(true);
    try {
      await api.patch(`/api/purchase-orders/${order.id}`, { status: "arrived" });
      onRefresh();
      showToast("採購單已標記到貨", "success");
    } catch (e) {
      const msg = e.response?.data?.detail || "標記失敗";
      showToast(msg, "error");
    } finally {
      setLoading(false);
    }
  };

  const handleDelete = (order) => {
    setDeletePOTarget(order);
  };

  const performDelete = async () => {
    const order = deletePOTarget;
    setDeletePOTarget(null);
    setLoading(true);
    try {
      await api.delete(`/api/purchase-orders/${order.id}`);
      onRefresh();
      showToast("採購單已刪除", "success");
    } catch (e) {
      const msg = e.response?.data?.detail || "刪除失敗";
      showToast(msg, "error");
    } finally {
      setLoading(false);
    }
  };

  const arriveStock = fixtures.find((f) => f.id === arriveTarget?.fixture_id)?.total_quantity;

  return (
    <>
      {arriveTarget && (
        <ConfirmModal
          title="確認到貨"
          message={[
            "確認後這張採購單固定為「已到貨」，畫面上無法改回待到貨。",
            "",
            `治具：${arriveTarget.fixture_label}`,
            `到貨數量：${arriveTarget.quantity}`,
            // 治具被刪掉時查不到庫存，就不要硬湊一行看不懂的數字
            ...(arriveStock === undefined
              ? []
              : [`庫存：${arriveStock} → ${arriveStock + arriveTarget.quantity}`]),
          ].join("\n")}
          type="warning"
          confirmText="確認到貨"
          onConfirm={() => handleArrive(arriveTarget)}
          onCancel={() => setArriveTarget(null)}
        />
      )}
      {deletePOTarget && (
        <ConfirmModal
          title="刪除採購單"
          message={[
            "刪除後這張採購單不會留下紀錄，此操作無法復原。",
            "",
            `治具：${deletePOTarget.fixture_label}`,
            `數量：${deletePOTarget.quantity}`,
          ].join("\n")}
          type="danger"
          confirmText="刪除"
          onConfirm={performDelete}
          onCancel={() => setDeletePOTarget(null)}
        />
      )}
      {canOperate && (
        <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 10 }}>
          <button
            onClick={onNew}
            style={btnSecondary}
          >
            + 新增採購單
          </button>
        </div>
      )}
      {loadError && orders.length > 0 && (
        <StaleBanner error={loadError} onRetry={onRetry} />
      )}
      <div
        style={{
          background: C.surface,
          border: `1px solid ${C.border}`,
          borderRadius: 8,
          overflow: "hidden",
        }}
      >
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead>
            <tr style={{ background: C.surfaceHover }}>
              <th style={thStyle}>治具</th>
              <th style={thStyle}>數量</th>
              <th style={thStyle}>廠商</th>
              <th style={thStyle}>單價</th>
              <th style={thStyle}>狀態</th>
              <th style={thStyle}>建立日期</th>
              <th style={thStyle}>到貨日期</th>
              <th style={thStyle}>備註</th>
              {canOperate && <th style={thStyle}>操作</th>}
            </tr>
          </thead>
          <tbody>
            {orders.length === 0 ? (
              <ListStateRow
                colSpan={canOperate ? 9 : 8}
                loading={listLoading}
                error={loadError}
                empty="目前無採購紀錄"
                onRetry={onRetry}
              />
            ) : (
              orders.map((o) => {
                const st = PO_STATUS[o.status] || PO_STATUS.pending;
                return (
                  <tr key={o.id}>
                    <td style={{ ...tdStyle, color: C.accent }}>{o.fixture_label}</td>
                    <td style={tdStyle}>{o.quantity}</td>
                    <td style={{ ...tdStyle, color: C.textMuted }}>{o.vendor || "—"}</td>
                    <td style={{ ...tdStyle, color: C.textMuted }}>
                      {o.unit_price != null ? `$${o.unit_price}` : "—"}
                    </td>
                    <td style={tdStyle}>
                      <span
                        style={{
                          background: st.bg,
                          color: st.color,
                          fontSize: 11,
                          padding: "2px 8px",
                          borderRadius: 4,
                          fontWeight: 600,
                        }}
                      >
                        {st.label}
                      </span>
                    </td>
                    <td style={{ ...tdStyle, color: C.textMuted }}>
                      {o.created_at ? o.created_at.slice(0, 10) : "—"}
                    </td>
                    <td style={{ ...tdStyle, color: o.arrived_at ? C.success : C.textMuted }}>
                      {o.arrived_at ? o.arrived_at.slice(0, 10) : "—"}
                    </td>
                    <td style={{ ...tdStyle, color: C.textMuted, maxWidth: 160, wordBreak: "break-all" }}>
                      {o.note || "—"}
                    </td>
                    {canOperate && (
                      <td style={tdStyle}>
                        <div style={rowActions}>
                          {o.status === "pending" && (
                            <button
                              onClick={() => setArriveTarget(o)}
                              disabled={loading}
                              style={{
                                ...btnRowAction,
                                background: C.successBgMid,
                                color: C.success,
                                border: `1px solid ${C.successDark}`,
                              }}
                            >
                              確認到貨
                            </button>
                          )}
                          {o.status === "pending" && role === "admin" && (
                            <button
                              onClick={() => handleDelete(o)}
                              disabled={loading}
                              style={{ ...btnRowDanger, marginLeft: 8 }}
                            >
                              刪除
                            </button>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}
