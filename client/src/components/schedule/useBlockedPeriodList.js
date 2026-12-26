import { useState, useRef, useCallback } from "react";
import api from "../../api";
import { describeLoadError } from "../../utils/loadError";

/**
 * 不可用時段的清單，以及現在能不能相信它。
 *
 * 由排程頁持有，不放在視窗裡：存檔途中可以關掉視窗再打開，放在視窗裡的話，
 * 新開的那個不知道前一筆還在存，也收不到存好的內容，再編輯就會把舊內容寫回去。
 */
export function useBlockedPeriodList() {
  const [list, setList] = useState(null); // null＝還沒讀成功過，跟「讀到了、一筆都沒有」分開
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState(false);
  // 寫入沒收到回應，清單又還沒讀到最新。這時畫面上的內容可能是舊的，先不能再新增或編輯
  const [unconfirmed, setUnconfirmed] = useState(false);
  const latestFetch = useRef(0);

  // 讀取失敗在這裡就處理完，不往外拋：存檔與刪除成功後都會重抓一次，
  // 拋出去的話會被當成那次存檔或刪除失敗，讓人再送一次。
  // 只認最後一次讀取：前一次比較慢、晚回來的話，不管成功或失敗都已經過期。
  const reload = useCallback(async () => {
    const current = ++latestFetch.current;
    const isStale = () => current !== latestFetch.current;
    setLoading(true);
    try {
      const res = await api.get("/api/device-blocked-periods");
      if (isStale()) return;
      setList(res.data);
      setLoadError("");
      setUnconfirmed(false);
    } catch (e) {
      if (!isStale()) setLoadError(describeLoadError(e));
    } finally {
      if (!isStale()) setLoading(false);
    }
  }, []);

  // 每次打開視窗都從頭讀：讀不到時寧可沒有清單，也不要拿上次打開時的內容來編輯
  const loadFresh = useCallback(() => {
    setList(null);
    reload();
  }, [reload]);

  // 寫入成功後先改手上的清單，不等重新讀取。還沒讀到清單時不動：
  // 只列剛存好的那一筆，會像是沒有其他時段。
  const updateList = useCallback((change) => setList((prev) => prev && change(prev)), []);

  return {
    list, updateList, loading, loadError, reload, loadFresh,
    saving, setSaving, unconfirmed, setUnconfirmed,
  };
}
