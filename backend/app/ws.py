import asyncio
import logging
import time

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from .auth import WsTicket, consume_ws_ticket, is_guest_credential_valid
from .devices import build_device_list

logger = logging.getLogger("app")
router = APIRouter()


class ConnectionManager:
    def __init__(self):
        # 連線 → 訪客的憑證；不是訪客就是 None
        self._connections: dict[WebSocket, str | None] = {}

    async def connect(self, ws: WebSocket, subprotocol: str, guest_credential: str | None):
        await ws.accept(subprotocol=subprotocol)
        self._connections[ws] = guest_credential
        logger.info(f"[WS] connected, total={len(self._connections)}")

    def disconnect(self, ws: WebSocket):
        self._connections.pop(ws, None)
        logger.info(f"[WS] disconnected, total={len(self._connections)}")

    async def broadcast(self, data: list):
        dead: set[WebSocket] = set()
        for ws in list(self._connections):
            try:
                await ws.send_json(data)
            except Exception as e:
                logger.debug(f"[WS] send failed: {e}")
                dead.add(ws)
        for ws in dead:
            self.disconnect(ws)

    async def drop_revoked_guests(self):
        """切斷 Token 已過期、停用或刪除的訪客連線。

        握手只在連上的那一刻驗一次。開網頁的人下一次背景請求就會被帶回登入頁，
        但自己寫程式接這條連線的人不會再送別的請求，不主動切就會一直收下去。
        """
        credentials = {c for c in self._connections.values() if c}
        if not credentials:
            return
        revoked = await asyncio.to_thread(
            lambda: {c for c in credentials if not is_guest_credential_valid(c)}
        )
        for ws, credential in list(self._connections.items()):
            if credential in revoked:
                self.disconnect(ws)
                try:
                    await ws.close(code=4001)
                except Exception as e:
                    logger.debug(f"[WS] close failed: {e}")

    @property
    def count(self) -> int:
        return len(self._connections)


manager = ConnectionManager()


GUEST_RECHECK_SECONDS = 30


async def broadcast_loop(cache: dict):
    """每 1 秒廣播一次設備狀態給所有連線中的 WS clients，並定期切斷已失效的訪客。"""
    next_recheck = 0.0
    while True:
        await asyncio.sleep(1)
        if manager.count == 0:
            continue
        try:
            now = time.monotonic()
            if now >= next_recheck:
                next_recheck = now + GUEST_RECHECK_SECONDS
                await manager.drop_revoked_guests()
            data = await asyncio.to_thread(build_device_list, dict(cache))
            await manager.broadcast(data)
        except Exception as e:
            logger.error(f"[WS] broadcast_loop error: {e}")


_TICKET_PROTOCOL_PREFIX = "dqa-ws-ticket."


def _consume_ticket_protocol(ws: WebSocket) -> tuple[str, WsTicket] | None:
    # ASGI 伺服器（uvicorn 與測試用的 TestClient）已經把瀏覽器送來的
    # Sec-WebSocket-Protocol 拆好放進 scope，這裡不用自己再切一次字串。
    for protocol in ws.scope.get("subprotocols", []):
        if protocol.startswith(_TICKET_PROTOCOL_PREFIX) and (
            ticket := consume_ws_ticket(protocol.removeprefix(_TICKET_PROTOCOL_PREFIX))
        ):
            return protocol, ticket
    return None


@router.websocket("/ws/devices")
async def ws_devices(ws: WebSocket):
    consumed = _consume_ticket_protocol(ws)
    if not consumed:
        await ws.close(code=4001)
        return

    protocol, ticket = consumed
    await manager.connect(ws, subprotocol=protocol, guest_credential=ticket.guest_credential)
    try:
        # 連線後立即推一幀，讓前端不用等 1 秒
        data = build_device_list(dict(ws.app.state.AICM_CACHE))
        await ws.send_json(data)
        # 持續接收（維持連線活著，客戶端可發 ping）
        while True:
            await ws.receive_text()
    except WebSocketDisconnect:
        manager.disconnect(ws)
    except Exception:
        logger.exception("[WS] ws_devices unexpected error")
        manager.disconnect(ws)
