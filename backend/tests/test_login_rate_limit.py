"""
登入失敗鎖定的端點行為。

「連錯 5 次鎖 10 分鐘」原本只有規則檔用一句話描述，程式碼裡沒有任何測試守著，
改壞不會有東西紅。這裡把它釘住。

鎖定只擋登入，已經登入的人照常使用。管理員登入與訪客登入各算各的：一鍵訪客誰都能按，
共用同一個次數的話，每猜幾次管理員密碼按一次就永遠鎖不住。來源位址認不認得出是誰，由 test_deploy_config.py 守著。
"""
import time
from concurrent.futures import ThreadPoolExecutor

import bcrypt
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.middleware.base import BaseHTTPMiddleware

import app.auth as auth_module
from app.models import DemoToken, User

PASSWORD = "correct-horse"
GUEST_TOKEN = "GUEST001"

# 正式環境的雜湊成本是 12，算一次要 0.2 秒，而這個檔案會驗二十幾次密碼。成本記在
# 雜湊字串本身，所以調低它不會繞過任何東西：真的端點、真的 verify_password、真的
# bcrypt 比對都照跑，只是少做幾輪延展。密碼錯的時候一樣會錯。
_STORED_HASH = bcrypt.hashpw(PASSWORD.encode(), bcrypt.gensalt(rounds=4)).decode()


@pytest.fixture()
def login_client(patched_session, monkeypatch):
    """掛真的登入端點與 auth middleware，DB 走 in-memory。"""
    monkeypatch.setattr(auth_module, "DEMO_PASSWORD", "test-signing-key")
    auth_module._fail_tracker.clear()

    with patched_session("app.auth") as Session:
        with Session() as db:
            db.add(
                User(
                    id=1,
                    username="admin",
                    display_name="管理者",
                    hashed_password=_STORED_HASH,
                    role="admin",
                )
            )
            db.add(DemoToken(token=GUEST_TOKEN))
            db.commit()

        app = FastAPI()

        @app.get("/api/protected-read")
        def protected_read():
            return {"ok": True}

        app.include_router(auth_module.router)
        app.add_middleware(BaseHTTPMiddleware, dispatch=auth_module.auth_middleware)

        with TestClient(app) as client:
            yield client

    auth_module._fail_tracker.clear()


def _login(client, password=PASSWORD):
    return client.post("/api/auth/login", json={"username": "admin", "password": password})


def _guest_login(client, token=GUEST_TOKEN):
    return client.post("/api/auth/demo-login", json={"token": token})


def _read(client, headers=None):
    return client.get("/api/protected-read", headers=headers)


# 同一條規則兩種登入都要成立
both_logins = pytest.mark.parametrize("attempt", [_login, _guest_login])
each_against_the_other = pytest.mark.parametrize(
    "attempt, other", [(_login, _guest_login), (_guest_login, _login)]
)


def _fail_just_short_of_a_block(client, attempt):
    for _ in range(auth_module.MAX_ATTEMPTS - 1):
        assert attempt(client, "wrong").status_code == 401


def _fail_until_blocked(client, attempt):
    _fail_just_short_of_a_block(client, attempt)
    blocked = attempt(client, "wrong")
    assert blocked.status_code == 429
    return blocked


def test_repeated_wrong_passwords_end_in_a_block(login_client):
    """前幾次是 401，第 MAX_ATTEMPTS 次才轉成 429。"""
    blocked = _fail_until_blocked(login_client, _login)
    assert "封鎖" in blocked.json()["detail"]


def test_correct_password_is_still_refused_while_blocked(login_client):
    """封鎖期間連正確密碼都進不去，所以鎖住的十分鐘是真的沒有路。"""
    _fail_until_blocked(login_client, _login)

    refused = _login(login_client)
    assert refused.status_code == 429
    assert "秒後再試" in refused.json()["detail"]


@both_logins
def test_successful_login_clears_the_failure_count(login_client, attempt):
    """成功一次就歸零，否則偶爾打錯的人會被慢慢累積到封鎖。"""
    _fail_just_short_of_a_block(login_client, attempt)

    assert attempt(login_client).status_code == 200

    # 再錯滿 MAX_ATTEMPTS - 1 次都還是 401，證明計數真的回到 0，不只是掉到門檻以下
    _fail_just_short_of_a_block(login_client, attempt)


@both_logins
def test_block_lifts_when_the_time_is_up(login_client, monkeypatch, attempt):
    """鎖定時間一到就能登入，不用重開後端。"""
    _fail_until_blocked(login_client, attempt)
    assert attempt(login_client).status_code == 429

    later = time.time() + auth_module.BLOCK_SECONDS + 1
    monkeypatch.setattr(auth_module.time, "time", lambda: later)
    assert attempt(login_client).status_code == 200


@both_logins
def test_block_leaves_logged_in_people_alone(login_client, attempt):
    """鎖的是登入。同一個 IP 上已經登入的管理員與訪客都不受影響。"""
    admin = {"X-User-Token": _login(login_client).json()["token"]}
    guest = {"X-Demo-Password": _guest_login(login_client).json()["token"]}

    _fail_until_blocked(login_client, attempt)

    assert _read(login_client, admin).status_code == 200
    assert _read(login_client, guest).status_code == 200


@both_logins
def test_normal_use_does_not_clear_the_failure_count(login_client, attempt):
    """同一個 IP 有人正常使用時，猜密碼的次數照樣累積。"""
    admin = {"X-User-Token": _login(login_client).json()["token"]}
    guest = {"X-Demo-Password": _guest_login(login_client).json()["token"]}

    codes = []
    for _ in range(auth_module.MAX_ATTEMPTS):
        assert _read(login_client, admin).status_code == 200
        assert _read(login_client, guest).status_code == 200
        codes.append(attempt(login_client, "wrong").status_code)

    assert codes == [401] * (auth_module.MAX_ATTEMPTS - 1) + [429]


@each_against_the_other
def test_the_other_kind_of_login_does_not_clear_the_count(login_client, attempt, other):
    """一鍵訪客誰都能按，不能拿它把猜管理員密碼的次數洗掉；反過來也一樣。"""
    _fail_just_short_of_a_block(login_client, attempt)

    assert other(login_client).status_code == 200

    assert attempt(login_client, "wrong").status_code == 429


@each_against_the_other
def test_block_covers_only_its_own_kind_of_login(login_client, attempt, other):
    """有人猜錯管理員密碼，不該害同一個 IP 的訪客進不來；反過來也一樣。"""
    _fail_until_blocked(login_client, attempt)
    assert other(login_client).status_code == 200


def test_simultaneous_guesses_cannot_get_past_the_limit(login_client, monkeypatch):
    """同一瞬間送很多次也只比對得到 MAX_ATTEMPTS 次密碼，不能趁次數還沒加上去多猜。"""
    compared = []

    def slow_verify(password, hashed):
        compared.append(password)
        time.sleep(0.05)  # 真的比對約 0.2 秒，其他請求就是在這段時間裡擠進來的
        return False

    monkeypatch.setattr(auth_module, "verify_password", slow_verify)
    with ThreadPoolExecutor(max_workers=20) as executor:
        codes = list(executor.map(lambda _: _login(login_client, "wrong").status_code, range(20)))

    assert len(compared) == auth_module.MAX_ATTEMPTS
    assert codes.count(401) == auth_module.MAX_ATTEMPTS - 1
    assert codes.count(429) == 20 - (auth_module.MAX_ATTEMPTS - 1)


def test_correct_password_on_the_last_attempt_still_gets_in(login_client):
    """第 5 次才打對要進得去，而且不留下鎖定。"""
    _fail_just_short_of_a_block(login_client, _login)

    assert _login(login_client).status_code == 200
    assert _login(login_client).status_code == 200


@pytest.mark.parametrize("password", ["a" * 100, "密" * 30], ids=["英數", "中文"])
def test_overlong_password_counts_as_a_wrong_one(login_client, password):
    """bcrypt 只收 72 個位元組，超過會拋錯。那也是打錯密碼，要回 401 並照樣累積到封鎖。"""
    codes = [_login(login_client, password).status_code for _ in range(auth_module.MAX_ATTEMPTS)]
    assert codes == [401] * (auth_module.MAX_ATTEMPTS - 1) + [429]


def test_server_errors_do_not_count_as_wrong_passwords(login_client, monkeypatch):
    """後端自己出錯不算打錯密碼：先前真的打錯的次數不變，恢復後正確密碼進得去。"""
    _fail_just_short_of_a_block(login_client, _login)

    def broken(password, hashed):
        raise RuntimeError("資料庫連不上")

    with monkeypatch.context() as patch:
        patch.setattr(auth_module, "verify_password", broken)
        for _ in range(auth_module.MAX_ATTEMPTS):
            with pytest.raises(RuntimeError):
                _login(login_client)

    tracker = auth_module._get_tracker("login:testclient")
    assert tracker["count"] == auth_module.MAX_ATTEMPTS - 1
    assert _login(login_client).status_code == 200


def test_database_errors_do_not_count_as_wrong_guest_tokens(login_client, monkeypatch):
    """資料庫壞了查不到，不等於 Token 是錯的：要照出錯處理，不說無效，也不累積到封鎖。"""
    guest = {"X-Demo-Password": _guest_login(login_client).json()["token"]}
    _fail_just_short_of_a_block(login_client, _guest_login)

    def broken():
        raise RuntimeError("資料庫連不上")

    with monkeypatch.context() as patch:
        patch.setattr(auth_module, "SessionLocal", broken)
        for _ in range(auth_module.MAX_ATTEMPTS):
            with pytest.raises(RuntimeError):
                _guest_login(login_client)
        # 已經登入的人也一樣：回 401 的話，畫面會把他踢出去並說登入已過期
        with pytest.raises(RuntimeError):
            _read(login_client, guest)

    assert _read(login_client, guest).status_code == 200
    # 先前真的打錯的次數還在，再錯一次就鎖
    assert _guest_login(login_client, "wrong").status_code == 429


def test_token_replaced_by_another_login_says_so(login_client):
    """別處登入會讓前一個 Token 作廢，要說得出是這個原因；自己登出或亂填的不算。"""
    first = _login(login_client).json()["token"]
    second = _login(login_client).json()["token"]

    kicked = _read(login_client, {"X-User-Token": first})
    assert kicked.status_code == 401
    assert kicked.json()["code"] == "signed_in_elsewhere"

    login_client.post("/api/auth/logout", headers={"X-User-Token": second})
    _login(login_client)
    for token in (second, "made-up"):
        assert "code" not in _read(login_client, {"X-User-Token": token}).json()


def test_requests_without_credentials_never_block_logins(login_client):
    """沒帶憑證就打 API 一律 401，打再多次也不影響登入。"""
    codes = {_read(login_client).status_code for _ in range(auth_module.MAX_ATTEMPTS * 2)}
    assert codes == {401}

    assert _login(login_client).status_code == 200
    assert _guest_login(login_client).status_code == 200
