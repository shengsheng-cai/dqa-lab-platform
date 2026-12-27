"""共用 pytest fixtures"""
import asyncio
import uuid
from contextlib import ExitStack, contextmanager
from unittest.mock import patch

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.pool import QueuePool
from starlette.middleware.base import BaseHTTPMiddleware

from app.device_state import DeviceStateManager
from app.models import Base, User, configure_engine, make_session_factory
from app.simulator import data_simulator


def _make_memory_db():
    """建一個 in-memory SQLite（含所有表）並回傳 (engine, sessionmaker)。

    用具名 shared-cache 讓每條 thread 使用獨立連線，但仍看見同一個 in-memory DB。
    URI 的 uri=true 必須放在 SQLAlchemy URL 裡；否則 file:... 會被當成實體檔名。
    QueuePool 避免 StaticPool 把同一條 sqlite3 連線同時交給多條 thread。
    三個 fixture（db / api_client / patched_session）共用這一份建置，避免逐檔漂移。
    資料庫的壽命綁在連線上：撐住它的是 create_all 用完還留在池子裡的那條，換成
    NullPool 之類不留連線的池子，表會憑空消失。
    用完由呼叫端負責 engine.dispose()：連線全關，這個具名 DB 就跟著消失，不必 drop_all。
    連線設定跟正式環境用同一份：少了外鍵檢查，測試會放行正式環境擋得下來的孤兒資料；
    少了存檔失敗後的退回，重試的測試會跟正式環境走不同的路。session 的設定同理。
    """
    engine = create_engine(
        f"sqlite:///file:dqa_test_{uuid.uuid4().hex}?mode=memory&cache=shared&uri=true",
        connect_args={"check_same_thread": False},
        poolclass=QueuePool,
    )
    configure_engine(engine)
    Base.metadata.create_all(engine)
    return engine, make_session_factory(engine)


def _seed_user(Session, user_id: int, username: str | None = None, role: str = "admin") -> None:
    """把「目前登入者」補進資料庫。

    測試常直接指定一個 user_id 當登入者，但沒建對應的人；外鍵檢查打開後，handler 一把
    這個 id 寫進 created_by／applicant_user_id 就會被擋下來。
    """
    with Session() as session:
        name = username or f"user_{user_id}"
        session.add(
            User(
                id=user_id,
                username=name,
                display_name=name,
                hashed_password="x",
                role=role,
            )
        )
        session.commit()


@pytest.fixture()
def db():
    """每個測試一個全新的 in-memory SQLite，測試結束後自動清除。"""
    engine, Session = _make_memory_db()
    session = Session()
    yield session
    session.close()
    engine.dispose()


@pytest.fixture()
def api_client():
    """回傳 context-manager factory：建 in-memory SQLite + role 注入的 TestClient。

    收斂原本 test_fixtures_api / test_maintenance / test_schedule_conflict 各自複製的
    「engine + patch module.SessionLocal + RoleMiddleware + TestClient」建置。

    用法：
        with api_client(module, router, role="admin") as (client, Session):
            resp = client.post(...)

    - module.SessionLocal 導向測試 session，離開 context 還原並清庫
    - role / user_id / username 為 None 時該欄位不注入（沿用 handler 的 getattr 預設）
    - 有給 user_id 就在庫裡建出這個人：外鍵檢查是開的，handler 把它寫進 created_by
      之類的欄位時，資料庫裡沒有這個人就會被擋下來
    - app_state：需掛在 app.state 的額外物件（如排程用的 AICM_CACHE）
    - yield (client, Session)：只需要 client 的呼叫端解包後忽略 Session 即可
    """
    @contextmanager
    def _make(module, router, *, role="admin", user_id=None, username=None, app_state=None):
        # 只 patch 傳入的單一 module；跨多模組寫 DB 的流程請改用 patched_session。
        engine, TestSession = _make_memory_db()
        if user_id is not None:
            _seed_user(TestSession, user_id, username, role or "admin")
        original_session = module.SessionLocal
        module.SessionLocal = lambda: TestSession()  # type: ignore[assignment]

        app = FastAPI()

        class RoleMiddleware(BaseHTTPMiddleware):
            async def dispatch(self, request: Request, call_next):
                if role is not None:
                    request.state.user_role = role
                if user_id is not None:
                    request.state.user_id = user_id
                if username is not None:
                    request.state.username = username
                return await call_next(request)

        app.add_middleware(RoleMiddleware)
        app.include_router(router)
        for key, value in (app_state or {}).items():
            setattr(app.state, key, value)
        if not hasattr(app.state, "DEVICE_STATE"):
            raw_cache = getattr(app.state, "AICM_CACHE", {})
            states = DeviceStateManager(raw_cache)
            app.state.DEVICE_STATE = states
            app.state.AICM_CACHE = states

        try:
            with TestClient(app) as client:
                yield client, TestSession
        finally:
            module.SessionLocal = original_session  # type: ignore[assignment]
            engine.dispose()

    return _make


@pytest.fixture()
def patched_session():
    """回傳 context-manager factory：建 in-memory SQLite 並對傳入的多個模組
    一次 patch 掉 SessionLocal，離開時還原並清庫。給「直接呼叫函式、不經 HTTP」的測試用。

    多模組一起 patch 是重點：一個啟動流程常跨 schedule_service / sop / utils 三個模組寫 DB，
    漏 patch 任一個，那個模組就會寫進真實的 aicm.db。集中在這裡就不會逐檔漏。

    用法：
        with patched_session("app.schedule_service", "app.sop", "app.device_state") as Session:
            ...
    """
    @contextmanager
    def _make(*module_paths):
        engine, TestSession = _make_memory_db()
        with ExitStack() as stack:
            for module_path in module_paths:
                stack.enter_context(patch(f"{module_path}.SessionLocal", TestSession))
            try:
                yield TestSession
            finally:
                engine.dispose()

    return _make


@pytest.fixture()
def lab(patched_session, monkeypatch):
    """CH-01、CH-02 兩台待機設備加上真的路由，回傳 (client, Session, states)。

    給「啟動、操作、停止一次測試」這類跨模組的流程用。這條流程多一個會寫資料庫的模組時，
    要補進下面的清單，漏掉的那個會寫進真實的 aicm.db。
    """
    from app.devices import router as devices_router
    from app.fixtures import router as fixtures_router
    from app.schedules import router as schedules_router
    from app.sop import router as sop_router

    async def _no_push(*_a, **_kw):
        return None

    for module in ("devices", "schedules", "simulator"):
        monkeypatch.setattr(f"app.{module}.push_message", _no_push)
    with patched_session(
        "app.schedule_service", "app.sop", "app.device_state", "app.utils",
        "app.schedules", "app.devices", "app.simulator", "app.fixtures",
    ) as Session:
        states = DeviceStateManager({
            device_id: {"status": "IDLE", "temperature": 25.0, "humidity": 55.0}
            for device_id in ("CH-01", "CH-02")
        })
        app = FastAPI()

        class AdminMiddleware(BaseHTTPMiddleware):
            async def dispatch(self, request: Request, call_next):
                request.state.user_role = "admin"
                return await call_next(request)

        app.add_middleware(AdminMiddleware)
        app.include_router(sop_router)
        app.include_router(devices_router)
        app.include_router(schedules_router)
        app.include_router(fixtures_router)
        app.state.DEVICE_STATE = states
        app.state.AICM_CACHE = states
        yield TestClient(app), Session, states


class _TickDone(Exception):
    """模擬器跑完一輪、準備睡一秒時丟出來，讓測試停在這裡。"""


@pytest.fixture()
def simulator_tick(monkeypatch):
    """回傳 (跑一輪真的模擬器迴圈, 這段期間推播的內容)。"""
    pushed: list[str] = []

    async def _record_push(text):
        pushed.append(text)

    async def _no_wait(seconds):
        if seconds == 1:
            raise _TickDone

    async def _one_tick(states):
        with pytest.raises(_TickDone):
            await data_simulator(states)
        # 推播是另外開的工作，等它們跑完才看得到有沒有推
        await asyncio.gather(*(asyncio.all_tasks() - {asyncio.current_task()}))

    def tick(states):
        with monkeypatch.context() as patch:
            patch.setattr("app.simulator.asyncio.sleep", _no_wait)
            asyncio.run(_one_tick(states))

    monkeypatch.setattr("app.simulator.push_message", _record_push)
    return tick, pushed
