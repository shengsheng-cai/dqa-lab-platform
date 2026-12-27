import { useState } from "react";
import api from "../../api";
import { useToast } from "../useToast";
import ModalShell from "./ModalShell";
import { ListState } from "../ListState";
import { isStocktakeCountable } from "../../utils/fixtureStatus";
import { invalidCountMessage, stocktakeFailureHint } from "../../utils/stocktakeCorrection";
import { isNonnegativeInteger } from "../../utils/validation";

export default function StocktakeModal({ fixtures, fixturesLoading, fixturesError, onRetryFixtures, onClose, onComplete, onFailed }) {
  const { showToast } = useToast();
  const [actuals, setActuals] = useState({});
  const [loading, setLoading] = useState(false);

  // 有東西借出或預約在外時，現場數不到那幾件，所以整個品項不進盤點。
  // 但不能靜默丟掉——使用者會以為清單就是全部，盤完得到「差異 0」而誤判庫存都對。
  const active = fixtures.filter(isStocktakeCountable);
  const excluded = fixtures.filter((f) => !isStocktakeCountable(f));

  // 清單還沒讀到時，「0 種」不是盤點結果，不能說成治具都借出去了
  const listUnread = fixtures.length === 0 && Boolean(fixturesLoading || fixturesError);

  // 沒動過的那格就是系統庫存；清空過的是空字串，不能當成沒動過
  const countOf = (f) => actuals[f.id] ?? f.total_quantity;

  const handleSubmit = async () => {
    const invalid = active.filter((f) => !isNonnegativeInteger(countOf(f)));
    if (invalid.length > 0) {
      showToast(invalidCountMessage(invalid.map((f) => `${f.interface_type} ${f.form_factor}`)), "error", 8000);
      return;
    }
    setLoading(true);
    try {
      // 整批一起送：有一種不行就全部不存，修正後再按一次才不會重複
      const { data } = await api.post("/api/fixtures/inventory-logs/batch", {
        counts: active.map((f) => ({
          fixture_id: f.id,
          actual_quantity: Number(countOf(f)),
        })),
      });
      const diffs = data.created.filter((log) => log.difference !== 0).length;
      showToast(`盤點完成：正常 ${data.created.length - diffs} 、差異 ${diffs}`, "success");
      onComplete();
    } catch (e) {
      showToast(e.response?.data?.detail || "盤點失敗", "error", 8000, stocktakeFailureHint(e));
      // 途中被借走的那種要移到「未納入」，不然照原樣再送還是會被擋。
      // 填好的數字以治具 id 記著，重抓清單不會洗掉
      await onFailed();
    } finally {
      setLoading(false);
    }
  };

  return (
    <ModalShell
      title="月盤點"
      subtitle="對照系統庫存，輸入實際清點數量。數量不符的項目會標示差異。"
      width={600}
      maxHeight="80vh"
      onClose={onClose}
      footer={
        <div style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "flex-end" }}>
          <span style={{ fontSize: 12, color: "#8b949e", marginRight: "auto" }}>
            {!listUnread && `本次盤點涵蓋 ${active.length} 種，未納入 ${excluded.length} 種`}
          </span>
          <button
            onClick={onClose}
            style={{
              padding: "8px 16px",
              borderRadius: 6,
              border: "1px solid #30363d",
              background: "transparent",
              color: "#8b949e",
              cursor: "pointer",
              fontSize: 13,
            }}
          >
            取消
          </button>
          <button
            onClick={handleSubmit}
            disabled={loading || active.length === 0}
            style={{
              padding: "8px 16px",
              borderRadius: 6,
              border: "none",
              background: active.length === 0 ? "#21262d" : "#238636",
              color: active.length === 0 ? "#484f58" : "#fff",
              cursor: loading || active.length === 0 ? "not-allowed" : "pointer",
              fontSize: 13,
              opacity: loading ? 0.7 : 1,
            }}
          >
            {loading ? "提交中..." : "完成盤點"}
          </button>
        </div>
      }
    >
    {active.length > 0 && (
      <div style={{ display: "grid", gridTemplateColumns: "1fr 90px 90px 60px", gap: "4px 8px", alignItems: "center", padding: "0 10px 8px", borderBottom: "1px solid #30363d", marginBottom: 8 }}>
        <div style={{ fontSize: 11, color: "#8b949e" }}>治具</div>
        <div style={{ fontSize: 11, color: "#8b949e", textAlign: "center" }}>系統庫存</div>
        <div style={{ fontSize: 11, color: "#8b949e", textAlign: "center" }}>實際清點</div>
        <div style={{ fontSize: 11, color: "#8b949e", textAlign: "center" }}>差異</div>
      </div>
    )}

    {listUnread && <ListState loading={fixturesLoading} error={fixturesError} onRetry={onRetryFixtures} />}

    {active.length === 0 && !listUnread && (
      <div style={{
        padding: "18px 10px", textAlign: "center",
        fontSize: 13, color: "#8b949e",
        border: "1px dashed #30363d", borderRadius: 6,
      }}>
        沒有可盤點的項目：{excluded.length} 種治具目前有借出或預約在外，現場數不到完整數量。
        <div style={{ fontSize: 12, marginTop: 6, color: "#8b949e" }}>
          等治具歸還後再盤，或先處理下方列出的項目。
        </div>
      </div>
    )}

    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {active.map((f) => {
        const actual = countOf(f);
        const isInvalid = !isNonnegativeInteger(actual);
        const diff = isInvalid ? null : Number(actual) - f.total_quantity;
        const needsAttention = isInvalid || diff !== 0;
        return (
          <div
            key={f.id}
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 90px 90px 60px",
              gap: "4px 8px",
              alignItems: "center",
              padding: "8px 10px",
              background: needsAttention ? "#3d1f1a" : "#0d1117",
              borderRadius: 6,
              border: `1px solid ${needsAttention ? "#da3633" : "#30363d"}`,
            }}
          >
            <div style={{ fontSize: 12, color: "#cdd9e5" }}>
              {f.interface_type} / {f.form_factor}
            </div>
            <div style={{ fontSize: 13, color: "#8b949e", textAlign: "center" }}>
              {f.total_quantity}
            </div>
            <input
              type="number"
              min="0"
              value={actual}
              onChange={(e) => setActuals((p) => ({ ...p, [f.id]: e.target.value }))}
              style={{
                width: "100%",
                padding: "5px 8px",
                borderRadius: 4,
                border: `1px solid ${needsAttention ? "#f85149" : "#30363d"}`,
                background: "#0d1117",
                color: needsAttention ? "#f85149" : "#cdd9e5",
                fontSize: 13,
                textAlign: "center",
                boxSizing: "border-box",
              }}
            />
            <div style={{ fontSize: 12, fontWeight: 600, textAlign: "center", color: needsAttention ? (diff > 0 ? "#3fb950" : "#f85149") : "#444d56" }}>
              {isInvalid ? "需重填" : diff > 0 ? `▲ +${diff}` : diff < 0 ? `▼ ${diff}` : "—"}
            </div>
          </div>
        );
      })}
    </div>

    {excluded.length > 0 && (
      <div style={{ marginTop: 16 }}>
        <div style={{ fontSize: 11, color: "#8b949e", marginBottom: 6 }}>
          未納入本次盤點（{excluded.length} 種）：有借出或預約在外，數量無法在現場核對
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {excluded.map((f) => (
            <div
              key={f.id}
              style={{
                display: "flex", alignItems: "center", justifyContent: "space-between",
                padding: "7px 10px", borderRadius: 6,
                background: "#0d1117", border: "1px dashed #30363d",
                fontSize: 12, color: "#8b949e",
              }}
            >
              <span>{f.interface_type} / {f.form_factor}</span>
              <span>
                系統庫存 {f.total_quantity}
                {f.loaned_quantity > 0 && `・借出 ${f.loaned_quantity}`}
                {f.reserved_quantity > 0 && `・預約 ${f.reserved_quantity}`}
              </span>
            </div>
          ))}
        </div>
      </div>
    )}

    </ModalShell>
  );
}
