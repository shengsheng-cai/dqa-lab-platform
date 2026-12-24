"""WebSocket 短效 ticket 的認證邊界，以及訪客失效後切斷已開的連線。"""

import asyncio
from concurrent.futures import ThreadPoolExecutor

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
    monkeypatch.setattr(auth_module, "DEMO_PASSWORD", "test-master-key")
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


def _issue_ticket(client: TestClient) -> str:
    response = client.post(
        "/api/auth/ws-ticket",
        headers={"X-Demo-Password": "test-master-key"},
    )
    assert response.status_code == 200
    assert response.json()["expires_in"] == auth_module.WS_TICKET_TTL_SECONDS
    return response.json()["ticket"]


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
    with ws_client.db_session() as db:
        db.add_all([DemoToken(token="DISABLED"), DemoToken(token="STAYS001")])
        db.commit()

    def open_feed(credential):
        response = ws_client.post(
            "/api/auth/ws-ticket", headers={"X-Demo-Password": credential}
        )
        return ws_client.websocket_connect(
            "/ws/devices",
            subprotocols=[ws_module._TICKET_PROTOCOL_PREFIX + response.json()["ticket"]],
        )

    def enter(token):
        return ws_client.post("/api/auth/demo-login", json={"token": token}).json()["token"]

    with (
        open_feed(enter("DISABLED")) as disabled,
        open_feed(enter("STAYS001")) as other_guest,
        open_feed("test-master-key") as master,
    ):
        feeds = (disabled, other_guest, master)
        for feed in feeds:
            feed.receive_json()

        ws_client.portal.call(ws_module.manager.drop_revoked_guests)
        assert ws_module.manager.count == 3

        with ws_client.db_session() as db:
            db.query(DemoToken).filter(DemoToken.token == "DISABLED").one().is_active = False
            db.commit()
        ws_client.portal.call(ws_module.manager.drop_revoked_guests)

        with pytest.raises(WebSocketDisconnect) as exc_info:
            disabled.receive_json()
        assert exc_info.value.code == 4001

        ws_client.portal.call(ws_module.manager.broadcast, [{"device_id": "CH-02"}])
        for feed in (other_guest, master):
            assert feed.receive_json() == [{"device_id": "CH-02"}]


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
