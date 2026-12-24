"""訪客 Token 的登入、使用次數與唯讀存取回歸測試。"""

import datetime
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi import Depends, FastAPI, Request
from fastapi.testclient import TestClient
from starlette.middleware.base import BaseHTTPMiddleware

import app.auth as auth_module
from app.models import DemoToken
from app.utils import _now_utc_naive

SIGNING_KEY = "test-signing-key"


@pytest.fixture()
def guest_app(patched_session, monkeypatch):
    """以真實 auth middleware 驗證一鍵登入後的後續 API 請求。"""
    monkeypatch.setattr(auth_module, "DEMO_PASSWORD", SIGNING_KEY)
    auth_module._fail_tracker.clear()

    with patched_session("app.auth") as Session:
        app = FastAPI()

        @app.get("/api/protected-read")
        def protected_read(request: Request):
            return {"role": getattr(request.state, "user_role", None)}

        @app.post("/api/protected-write")
        def protected_write(_: None = Depends(auth_module.require_admin)):
            return {"ok": True}

        app.include_router(auth_module.router)
        app.add_middleware(BaseHTTPMiddleware, dispatch=auth_module.auth_middleware)

        with TestClient(app) as client:
            yield client, Session

    auth_module._fail_tracker.clear()


def test_one_click_guest_can_read_after_login_but_cannot_write(guest_app):
    client, Session = guest_app

    hint_response = client.get("/api/auth/guest-hint")
    assert hint_response.status_code == 200
    token = hint_response.json()["token"]

    login_response = client.post("/api/auth/demo-login", json={"token": token})
    assert login_response.status_code == 200

    headers = {"X-Demo-Password": login_response.json()["token"]}
    read_response = client.get("/api/protected-read", headers=headers)
    write_response = client.post("/api/protected-write", headers=headers)

    assert read_response.status_code == 200
    assert read_response.json() == {"role": "guest"}
    assert write_response.status_code == 403
    assert write_response.json() == {"detail": "需要管理者權限"}

    with Session() as db:
        saved = db.query(DemoToken).filter(DemoToken.token == token).one()
        assert saved.max_uses is None
        assert saved.use_count == 1


def test_guest_hint_reuses_active_auto_token_and_only_removes_expired_auto_tokens(guest_app):
    client, Session = guest_app
    now = _now_utc_naive()

    with Session() as db:
        db.add_all([
            DemoToken(
                token="ACTIVE01",
                label="auto-hint",
                expires_at=now + datetime.timedelta(hours=9),
            ),
            DemoToken(
                token="EXPIRED1",
                label="auto-hint",
                expires_at=now - datetime.timedelta(minutes=1),
            ),
            DemoToken(
                token="MANUAL01",
                label="manual",
                expires_at=now - datetime.timedelta(minutes=1),
            ),
        ])
        db.commit()

    response = client.get("/api/auth/guest-hint")
    assert response.status_code == 200
    returned_token = response.json()["token"]

    with Session() as db:
        tokens = {row.token: row for row in db.query(DemoToken).all()}

    assert "ACTIVE01" in tokens
    assert "EXPIRED1" not in tokens
    assert "MANUAL01" in tokens
    assert returned_token == "ACTIVE01"
    assert set(tokens) == {"ACTIVE01", "MANUAL01"}

    repeated_response = client.get("/api/auth/guest-hint")
    assert repeated_response.json()["token"] == "ACTIVE01"
    with Session() as db:
        assert db.query(DemoToken).count() == 2


def _hint(client):
    response = client.get("/api/auth/guest-hint")
    assert response.status_code == 200
    return response.json()["token"]


def test_one_click_guest_gets_at_least_eight_hours(guest_app):
    """庫裡只剩一個快到期的時候，拿到的仍要夠用 8 小時，而且不會每按一次就多一筆。"""
    client, Session = guest_app
    _add_token(
        Session, label="auto-hint", expires_at=_now_utc_naive() + datetime.timedelta(minutes=2)
    )

    token = _hint(client)

    with Session() as db:
        rows = {row.token: row.expires_at for row in db.query(DemoToken).all()}
    assert rows[token] - _now_utc_naive() >= datetime.timedelta(hours=8)
    # 快到期的那個還有人在用，換新的時候不能順便刪掉它
    assert set(rows) == {"LIMITED1", token}

    assert [_hint(client) for _ in range(3)] == [token] * 3
    with Session() as db:
        assert db.query(DemoToken).count() == 2


def test_concurrent_guest_hint_requests_share_one_token(guest_app):
    client, Session = guest_app

    with ThreadPoolExecutor(max_workers=8) as executor:
        responses = list(executor.map(lambda _: client.get("/api/auth/guest-hint"), range(8)))

    assert all(response.status_code == 200 for response in responses)
    tokens = {response.json()["token"] for response in responses}
    assert len(tokens) == 1
    with Session() as db:
        assert db.query(DemoToken).filter(DemoToken.label == "auto-hint").count() == 1


def _add_token(Session, **fields):
    with Session() as db:
        db.add(DemoToken(token="LIMITED1", **fields))
        db.commit()


def _login(client):
    return client.post("/api/auth/demo-login", json={"token": "LIMITED1"})


def _enter(client):
    """登入並拿回之後要帶的通行證。"""
    response = _login(client)
    assert response.status_code == 200
    return response.json()["token"]


def _read(client, credential):
    return client.get(
        "/api/protected-read", headers={"X-Demo-Password": credential}
    ).status_code


def _ws_ticket(client, credential):
    return client.post(
        "/api/auth/ws-ticket", headers={"X-Demo-Password": credential}
    ).status_code


@pytest.mark.parametrize("max_uses", [1, 2])
def test_use_limit_only_counts_logins_and_never_kicks_out_who_is_already_in(guest_app, max_uses):
    """次數用完只擋下一個要登入的人；已經進來的人照常讀資料、照常接即時連線。"""
    client, Session = guest_app
    _add_token(Session, max_uses=max_uses)

    passes = [_enter(client) for _ in range(max_uses)]

    assert _login(client).status_code == 401
    for guest_pass in passes:
        assert _read(client, guest_pass) == 200
        assert _ws_ticket(client, guest_pass) == 200

    with Session() as db:
        assert db.query(DemoToken).one().use_count == max_uses


def test_retrying_the_same_login_does_not_spend_another_use(guest_app):
    """回應沒送到時畫面會用同一個編號再試。那是同一次登入，不能又扣一次，把只有一次的人擋在外面。"""
    client, Session = guest_app
    _add_token(Session, max_uses=1)

    def attempt(attempt_id):
        return client.post(
            "/api/auth/demo-login", json={"token": "LIMITED1", "attempt_id": attempt_id}
        ).status_code

    # 同時送也一樣：前一次可能還沒處理完，人就再按了
    with ThreadPoolExecutor(max_workers=4) as executor:
        assert list(executor.map(attempt, ["same"] * 4)) == [200] * 4
    with Session() as db:
        assert db.query(DemoToken).one().use_count == 1

    assert attempt("another") == 401

    # 編號只免扣次數，停用的 Token 照樣進不來
    with Session() as db:
        db.query(DemoToken).update({DemoToken.is_active: False})
        db.commit()
    assert attempt("same") == 401


def test_token_itself_opens_nothing_without_logging_in(guest_app):
    """不登入、直接拿 Token 打 API 一律不通，次數用完前後都一樣，否則次數等於繞得過去。"""
    client, Session = guest_app
    _add_token(Session, max_uses=1)

    assert _read(client, "LIMITED1") == 401
    assert _ws_ticket(client, "LIMITED1") == 401

    _enter(client)  # 唯一的名額用掉了
    assert _read(client, "LIMITED1") == 401
    assert _ws_ticket(client, "LIMITED1") == 401


def test_signing_key_is_not_a_login(guest_app):
    """DEMO_PASSWORD 只用來簽通行證。以前它本身就能登入，沒有期限、不能停用，還能在標頭裡一直猜。"""
    client, _ = guest_app

    response = client.post("/api/auth/demo-login", json={"token": SIGNING_KEY})
    assert response.status_code == 401
    assert _read(client, SIGNING_KEY) == 401
    assert _ws_ticket(client, SIGNING_KEY) == 401


def test_forged_or_transplanted_pass_is_rejected(guest_app):
    """通行證後面那段只有後端算得出來：改掉、拿掉、接到別張 Token 上都不通。"""
    client, Session = guest_app
    _add_token(Session)
    guest_pass = _enter(client)
    with Session() as db:
        db.add(DemoToken(token="OTHER001"))
        db.commit()
    signature = guest_pass.removeprefix("LIMITED1.")
    assert signature != guest_pass

    for forged in ("LIMITED1.", "LIMITED1." + "0" * len(signature), f"OTHER001.{signature}", "."):
        assert _read(client, forged) == 401
    # 標頭裡可以塞任何位元組，不能因此變成伺服器錯誤
    assert client.get(
        "/api/protected-read", headers={"X-Demo-Password": b"LIMITED1.\xe9\xff"}
    ).status_code == 401


@pytest.mark.parametrize("ended_by", ["expired", "disabled", "deleted"])
def test_logged_in_guest_is_rejected_once_token_is_no_longer_valid(guest_app, ended_by):
    client, Session = guest_app
    _add_token(Session, max_uses=1)
    guest_pass = _enter(client)
    assert _read(client, guest_pass) == 200

    with Session() as db:
        row = db.query(DemoToken).one()
        if ended_by == "expired":
            row.expires_at = _now_utc_naive() - datetime.timedelta(minutes=1)
        elif ended_by == "disabled":
            row.is_active = False
        else:
            db.delete(row)
        db.commit()

    assert _read(client, guest_pass) == 401
    assert _ws_ticket(client, guest_pass) == 401
    assert _login(client).status_code == 401
