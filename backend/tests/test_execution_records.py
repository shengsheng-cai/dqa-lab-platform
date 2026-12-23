"""
執行紀錄的結束時間要跟著「這一次測試」走。

報告只撈開始到結束之間的溫度。停止時沒寫結束時間，那份報告就沒有數據；更糟的是
緊急停止以前找的是「這台設備第一筆沒結束的」，會把結束時間寫到更早的那筆，於是舊報告
混進新測試的溫度，新報告反而是空的。

全部走真的路由：啟動、正常停止、緊急停止、取消排程。
"""
import asyncio
import datetime

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
from starlette.middleware.base import BaseHTTPMiddleware

from app.device_state import DeviceStateManager
from app.devices import router as devices_router
from app.models import DeviceData, Schedule, ScheduleStatus, SopExecution
from app.reports import _fetch_execution_data
from app.schedules import router as schedules_router
from app.sop import router as sop_router
from app.utils import _now_utc_naive

DEVICE = "CH-01"
SOP_ID = "iec60068_ab_-40_16h"


@pytest.fixture()
def lab(patched_session, monkeypatch):
    """一台待機設備加上真的路由，回傳 (client, Session, states)。"""
    async def _no_push(*_a, **_kw):
        return None

    monkeypatch.setattr("app.devices.push_message", _no_push)
    with patched_session(
        "app.schedule_service", "app.sop", "app.device_state", "app.utils",
        "app.schedules", "app.devices",
    ) as Session:
        states = DeviceStateManager(
            {DEVICE: {"status": "IDLE", "temperature": 25.0, "humidity": 55.0}}
        )
        app = FastAPI()

        class AdminMiddleware(BaseHTTPMiddleware):
            async def dispatch(self, request: Request, call_next):
                request.state.user_role = "admin"
                return await call_next(request)

        app.add_middleware(AdminMiddleware)
        app.include_router(sop_router)
        app.include_router(devices_router)
        app.include_router(schedules_router)
        app.state.DEVICE_STATE = states
        app.state.AICM_CACHE = states
        yield TestClient(app), Session, states


def _ok(resp):
    assert resp.status_code == 200, resp.text
    return resp


def _start(client):
    _ok(client.post("/start", json={"device_id": DEVICE, "sop_id": SOP_ID, "operator": "甲"}))


def _cool_down(states):
    """降溫走完、回到待機（正式環境由模擬器做這一步）。"""
    result = asyncio.run(states.advance(DEVICE, temperature=25.0, complete=True))
    assert result.after["status"] == "IDLE"


def _executions(Session) -> list[SopExecution]:
    with Session() as db:
        return db.query(SopExecution).order_by(SopExecution.id).all()


def _first_ended_at(Session) -> datetime.datetime | None:
    return _executions(Session)[0].test_ended_at


def _add_reading(Session, temperature: float) -> None:
    with Session() as db:
        db.add(DeviceData(
            device_id=DEVICE, temperature=temperature, humidity=50.0,
            timestamp=_now_utc_naive(),
        ))
        db.commit()


@pytest.mark.parametrize("paused", [False, True], ids=["執行中", "暫停中"])
@pytest.mark.parametrize("action", ["normal", "emergency"])
def test_stopping_ends_the_execution_when_the_button_is_pressed(lab, action, paused):
    """結束時間是按下停止的那一刻，不是降完溫才寫，之後的收尾也不得改動它。"""
    client, Session, states = lab
    _start(client)
    if paused:
        _ok(client.post(f"/api/stop/{DEVICE}/pause"))

    before = _now_utc_naive()
    _ok(client.post(f"/api/stop/{DEVICE}/{action}"))
    after = _now_utc_naive()

    ended_at = _first_ended_at(Session)
    assert ended_at is not None
    assert before <= ended_at <= after

    if action == "emergency":
        _ok(client.post(f"/api/stop/{DEVICE}/normal"))  # 確認安全，開始降溫
    _cool_down(states)
    assert _first_ended_at(Session) == ended_at


def test_emergency_during_cooldown_keeps_the_original_end_time(lab):
    client, Session, _states = lab
    _start(client)
    _ok(client.post(f"/api/stop/{DEVICE}/normal"))
    ended_at = _first_ended_at(Session)
    assert ended_at is not None

    _ok(client.post(f"/api/stop/{DEVICE}/emergency"))

    assert _first_ended_at(Session) == ended_at


@pytest.mark.parametrize("how", ["cancel", "delete", "done"])
def test_closing_a_running_schedule_ends_its_execution(lab, how):
    client, Session, states = lab
    now = _now_utc_naive()
    with Session() as db:
        schedule = Schedule(
            project_number="P-001", sample_name="樣品", standard="IEC 60068",
            device_id=DEVICE, conditions=f'["{SOP_ID}"]', status=ScheduleStatus.CONFIRMED,
            start_time=now - datetime.timedelta(minutes=1),
            end_time=now + datetime.timedelta(hours=20),
        )
        db.add(schedule)
        db.commit()
        sid = schedule.id
    _ok(client.post(f"/api/schedules/{sid}/start"))

    if how == "delete":
        _ok(client.delete(f"/api/schedules/{sid}"))
    else:
        status = ScheduleStatus.CANCELLED if how == "cancel" else ScheduleStatus.DONE
        _ok(client.patch(f"/api/schedules/{sid}", json={"status": status}))

    assert states[DEVICE]["status"] == "FINISHING"
    assert _first_ended_at(Session) is not None


def test_each_report_only_covers_its_own_run(lab):
    """正常停止後再跑一次並緊急停止：兩份報告各自只有自己那次的溫度。"""
    client, Session, states = lab
    _start(client)
    _add_reading(Session, -40.0)
    _ok(client.post(f"/api/stop/{DEVICE}/normal"))
    _cool_down(states)
    first_ended_at = _first_ended_at(Session)

    _start(client)
    _add_reading(Session, 85.0)
    _ok(client.post(f"/api/stop/{DEVICE}/emergency"))

    first, second = _executions(Session)
    assert first.test_ended_at == first_ended_at
    with Session() as db:
        temperatures = [
            [r.temperature for r in _fetch_execution_data(e.id, db)[2]]
            for e in (first, second)
        ]
    assert temperatures == [[-40.0], [85.0]]


@pytest.mark.parametrize("action", ["normal", "emergency"])
def test_stopping_ignores_an_older_unfinished_execution(lab, action):
    """修正前留下的紀錄可能一直沒有結束時間，停止時不得把這次的時間寫過去。"""
    client, Session, _states = lab
    with Session() as db:
        db.add(SopExecution(
            sop_id=SOP_ID, device_id=DEVICE,
            test_started_at=_now_utc_naive() - datetime.timedelta(days=3),
        ))
        db.commit()
    _start(client)

    _ok(client.post(f"/api/stop/{DEVICE}/{action}"))

    old, current = _executions(Session)
    assert old.test_ended_at is None
    assert current.test_ended_at is not None
