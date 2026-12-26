import os
import time
import hmac
import hashlib
import secrets
import datetime
import logging
import threading
from functools import lru_cache
from types import SimpleNamespace
from typing import NamedTuple, Optional
import bcrypt as _bcrypt
from fastapi import APIRouter, Depends, Request, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from sqlalchemy.exc import IntegrityError
from .models import SessionLocal, User, DemoToken
from .utils import _now_utc_naive
from .audit_log import log_audit

logger = logging.getLogger("auth")

# 只拿來簽訪客通行證，不能用來登入
DEMO_PASSWORD = os.getenv("DEMO_PASSWORD", "")

_fail_tracker: dict = {}
_fail_tracker_lock = threading.Lock()
_FAIL_TRACKER_MAXSIZE = 1000
_guest_hint_lock = threading.Lock()
_ws_ticket_lock = threading.Lock()


class WsTicket(NamedTuple):
    expires_at: float
    guest_credential: Optional[str]  # 訪客連線才有，之後要靠它回頭確認還有沒有效


_ws_tickets: dict[str, WsTicket] = {}

# 被別處登入換掉的 Token，只拿來說明原因，不能登入。放記憶體：後端重開就忘了，
# 那時改說一般的「已過期」，不影響安全
_replaced_tokens: dict[str, None] = {}
_REPLACED_TOKENS_MAXSIZE = 1000

# 訪客這次登入的編號 → 記到什麼時候。同一個編號再來一次不重複扣次數
_guest_attempts: dict[tuple[str, str], float] = {}
_guest_attempt_lock = threading.Lock()
GUEST_ATTEMPT_TTL_SECONDS = 600
_GUEST_ATTEMPTS_MAXSIZE = 1000

TOKEN_TTL = 8 * 60 * 60  # 8 小時
# 一鍵體驗至少要能用 8 小時。發的時候給 24 小時，剩不到 8 小時才換新的，
# 這樣同一個可以一直重複發，不用每按一次就多一筆。
GUEST_HINT_MIN_REMAINING = datetime.timedelta(hours=8)
GUEST_HINT_TTL = datetime.timedelta(hours=24)
WS_TICKET_TTL_SECONDS = 30
_WS_TICKET_MAXSIZE = 1000

SKIP_PATHS = {
    "/api/line/webhook",
    "/docs",
    "/openapi.json",
    "/health",
    "/api/auth/login",
    "/api/auth/demo-login",
    "/api/auth/guest-hint",
}
MAX_ATTEMPTS = 5
BCRYPT_MAX_BYTES = 72
BLOCK_SECONDS = 600

router = APIRouter(tags=["auth"])


# ---------- 密碼雜湊 ----------

def hash_password(password: str) -> str:
    return _bcrypt.hashpw(password.encode(), _bcrypt.gensalt()).decode()


def verify_password(password: str, hashed: str) -> bool:
    # bcrypt 只收 72 個位元組，超過會拋錯。這種密碼建不出來，所以一定是打錯；
    # 不能截短再比，不然前 72 個位元組對就算過
    if len(password.encode()) > BCRYPT_MAX_BYTES:
        return False
    return _bcrypt.checkpw(password.encode(), hashed.encode())


# ---------- Token（存 DB，重啟不失效）----------
def create_token(user: User, db) -> str:
    token = secrets.token_hex(32)
    now = _now_utc_naive()
    replaced = user.current_token
    still_valid = replaced and user.token_expires_at and user.token_expires_at > now
    user.current_token = token
    user.token_expires_at = now + datetime.timedelta(seconds=TOKEN_TTL)
    db.commit()
    if still_valid:
        while len(_replaced_tokens) >= _REPLACED_TOKENS_MAXSIZE:
            _replaced_tokens.pop(next(iter(_replaced_tokens)), None)
        _replaced_tokens[replaced] = None
    return token


def get_token_info(token: str) -> Optional[dict]:
    if not token:
        return None
    with SessionLocal() as db:
        user = (
            db.query(User)
            .filter(
                User.current_token == token,
                User.is_active,
            )
            .first()
        )
        if not user:
            return None
        if user.token_expires_at is None:
            return None
        expires = user.token_expires_at
        if expires.tzinfo is None:
            expires = expires.replace(tzinfo=datetime.timezone.utc)
        if expires < datetime.datetime.now(datetime.timezone.utc):
            return None
        return {"user_id": user.id, "role": user.role, "username": user.username}


def revoke_token(token: str):
    with SessionLocal() as db:
        user = db.query(User).filter(User.current_token == token).first()
        if user:
            user.current_token = None
            user.token_expires_at = None
            db.commit()


# ---------- Rate limiting ----------
# 管理員登入與訪客登入各算各的次數、各鎖各的，所以傳進來的 key 是「種類:IP」。
# 共用一份的話，一鍵訪客誰都能按，每猜幾次管理員密碼按一次就永遠鎖不住。
def _get_tracker(key: str) -> dict:
    now = time.time()
    tracker = _fail_tracker.get(key)
    if tracker is not None:
        tracker["last_seen"] = now
        return tracker

    if len(_fail_tracker) >= _FAIL_TRACKER_MAXSIZE:
        # 只淘汰目前「未封鎖中」的項目，避免誤刪仍在封鎖視窗內的 IP。
        non_blocked = [
            (k, v.get("last_seen", 0.0))
            for k, v in _fail_tracker.items()
            if v.get("blocked_until", 0.0) <= now
        ]
        non_blocked.sort(key=lambda item: item[1])
        for old_key, _ in non_blocked:
            _fail_tracker.pop(old_key, None)
            if len(_fail_tracker) < _FAIL_TRACKER_MAXSIZE:
                break

    if len(_fail_tracker) >= _FAIL_TRACKER_MAXSIZE:
        # 極端情況：全部都是封鎖中 IP。淘汰最接近解封的一筆，確保新 IP 可被持久追蹤。
        blocked = sorted(
            ((k, v.get("blocked_until", 0.0), v.get("last_seen", 0.0)) for k, v in _fail_tracker.items()),
            key=lambda item: (item[1], item[2]),
        )
        evicted_key = blocked[0][0]
        _fail_tracker.pop(evicted_key, None)
        logger.warning("rate limit tracker 已滿；淘汰封鎖中的 %s 以追蹤新來源", evicted_key)

    _fail_tracker[key] = {"count": 0, "blocked_until": 0.0, "last_seen": now}
    return _fail_tracker[key]


# ---------- Pydantic Schemas ----------

class UserMeResponse(BaseModel):
    id: int
    display_name: str
    role: str


class UserOut(UserMeResponse):
    is_active: bool
    created_at: Optional[str] = None


# ---------- 登入 API ----------
class LoginRequest(BaseModel):
    username: str
    password: str


class LoginResponse(BaseModel):
    token: str
    role: str
    display_name: str
    user_id: int


class WebSocketTicketResponse(BaseModel):
    ticket: str
    expires_in: int


@router.post("/api/auth/login", response_model=LoginResponse)
def login(body: LoginRequest, request: Request):
    # 先記一次、再去比對密碼，登入成功才清掉。比對要花時間，等比對完才記的話，
    # 同一瞬間送出的一大批請求都會看到「還沒滿 5 次」而一起放行。
    with _fail_tracker_lock:
        tracker = _get_tracker(f"login:{request.client.host}")
        now = time.time()

        if tracker["blocked_until"] > now:
            remaining = int(tracker["blocked_until"] - now)
            return JSONResponse(
                status_code=429, content={"detail": f"太多次錯誤，請 {remaining} 秒後再試"}
            )

        tracker["count"] += 1
        is_last_attempt = tracker["count"] >= MAX_ATTEMPTS
        if is_last_attempt:
            tracker["blocked_until"] = now + BLOCK_SECONDS
            tracker["count"] = 0

    try:
        with SessionLocal() as db:
            user = (
                db.query(User)
                .filter(User.username == body.username, User.is_active)
                .first()
            )

            if not user or not verify_password(body.password, user.hashed_password):
                if is_last_attempt:
                    return JSONResponse(
                        status_code=429, content={"detail": "錯誤次數過多，封鎖 10 分鐘"}
                    )
                return JSONResponse(status_code=401, content={"detail": "帳號或密碼錯誤"})

            token = create_token(user, db)
            tracker["count"] = 0
            tracker["blocked_until"] = 0.0
            return LoginResponse(
                token=token, role=user.role, display_name=user.display_name, user_id=user.id
            )
    except Exception:
        # 後端自己出錯不算打錯密碼，把剛才先記的那一次退回去
        with _fail_tracker_lock:
            if is_last_attempt:
                tracker["blocked_until"] = 0.0
                tracker["count"] = MAX_ATTEMPTS - 1
            else:
                tracker["count"] = max(tracker["count"] - 1, 0)
        raise


@router.post("/api/auth/logout")
def logout(request: Request):
    token = request.headers.get("X-User-Token", "")
    if token:
        revoke_token(token)
    return {"ok": True}


def _issue_ws_ticket(guest_credential: Optional[str] = None) -> str:
    """簽發短效、一次性的 WebSocket 握手憑證。"""
    now = time.monotonic()
    with _ws_ticket_lock:
        expired = [ticket for ticket, issued in _ws_tickets.items() if issued.expires_at < now]
        for ticket in expired:
            _ws_tickets.pop(ticket, None)

        if len(_ws_tickets) >= _WS_TICKET_MAXSIZE:
            # dict 保留插入順序；空間滿時淘汰最舊、尚未使用的 ticket。
            _ws_tickets.pop(next(iter(_ws_tickets)))

        ticket = secrets.token_hex(32)
        _ws_tickets[ticket] = WsTicket(now + WS_TICKET_TTL_SECONDS, guest_credential)
        return ticket


def consume_ws_ticket(ticket: str) -> Optional[WsTicket]:
    """原子地消耗 ticket；不論成功、過期或重放都不可再用。無效時回 None。"""
    if not ticket:
        return None
    now = time.monotonic()
    with _ws_ticket_lock:
        issued = _ws_tickets.pop(ticket, None)
    return issued if issued is not None and issued.expires_at >= now else None


@router.post("/api/auth/ws-ticket", response_model=WebSocketTicketResponse)
def create_ws_ticket(request: Request):
    """用現有 HTTP 認證換取 WebSocket 握手用的一次性 ticket。"""
    is_guest = current_user(request).role == "guest"
    return WebSocketTicketResponse(
        # 用 get：帳號的角色也可能被填成 guest，那種帶的是帳號 token，沒有訪客憑證
        ticket=_issue_ws_ticket(request.headers.get("X-Demo-Password") if is_guest else None),
        expires_in=WS_TICKET_TTL_SECONDS,
    )


@router.get("/api/auth/me", response_model=UserMeResponse)
def get_me(request: Request):
    user_id = current_user(request).user_id
    if not user_id:
        raise HTTPException(status_code=401, detail="未登入或訪客模式")
    with SessionLocal() as db:
        user = db.query(User).filter(User.id == user_id, User.is_active).first()
        if not user:
            raise HTTPException(status_code=401, detail="使用者不存在或已停用")
        return {
            "id": user.id,
            "display_name": user.display_name,
            "role": user.role,
        }


# ---------- 使用者管理（admin only）----------

def current_user(request) -> SimpleNamespace:
    """Return user_id, username, role from request.state."""
    return SimpleNamespace(
        user_id=getattr(request.state, "user_id", None),
        username=getattr(request.state, "username", None),
        role=getattr(request.state, "user_role", None),
    )


def require_admin(request: Request) -> SimpleNamespace:
    """驗證管理者權限，並回傳已驗證的操作者供寫入與 audit 共用。"""
    actor = current_user(request)
    if actor.role != "admin":
        raise HTTPException(status_code=403, detail="需要管理者權限")
    return actor


class UserCreateBody(BaseModel):
    display_name: str
    role: str = "admin"


class UserUpdateBody(BaseModel):
    display_name: Optional[str] = None
    role: Optional[str] = None
    is_active: Optional[bool] = None


def _require_text(value: Optional[str], label: str) -> None:
    """空白或只有空格就擋下。None 代表更新時沒有要改這一欄，不在這裡管。"""
    if value is not None and not value.strip():
        raise HTTPException(status_code=400, detail=f"{label}不能為空")


@router.get("/api/auth/users", response_model=list[UserOut])
def list_users(
    active_only: bool = False,
    _: None = Depends(require_admin),
):
    with SessionLocal() as db:
        query = db.query(User)
        if active_only:
            query = query.filter(User.is_active).order_by(User.display_name.asc())
        else:
            query = query.order_by(User.created_at.asc())
        users = query.all()
        return [
            {
                "id": u.id,
                "display_name": u.display_name,
                "role": u.role,
                "is_active": u.is_active,
                "created_at": u.created_at.isoformat() if u.created_at else None,
            }
            for u in users
        ]


@router.post("/api/auth/users", status_code=201, response_model=UserMeResponse)
def create_user(body: UserCreateBody, request: Request, _: None = Depends(require_admin)):
    _require_text(body.display_name, "姓名")
    _require_text(body.role, "角色")
    u = current_user(request)
    with SessionLocal() as db:
        # username 自動產生，這類使用者不需要登入
        username = f"user_{secrets.token_hex(4)}"
        # 密碼設隨機雜湊，無法用於登入
        dummy_pwd = hash_password(secrets.token_hex(16))
        user = User(
            username=username,
            display_name=body.display_name,
            hashed_password=dummy_pwd,
            role=body.role,
        )
        db.add(user)
        db.flush()
        log_audit(db, str(u.user_id or "unknown"), u.role, "CREATE", "user", user.id,
                  f"新增使用者：{user.display_name}（{user.role}）")
        db.commit()
        db.refresh(user)
        return {"id": user.id, "display_name": user.display_name, "role": user.role}


@router.patch("/api/auth/users/{user_id}")
def update_user(user_id: int, body: UserUpdateBody, request: Request, _: None = Depends(require_admin)):
    _require_text(body.display_name, "姓名")
    _require_text(body.role, "角色")
    u = current_user(request)
    with SessionLocal() as db:
        user = db.query(User).filter(User.id == user_id).first()
        if not user:
            raise HTTPException(status_code=404, detail="使用者不存在")
        changes = []
        if body.display_name is not None:
            user.display_name = body.display_name
            changes.append(f"名稱→{body.display_name}")
        if body.role is not None:
            if body.role != user.role:
                # 停用自己、改自己的角色都會立刻失去管理權限，沒有別的管理者就救不回來
                if user_id == u.user_id:
                    raise HTTPException(status_code=400, detail="無法變更自己的角色")
                changes.append(f"角色 {user.role}→{body.role}")
            user.role = body.role
        # 使用 __fields_set__ 檢測是否被顯式傳入（包括 null）
        if body.is_active is not None:
            if not body.is_active and user_id == u.user_id:
                raise HTTPException(status_code=400, detail="無法停用自己的帳號")
            user.is_active = body.is_active
            changes.append(f"啟用→{body.is_active}")
        log_audit(db, str(u.user_id or "unknown"), u.role, "UPDATE", "user", user_id,
                  f"更新使用者 #{user_id}：{'、'.join(changes) or '（無變更）'}")
        db.commit()
        return {"ok": True}


@router.delete("/api/auth/users/{user_id}")
def delete_user(user_id: int, request: Request, _: None = Depends(require_admin)):
    u = current_user(request)
    if user_id == u.user_id:
        raise HTTPException(status_code=400, detail="無法刪除自己的帳號")
    with SessionLocal() as db:
        user = db.query(User).filter(User.id == user_id).first()
        if not user:
            raise HTTPException(status_code=404, detail="使用者不存在")
        db.delete(user)
        log_audit(db, str(u.user_id or "unknown"), u.role, "DELETE", "user", user_id,
                  f"刪除使用者 #{user_id}（{user.display_name}）")
        db.commit()
        return {"ok": True}


@router.get("/api/auth/guest-hint")
def guest_hint():
    """供登入頁顯示一鍵體驗按鈕，DEMO_PASSWORD 有設定時回傳至少還能用 8 小時的 DB token。

    剩不到 8 小時的只是不再發給新的人，不能刪：先前拿到的人還在用，留到過期才清掉。
    """
    if not DEMO_PASSWORD:
        return {"token": None}

    with _guest_hint_lock:
        now = _now_utc_naive()
        with SessionLocal() as db:
            db.query(DemoToken).filter(
                DemoToken.label == "auto-hint",
                DemoToken.expires_at.is_not(None),
                DemoToken.expires_at < now,
            ).delete(synchronize_session=False)
            active_token = (
                db.query(DemoToken)
                .filter(
                    DemoToken.label == "auto-hint",
                    DemoToken.is_active,
                    DemoToken.expires_at.is_not(None),
                    DemoToken.expires_at >= now + GUEST_HINT_MIN_REMAINING,
                    DemoToken.max_uses.is_(None),
                )
                .order_by(DemoToken.created_at.desc())
                .first()
            )
            db.commit()
            if active_token:
                return {"token": active_token.token}

        for _ in range(3):
            token_str = _gen_demo_token()
            try:
                with SessionLocal() as db:
                    db.add(DemoToken(
                        token=token_str,
                        label="auto-hint",
                        expires_at=now + GUEST_HINT_TTL,
                    ))
                    db.commit()
                return {"token": token_str}
            except IntegrityError:
                continue

    raise HTTPException(status_code=500, detail="Token 生成失敗，請重試")


# ---------- Demo Token ----------

_DEMO_TOKEN_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"


def _gen_demo_token() -> str:
    return "".join(secrets.choice(_DEMO_TOKEN_CHARS) for _ in range(8))


class DemoTokenCreate(BaseModel):
    label: Optional[str] = None
    expires_days: Optional[int] = None  # None = 永不到期
    max_uses: Optional[int] = None      # None = 無限次


@router.get("/api/auth/demo-tokens")
def list_demo_tokens(_: None = Depends(require_admin)):
    with SessionLocal() as db:
        rows = db.query(DemoToken).order_by(DemoToken.created_at.desc()).all()
        now = datetime.datetime.now(datetime.timezone.utc)
        result = []
        for t in rows:
            expires_at = t.expires_at
            expired = (
                expires_at is not None
                and expires_at.replace(tzinfo=datetime.timezone.utc) < now
            )
            used_up = t.max_uses is not None and t.use_count >= t.max_uses
            result.append({
                "id": t.id,
                "token": t.token,
                "label": t.label,
                "expires_at": t.expires_at.isoformat() if t.expires_at else None,
                "max_uses": t.max_uses,
                "use_count": t.use_count,
                "is_active": t.is_active,
                "expired": expired,
                "used_up": used_up,
                "created_at": t.created_at.isoformat(),
            })
        return result


@router.post("/api/auth/demo-tokens")
def create_demo_token(req: DemoTokenCreate, request: Request, _: None = Depends(require_admin)):
    with SessionLocal() as db:
        expires_at = None
        if req.expires_days:
            expires_at = _now_utc_naive() + datetime.timedelta(days=req.expires_days)
        token_str = _gen_demo_token()
        # 確保唯一
        while db.query(DemoToken).filter(DemoToken.token == token_str).first():
            token_str = _gen_demo_token()
        u = current_user(request)
        t = DemoToken(
            token=token_str,
            label=req.label,
            created_by=u.user_id,
            expires_at=expires_at,
            max_uses=req.max_uses,
        )
        db.add(t)
        db.flush()
        log_audit(db, str(u.user_id or "unknown"), u.role, "CREATE", "demo_token", t.id,
                  f"建立訪客 Token：{req.label}")
        db.commit()
        db.refresh(t)
        return {
            "id": t.id,
            "token": t.token,
            "label": t.label,
            "expires_at": t.expires_at.isoformat() if t.expires_at else None,
            "max_uses": t.max_uses,
            "use_count": 0,
            "is_active": True,
        }


@router.delete("/api/auth/demo-tokens/{token_id}")
def delete_demo_token(token_id: int, request: Request, _: None = Depends(require_admin)):
    u = current_user(request)
    with SessionLocal() as db:
        t = db.query(DemoToken).filter(DemoToken.id == token_id).first()
        if not t:
            raise HTTPException(status_code=404, detail="Token 不存在")
        db.delete(t)
        log_audit(db, str(u.user_id or "unknown"), u.role, "DELETE", "demo_token", token_id,
                  f"刪除訪客 Token #{token_id}（{t.label}）")
        db.commit()
        return {"ok": True}


@router.patch("/api/auth/demo-tokens/{token_id}/toggle")
def toggle_demo_token(token_id: int, request: Request, _: None = Depends(require_admin)):
    u = current_user(request)
    with SessionLocal() as db:
        t = db.query(DemoToken).filter(DemoToken.id == token_id).first()
        if not t:
            raise HTTPException(status_code=404, detail="Token 不存在")
        t.is_active = not t.is_active
        log_audit(db, str(u.user_id or "unknown"), u.role, "TOGGLE", "demo_token", token_id,
                  f"訪客 Token #{token_id} → {'啟用' if t.is_active else '停用'}")
        db.commit()
        return {"id": t.id, "is_active": t.is_active}


@lru_cache(maxsize=1)
def _guest_pass_key(demo_password: str) -> bytes:
    # 刻意算得慢：拿到通行證的人可以離線一個一個猜 DEMO_PASSWORD，猜中就能自己造通行證，
    # 這讓每猜一次都要付代價。後端自己只算一次就記住。
    return hashlib.pbkdf2_hmac("sha256", demo_password.encode(), b"dqa-guest-pass", 600_000)


def _issue_guest_pass(token: str) -> str:
    """登入成功後發給訪客的通行證：token 加上一段只有後端算得出來的簽章。

    之後的請求只認通行證、不認 token 本身，否則次數用完的 token 不登入也能直接打 API。
    簽章是算出來的，不用存，所以後端重開之後已登入的人不必重登。
    """
    signature = hmac.new(_guest_pass_key(DEMO_PASSWORD), token.encode(), hashlib.sha256)
    return f"{token}.{signature.hexdigest()}"


def is_guest_credential_valid(credential: str) -> bool:
    """登入後的訪客現在還能不能用：通行證是後端簽的，而且 token 仍有效。"""
    token, separator, _ = credential.rpartition(".")
    # 用 bytes 比對：標頭可能帶非 ASCII 字元，compare_digest 對那種字串會直接拋例外
    if not separator or not hmac.compare_digest(
        credential.encode(), _issue_guest_pass(token).encode()
    ):
        return False
    return _is_demo_token_active(token)


def _is_demo_token_active(provided: str) -> bool:
    """token 有沒有過期、停用或刪除。

    這裡不看使用次數：次數只在登入時算（_use_demo_token）。在這裡也看的話，
    最後一個名額一用掉，所有正在用這個 token 的人會一起被踢出去。

    資料庫出錯時不要接住再回 False：查不到不等於無效，那樣會把還有效的人踢出去，
    還告訴他登入已過期。讓它照出錯處理（500），即時連線則留到下一輪再查。
    """
    with SessionLocal() as db:
        t = db.query(DemoToken).filter(
            DemoToken.token == provided,
            DemoToken.is_active,
        ).first()
        if not t:
            return False
        now = datetime.datetime.now(datetime.timezone.utc)
        if t.expires_at and t.expires_at.replace(tzinfo=datetime.timezone.utc) < now:
            return False
        return True


def _use_demo_token(provided: str) -> bool:
    """驗證訪客 token 並遞增 use_count（僅在登入時呼叫一次）。

    資料庫出錯一樣往外拋，不當成 token 打錯，也就不會記進錯誤次數。
    """
    with SessionLocal() as db:
        # 先驗證 token 是否有效（不遞增 use_count）
        t = db.query(DemoToken).filter(
            DemoToken.token == provided,
            DemoToken.is_active,
        ).first()
        if not t:
            return False
        now = datetime.datetime.now(datetime.timezone.utc)
        if t.expires_at and t.expires_at.replace(tzinfo=datetime.timezone.utc) < now:
            return False
        if t.max_uses is not None and t.use_count >= t.max_uses:
            return False

        # SQL-level atomic update，確保 use_count 遞增的原子性
        updated = (
            db.query(DemoToken)
            .filter(
                DemoToken.token == provided,
                DemoToken.is_active,
                DemoToken.max_uses.is_(None) | (DemoToken.use_count < DemoToken.max_uses)
            )
            .update({DemoToken.use_count: DemoToken.use_count + 1}, synchronize_session="fetch")
        )
        db.commit()
        return updated > 0


# ---------- 訪客登入端點 ----------

class DemoLoginRequest(BaseModel):
    token: str
    # 畫面給這次登入的編號。沒收到回應時會帶同一個再試，才不會白扣一次
    attempt_id: Optional[str] = Field(default=None, max_length=64)


def _enter_with_demo_token(token: str, attempt_id: Optional[str]) -> bool:
    """扣一次使用次數放人進來；同一次登入重試時只確認 token 還有效，不再扣。"""
    if not attempt_id:
        return _use_demo_token(token)
    # 整段鎖住：前一次可能還在處理，不等它的話會看不到紀錄而又扣一次
    with _guest_attempt_lock:
        now = time.monotonic()
        # dict 照放入順序排，所以最前面的最舊；過期的和超過上限的從那頭丟
        while _guest_attempts:
            oldest = next(iter(_guest_attempts))
            if _guest_attempts[oldest] >= now and len(_guest_attempts) < _GUEST_ATTEMPTS_MAXSIZE:
                break
            _guest_attempts.pop(oldest)
        if (token, attempt_id) in _guest_attempts:
            return _is_demo_token_active(token)
        entered = _use_demo_token(token)
        if entered:
            _guest_attempts[(token, attempt_id)] = now + GUEST_ATTEMPT_TTL_SECONDS
        return entered


class DemoLoginResponse(BaseModel):
    token: str  # 之後每次請求要帶的憑證，不是使用者輸入的那一串


@router.post("/api/auth/demo-login", response_model=DemoLoginResponse)
def demo_login(body: DemoLoginRequest, request: Request):
    # 這裡驗完才記次數，跟管理員登入不同：Token 是隨機 8 碼，同時多送幾次也猜不到
    with _fail_tracker_lock:
        tracker = _get_tracker(f"demo-login:{request.client.host}")
    now = time.time()

    if tracker["blocked_until"] > now:
        remaining = int(tracker["blocked_until"] - now)
        return JSONResponse(
            status_code=429, content={"detail": f"太多次錯誤，請 {remaining} 秒後再試"}
        )

    if _enter_with_demo_token(body.token, body.attempt_id):
        tracker["count"] = 0
        return DemoLoginResponse(token=_issue_guest_pass(body.token))

    tracker["count"] += 1
    if tracker["count"] >= MAX_ATTEMPTS:
        tracker["blocked_until"] = now + BLOCK_SECONDS
        tracker["count"] = 0
        return JSONResponse(status_code=429, content={"detail": "錯誤次數過多，封鎖 10 分鐘"})

    return JSONResponse(status_code=401, content={"detail": "Token 無效、已過期或已達使用上限"})


# ---------- Middleware ----------
async def auth_middleware(request: Request, call_next):
    # 非 API 路徑（前端 SPA 靜態檔案：/, /assets/*, /index.html 等）直接放行
    # 保護範圍僅限 /api/*；登入驗證由前端 LoginPage 把關
    if not request.url.path.startswith("/api/"):
        return await call_next(request)

    if any(request.url.path.startswith(p) for p in SKIP_PATHS):
        return await call_next(request)

    if request.method == "OPTIONS":
        return await call_next(request)

    # 檢查雙 token 攻擊（同時送 X-User-Token + X-Demo-Password 是衝突的）
    user_token = request.headers.get("X-User-Token", "")
    demo_token = request.headers.get("X-Demo-Password", "")
    if user_token and demo_token:
        logger.warning(f"[SECURITY] 雙 token 衝突（IP: {request.client.host}）：同時送 X-User-Token + X-Demo-Password")
        return JSONResponse(
            status_code=400, content={"detail": "不能同時使用帳號 Token 與訪客 Token"}
        )

    # 方式一：X-User-Token（帳號登入，查 DB）— 不受 DEMO_PASSWORD 是否設定影響
    if user_token:
        info = get_token_info(user_token)
        if info:
            request.state.user_role = info["role"]
            request.state.user_id = info["user_id"]
            request.state.username = info["username"]
            return await call_next(request)
        if user_token in _replaced_tokens:
            return JSONResponse(status_code=401, content={
                "detail": "這個帳號已在別處登入，請重新登入", "code": "signed_in_elsewhere",
            })
        return JSONResponse(
            status_code=401, content={"detail": "Token 無效或已過期，請重新登入"}
        )

    # 未設定 DEMO_PASSWORD 時放行（開發環境，未設定訪客認證）
    if not DEMO_PASSWORD:
        return await call_next(request)

    # 方式二：X-Demo-Password（訪客模式）
    # 只認登入時發的通行證；token 本身不算
    if demo_token:
        if is_guest_credential_valid(demo_token):
            request.state.user_role = "guest"
            request.state.user_id = None
            request.state.username = None
            return await call_next(request)
        # 通行證是假的，或 Token 已失效（過期/停用/刪除）
        return JSONResponse(status_code=401, content={"detail": "Token 已失效，請重新登入"})

    return JSONResponse(status_code=401, content={"detail": "未提供認證"})
