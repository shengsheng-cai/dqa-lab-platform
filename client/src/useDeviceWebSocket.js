import { useEffect, useRef, useState, useCallback } from "react";
import { DEVICE_IDS } from "./constants";
import api, { RESPONSE_TIMEOUT_MS, WS_BASE } from "./api";

const WS_TICKET_PROTOCOL_PREFIX = "dqa-ws-ticket.";

// 後端每秒送一次設備清單。超過這麼久沒收到，才算畫面上的資料是舊的：
// 斷線後 1 秒就會重連，馬上連得回來的不用說，免得畫面閃一下。
const STALE_AFTER_MS = 5000;

const OFFLINE_DEVICES = DEVICE_IDS.map((id) => ({
  device_id: id,
  status: "OFFLINE",
  temperature: null,
}));

export function useDeviceWebSocket() {
  const [devices, setDevices] = useState(OFFLINE_DEVICES);
  const [snapshotReady, setSnapshotReady] = useState(false);
  // 畫面上的設備資料是不是舊的。看的是多久沒收到資料，不是連線開著沒有：網路突然不通時，
  // 瀏覽器會以為連線還在，資料卻早就停了。計時從收到第一份資料才開始，
  // 所以第一次載入再慢也不會說成斷線。
  const [stale, setStale] = useState(false);
  const staleTimer = useRef(null);
  const wsRef = useRef(null);
  const retryDelay = useRef(1000);
  // 每次掛載給一個編號，卸載時 +1。還在等 ticket 的請求和排隊中的重連拿舊編號一比就知道
  // 自己已經過期，該收手。少了這個，「卸載後馬上又掛回來」（開發模式每次載入都會做一次）
  // 會讓上一輪的連線照樣建起來，而 wsRef 只留得住最後一條，前一條就沒人關了。
  const generation = useRef(0);
  const lastJsonRef = useRef(null);
  const connectRef = useRef(null);

  // 拿不到 ticket 和連線斷掉都走這條：等一下再試，每次等久一倍，最多 30 秒。
  const scheduleReconnect = useCallback((myGeneration) => {
    if (myGeneration !== generation.current) return;
    const delay = retryDelay.current;
    retryDelay.current = Math.min(delay * 2, 30000);
    setTimeout(() => {
      if (myGeneration === generation.current) connectRef.current?.();
    }, delay);
  }, []);

  const connect = useCallback(async () => {
    const myGeneration = generation.current;

    let ticket;
    try {
      const response = await api.post("/api/auth/ws-ticket", null, { timeout: RESPONSE_TIMEOUT_MS });
      ticket = response.data.ticket;
    } catch {
      scheduleReconnect(myGeneration);
      return;
    }

    if (myGeneration !== generation.current) return;
    const ws = new WebSocket(
      `${WS_BASE}/ws/devices`,
      `${WS_TICKET_PROTOCOL_PREFIX}${ticket}`,
    );
    wsRef.current = ws;

    // 這條連線不能用了，換一條。斷線和太久沒收到資料都會走到這裡，同一條只處理一次，
    // 不然會排出兩個重連。
    let abandoned = false;
    let silenceTimer;
    const abandon = () => {
      if (abandoned) return;
      abandoned = true;
      clearTimeout(silenceTimer);
      setSnapshotReady(false);
      scheduleReconnect(myGeneration);
    };
    // 每條連線從建立起就看著，一直沒資料就換。網路不通時 onclose 可能很久才來，所以不等它。
    // 第一筆還沒到之前等久一點，免得網路慢的人每次都在快連上時被切斷。
    const abandonIfSilentFor = (ms) => {
      clearTimeout(silenceTimer);
      silenceTimer = setTimeout(() => {
        ws.close();
        abandon();
      }, ms);
    };
    abandonIfSilentFor(RESPONSE_TIMEOUT_MS);

    ws.onopen = () => {
      retryDelay.current = 1000;
    };

    ws.onmessage = (e) => {
      try {
        const nextDevices = JSON.parse(e.data);
        setSnapshotReady(true);
        setStale(false);
        clearTimeout(staleTimer.current);
        staleTimer.current = setTimeout(() => setStale(true), STALE_AFTER_MS);
        abandonIfSilentFor(STALE_AFTER_MS);
        if (e.data === lastJsonRef.current) return;
        lastJsonRef.current = e.data;
        setDevices(nextDevices);
      } catch {
        // ignore malformed frames
      }
    };

    ws.onclose = abandon;

    ws.onerror = () => {
      ws.close();
    };
  }, [scheduleReconnect]);

  useEffect(() => {
    connectRef.current = connect;
    connect();
    return () => {
      generation.current += 1;
      retryDelay.current = 1000;
      clearTimeout(staleTimer.current);
      wsRef.current?.close();
    };
  }, [connect]);

  return { devices, stale, devicesReady: snapshotReady };
}
