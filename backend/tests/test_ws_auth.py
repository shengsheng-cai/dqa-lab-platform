"""WebSocket 短效 ticket 的認證邊界，以及訪客失效後切斷已開的連線。"""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.websockets import WebSocketDisconnect

import app.auth as auth_module
import app.ws as ws_module
from app.models import DemoToken, User


@pytest.fixture()
def ws_client(patched_session, monkeypatch):
    """掛真實 auth middleware 的 TestClient；DB 走 in-memory，不碰開發用的 aicm.db。"""
    monkeypatch.setattr(auth_module, "DEMO_PASSWORD", "test-signing-key")
    monkeypatch.setattr(ws_module, "build_device_list", lambda _: [{"device_id": "CH-01"}])
    auth_module._fail_tracker.clear()
    auth_module._ws_tickets.clear()
    ws_module.manager._connections.clear()

    with patched_session("app.auth") as Session:
        app = FastAPI()
        app.include_router(auth_module.router)
        app.include_router(ws_module.router)
        app.add_middleware(BaseHTTPMiddleware, dispatch=auth_module.auth_middleware)
        app.state.AICM_CACHE = {}

        with TestClient(app) as client:
            client.db_session = Session
            yield client

    auth_module._fail_tracker.clear()
    auth_module._ws_tickets.clear()
    ws_module.manager._connections.clear()


def _enter(client: TestClient, token: str) -> str:
    """建一張訪客 Token 並用它登入，拿回之後要帶的通行證。"""
    with client.db_session() as db:
        db.add(DemoToken(token=token))
        db.commit()
    response = client.post("/api/auth/demo-login", json={"token": token})
    assert response.status_code == 200
    return response.json()["token"]


def _issue_ticket(client: TestClient) -> str:
    response = client.post(
        "/api/auth/ws-ticket",
        headers={"X-Demo-Password": _enter(client, "GUEST001")},
    )
    assert response.status_code == 200
    assert response.json()["expires_in"] == auth_module.WS_TICKET_TTL_SECONDS
    return response.json()["ticket"]


def _open_feed(client: TestClient, credential: str):
    """用訪客通行證換 ticket，接上即時資料。"""
    response = client.post("/api/auth/ws-ticket", headers={"X-Demo-Password": credential})
    return client.websocket_connect(
        "/ws/devices",
        subprotocols=[ws_module._TICKET_PROTOCOL_PREFIX + response.json()["ticket"]],
    )


def _assert_rejected(client: TestClient, path: str, subprotocols=None):
    with pytest.raises(WebSocketDisconnect) as exc_info:
        with client.websocket_connect(path, subprotocols=subprotocols):
            pass
    assert exc_info.value.code == 4001


def test_ticket_endpoint_requires_existing_http_auth_and_ws_url_has_no_credential(ws_client):
    unauthenticated = ws_client.post("/api/auth/ws-ticket")
    assert unauthenticated.status_code == 401

    ticket = _issue_ticket(ws_client)
    protocol = f"{ws_module._TICKET_PROTOCOL_PREFIX}{ticket}"
    with ws_client.websocket_connect("/ws/devices", subprotocols=[protocol]) as websocket:
        assert websocket.accepted_subprotocol == protocol
        assert websocket.receive_json() == [{"device_id": "CH-01"}]


def test_ticket_is_one_time_and_long_lived_query_token_is_rejected(ws_client):
    ticket = _issue_ticket(ws_client)
    protocol = f"{ws_module._TICKET_PROTOCOL_PREFIX}{ticket}"

    with ws_client.websocket_connect("/ws/devices", subprotocols=[protocol]) as websocket:
        assert websocket.receive_json() == [{"device_id": "CH-01"}]

    _assert_rejected(ws_client, "/ws/devices", subprotocols=[protocol])
    _assert_rejected(ws_client, "/ws/devices?token=long-lived-admin-token")


def test_expired_ticket_is_rejected(ws_client, monkeypatch):
    now = 100.0
    monkeypatch.setattr(auth_module.time, "monotonic", lambda: now)
    ticket = _issue_ticket(ws_client)

    now += auth_module.WS_TICKET_TTL_SECONDS + 1
    protocol = f"{ws_module._TICKET_PROTOCOL_PREFIX}{ticket}"
    _assert_rejected(ws_client, "/ws/devices", subprotocols=[protocol])


def test_concurrent_ticket_replay_has_exactly_one_winner():
    auth_module._ws_tickets.clear()
    ticket = auth_module._issue_ws_ticket()

    with ThreadPoolExecutor(max_workers=8) as executor:
        results = list(executor.map(lambda _: auth_module.consume_ws_ticket(ticket), range(8)))

    assert sum(result is not None for result in results) == 1
    assert results.count(None) == 7
    auth_module._ws_tickets.clear()


def test_open_connection_is_cut_after_guest_token_is_disabled(ws_client):
    """不開網頁、自己寫程式接即時資料的人不會再送別的請求，只能由後端切斷。"""
    with (
        _open_feed(ws_client, _enter(ws_client, "DISABLED")) as disabled,
        _open_feed(ws_client, _enter(ws_client, "STAYS001")) as other_guest,
    ):
        for feed in (disabled, other_guest):
            feed.receive_json()

        ws_client.portal.call(ws_module.manager.drop_revoked_guests)
        assert ws_module.manager.count == 2

        with ws_client.db_session() as db:
            db.query(DemoToken).filter(DemoToken.token == "DISABLED").one().is_active = False
            db.commit()
        ws_client.portal.call(ws_module.manager.drop_revoked_guests)

        with pytest.raises(WebSocketDisconnect) as exc_info:
            disabled.receive_json()
        assert exc_info.value.code == 4001

        ws_client.portal.call(ws_module.manager.broadcast, [{"device_id": "CH-02"}])
        assert other_guest.receive_json() == [{"device_id": "CH-02"}]


def test_database_error_during_recheck_does_not_cut_guests(ws_client, monkeypatch):
    """定期檢查剛好碰到資料庫出錯，只代表這次查不到。不能把還有效的訪客全部切斷，恢復後照常檢查。"""
    with _open_feed(ws_client, _enter(ws_client, "STAYS001")) as feed:
        feed.receive_json()

        def broken():
            raise RuntimeError("資料庫連不上")

        with monkeypatch.context() as patch:
            patch.setattr(auth_module, "SessionLocal", broken)
            with pytest.raises(RuntimeError):
                ws_client.portal.call(ws_module.manager.drop_revoked_guests)
        assert ws_module.manager.count == 1

        ws_client.portal.call(ws_module.manager.broadcast, [{"device_id": "CH-02"}])
        assert feed.receive_json() == [{"device_id": "CH-02"}]


def test_broadcast_loop_survives_a_failed_recheck(ws_client, monkeypatch):
    """檢查失敗只影響那一輪，廣播迴圈不能跟著停掉，不然所有人的畫面都不再更新。"""
    recheck = AsyncMock(side_effect=RuntimeError("資料庫連不上"))
    broadcast = AsyncMock()
    monkeypatch.setattr(ws_module.manager, "drop_revoked_guests", recheck)
    monkeypatch.setattr(ws_module.manager, "broadcast", broadcast)
    # 第一輪檢查失敗、第二輪照常廣播，第三輪結束迴圈
    monkeypatch.setattr(
        ws_module.asyncio, "sleep", AsyncMock(side_effect=[None, None, asyncio.CancelledError])
    )
    ws_module.manager._connections["一條連線"] = None

    with pytest.raises(asyncio.CancelledError):
        asyncio.run(ws_module.broadcast_loop({}))
    recheck.assert_awaited_once()
    broadcast.assert_awaited_once()


def test_account_whose_role_is_named_guest_still_gets_a_ticket(ws_client):
    """角色欄是自由文字，帳號也可能叫 guest；它帶的是帳號 token，沒有訪客憑證。"""
    with ws_client.db_session() as db:
        user = User(username="u1", display_name="甲", hashed_password="x", role="guest")
        db.add(user)
        db.commit()
        account_token = auth_module.create_token(user, db)

    response = ws_client.post("/api/auth/ws-ticket", headers={"X-User-Token": account_token})
    assert response.status_code == 200


def test_broadcast_loop_keeps_checking_guests(ws_client, monkeypatch):
    """切斷要真的掛在廣播迴圈上，光有那支函式沒人呼叫等於沒做。"""
    checks = []

    async def record():
        checks.append(True)

    async def no_wait(_):
        if checks:
            raise asyncio.CancelledError

    monkeypatch.setattr(ws_module.manager, "drop_revoked_guests", record)
    monkeypatch.setattr(ws_module.asyncio, "sleep", no_wait)
    ws_module.manager._connections["一條連線"] = None

    with pytest.raises(asyncio.CancelledError):
        asyncio.run(ws_module.broadcast_loop({}))
    assert checks
