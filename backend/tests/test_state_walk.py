"""
從一筆待審核的排程開始，在每個走得到的狀態上把每個操作都做一次，直到沒有新狀態為止。

其他測試各自守一條路徑，這裡守的是「沒有想到的那條路」：不論照什麼順序操作，都要成立四件事——
不會走進死路、排程結束後治具都釋放、離開緊急停止只能經過確認、每筆執行紀錄都有正確的結束時間。

範圍是一台設備、一筆兩個條件的排程、一件治具，走真的路由與真的模擬器迴圈。
只看這四件事，所以不影響它們的操作（勾步驟、手動模式、跳相位）不在清單裡。
某個狀態不允許的操作也照樣送出：被擋下來的，也不能偷偷改到東西。
"""
import asyncio
import datetime
import json
import sqlite3
from collections import deque
from collections.abc import Mapping
from dataclasses import dataclass

import pytest

from app.device_state import DeviceStateManager
from app.models import Fixture, FixtureLoan, Schedule, ScheduleFixture, ScheduleStatus, SopExecution
from app.schedule_service import auto_advance_schedules
from app.utils import _now_utc_naive

DEVICE = "CH-01"
CONDITIONS = ("iec60068_ab_-40_16h", "iec60068_ba_+85_16h")
CLOSED = (ScheduleStatus.DONE, ScheduleStatus.CANCELLED, None)  # None 是排程已經刪掉
CONFIRM_SAFE = "正常停止"  # 緊急停止後的「確認安全，開始降溫」也是送到這裡
# 不靠人放棄或直接改成已完成，測試照正常流程也要走得完
GIVE_UP = ("取消排程", "刪除排程", "直接改成已完成")
# 遠多於實際走得到的數量。超過代表某個操作每做一次就多出一筆，不停下來會永遠走不完
MAX_STATES = 1000


@dataclass(frozen=True)
class Test:
    """一次測試：啟動時建的那一列，以及結束（或提早存檔）時另外存的結果。"""
    __test__ = False
    execution_id: int
    ended_at: datetime.datetime | None
    results: tuple[datetime.datetime | None, ...]


@dataclass(frozen=True)
class State:
    device: str
    active_execution_id: int | None
    schedule: str | None
    condition_index: int | None
    is_due: bool
    loans: tuple[str, ...]
    tests: tuple[Test, ...]

    @property
    def key(self):
        """兩個狀態之後會發生的事一樣，就算同一個；以前跑過幾次、幾點結束不影響之後。"""
        return (
            self.device, self.schedule, self.condition_index, self.is_due, self.loans,
            tuple(
                (test.ended_at is None, len(test.results))
                for test in self.tests if test.execution_id == self.active_execution_id
            ),
        )


@dataclass(frozen=True)
class Step:
    path: tuple[str, ...]  # 從頭走到這裡做過的操作，最後一個就是這一步
    before: State
    after: State
    started_at: datetime.datetime
    finished_at: datetime.datetime
    refused: bool

    @property
    def action(self) -> str:
        return self.path[-1]


class World:
    """真的後端，加上「存檔與讀檔」：每個操作都從同一個起點做，不用每次從頭重走。"""

    def __init__(self, client, Session, tick):
        self.client, self.Session, self.tick = client, Session, tick
        start = _now_utc_naive()
        with Session() as db:
            schedule = Schedule(
                project_number="P-001", sample_name="樣品", standard="IEC 60068",
                conditions=json.dumps(CONDITIONS), status=ScheduleStatus.PENDING,
            )
            fixture = Fixture(interface_type="USB", form_factor="Dongle", total_quantity=1, shortage=0)
            db.add_all([schedule, fixture])
            db.flush()
            db.add(ScheduleFixture(schedule_id=schedule.id, fixture_id=fixture.id, quantity=1))
            db.commit()
            self.schedule_id, self.fixture_id = schedule.id, fixture.id

        schedule_url = f"/api/schedules/{self.schedule_id}"

        def post(url, **body):
            return lambda: client.post(url, json=body)

        def patch(**body):
            return lambda: client.patch(schedule_url, json=body)

        def slot(starts_in: datetime.timedelta):
            begin = start + starts_in
            return {
                "device_id": DEVICE, "start_time": f"{begin.isoformat()}Z",
                "end_time": f"{(begin + datetime.timedelta(hours=40)).isoformat()}Z",
            }

        now, tomorrow = slot(datetime.timedelta(minutes=-1)), slot(datetime.timedelta(days=1))

        self.actions = {
            "確認排程（現在開始）": patch(status="已確認", **now),
            "確認排程（明天開始）": patch(status="已確認", **tomorrow),
            "時段改到現在": patch(**now),
            "時段改到明天": patch(**tomorrow),
            "立即開始": post(f"{schedule_url}/start"),
            "直接改成進行中": patch(status="進行中"),
            "確認條件": post(f"{schedule_url}/confirm-condition"),
            "取消排程": patch(status="已取消"),
            "直接改成已完成": patch(status="已完成"),
            "刪除排程": lambda: client.delete(schedule_url),
            "排程器補啟動": lambda: asyncio.run(auto_advance_schedules(self.states)),
            "設備頁啟動": post("/start", device_id=DEVICE, sop_id=CONDITIONS[0], operator="甲"),
            "暫停或繼續": post(f"/api/stop/{DEVICE}/pause"),
            CONFIRM_SAFE: post(f"/api/stop/{DEVICE}/normal"),
            "緊急停止": post(f"/api/stop/{DEVICE}/emergency"),
            "先存結果": post(f"/api/devices/{DEVICE}/save-result"),
            "單獨歸還治具": post("/api/fixtures/loans/1/return", return_condition="normal"),
            "刪除治具": lambda: client.delete(f"/api/fixtures/{self.fixture_id}"),
            "設備跑完或降完溫": self._let_device_finish,
        }

    @property
    def states(self) -> DeviceStateManager:
        return self.client.app.state.DEVICE_STATE

    def _let_device_finish(self):
        """把執行中的推到最後一刻、收尾中的降到常溫，再讓模擬器跑一輪；其他狀態只跑那一輪。"""
        asyncio.run(self.states.advance(
            DEVICE, expected_statuses=("RUNNING",), temperature=25.0, sim_phase="stabilize", jumped=True,
            stab_start=(_now_utc_naive() - datetime.timedelta(minutes=31)).isoformat(),
        ))
        asyncio.run(self.states.advance(DEVICE, expected_statuses=("FINISHING",), temperature=25.0))
        self.tick(self.states)

    def _copy_database(self, saved: sqlite3.Connection, *, load: bool) -> None:
        with self.Session() as db:
            live = db.connection().connection.driver_connection
            source, target = (saved, live) if load else (live, saved)
            source.backup(target)

    def save(self) -> tuple[sqlite3.Connection, dict[str, Mapping]]:
        saved = sqlite3.connect(":memory:", check_same_thread=False)
        self._copy_database(saved, load=False)
        return saved, dict(self.states)

    def load(self, saved: tuple[sqlite3.Connection, dict[str, Mapping]]) -> None:
        database, devices = saved
        self._copy_database(database, load=True)
        states = DeviceStateManager(devices)
        self.client.app.state.DEVICE_STATE = self.client.app.state.AICM_CACHE = states

    def look(self) -> State:
        device = self.states[DEVICE]
        with self.Session() as db:
            schedule = db.get(Schedule, self.schedule_id)
            rows = db.query(SopExecution).order_by(SopExecution.id).all()
            # 同一次測試的幾列開始時間相同，第一列是啟動時建的
            runs: dict[datetime.datetime, list[SopExecution]] = {}
            for row in rows:
                runs.setdefault(row.test_started_at, []).append(row)
            return State(
                device=device["status"],
                active_execution_id=device.get("active_execution_id"),
                schedule=schedule and schedule.status,
                condition_index=schedule and schedule.current_condition_index,
                is_due=bool(schedule and schedule.start_time and schedule.start_time <= _now_utc_naive()),
                loans=tuple(status for (status,) in db.query(FixtureLoan.status).order_by(FixtureLoan.id)),
                tests=tuple(
                    Test(started.id, started.test_ended_at, tuple(row.test_ended_at for row in results))
                    for started, *results in runs.values()
                ),
            )


def _walk(world: World) -> list[Step]:
    first = world.look()
    seen = {first.key}
    queue = deque([((), first, world.save())])
    steps = []
    while queue:
        path, before, saved = queue.popleft()
        for name, act in world.actions.items():
            world.load(saved)
            started_at = _now_utc_naive()
            response = act()
            # 格式不對的請求還沒進到要測的程式就被退回，等於沒做過這個操作
            assert response is None or response.status_code != 422, f"{name}：{response.text}"
            step = Step(
                (*path, name), before, world.look(), started_at, _now_utc_naive(),
                refused=response is not None and response.status_code >= 400,
            )
            steps.append(step)
            if step.after.key not in seen:
                seen.add(step.after.key)
                assert len(seen) <= MAX_STATES, f"狀態多到走不完，最後走到：{' → '.join(step.path)}"
                queue.append((step.path, step.after, world.save()))
        saved[0].close()
    return steps


_walked: list[Step] = []


@pytest.fixture()
def steps(lab, simulator_tick) -> list[Step]:
    """走過的每一步。走一遍要幾秒，結果是不會再變的紀錄，所以這個檔案的測試共用同一份。"""
    if not _walked:
        client, Session, _states = lab
        tick, _pushed = simulator_tick
        with client:  # 幾千個請求共用同一個執行緒，不用每次重開
            _walked.extend(_walk(World(client, Session, tick)))
    return _walked


def _assert_none(bad: list[Step]) -> None:
    """有違反就列出操作最少的那條路徑，照著做就能重現。"""
    if bad:
        step = min(bad, key=lambda step: len(step.path))
        pytest.fail(f"{len(bad)} 步違反，最短的是：{' → '.join(step.path)}\n{step.before}\n{step.after}")


def _can_reach(steps: list[Step], goal) -> set:
    """走得到 goal 的所有狀態。"""
    came_from: dict = {}
    for step in steps:
        came_from.setdefault(step.after.key, set()).add(step.before.key)
    reached = {step.after.key for step in steps if goal(step.after)}
    queue = deque(reached)
    while queue:
        for key in came_from.get(queue.popleft(), set()) - reached:
            reached.add(key)
            queue.append(key)
    return reached


def test_walk_visits_every_device_and_schedule_status(steps):
    """走得不夠遠的話，下面幾條會因為沒東西可查而通過。"""
    assert {step.after.device for step in steps} == {"IDLE", "RUNNING", "PAUSED", "FINISHING", "EMERGENCY"}
    # 「異常」要排程資料壞掉才會出現，照正常操作走不到
    assert {step.after.schedule for step in steps} == {*ScheduleStatus, None} - {ScheduleStatus.ERROR}
    assert {step.after.condition_index for step in steps} == {None, 0, 1, 2}


def test_refused_operations_change_nothing(steps):
    refused = [step for step in steps if step.refused]
    assert refused
    _assert_none([step for step in refused if step.before != step.after])


def test_no_state_is_a_dead_end(steps):
    """每個狀態都走得回「設備待機、排程已結束」；沒結束的排程不用取消，也都還能正常做完。"""
    closed = _can_reach(steps, lambda state: state.device == "IDLE" and state.schedule in CLOSED)
    _assert_none([step for step in steps if step.after.key not in closed])

    working = [step for step in steps if step.action not in GIVE_UP]
    done = _can_reach(
        working, lambda state: state.device == "IDLE" and state.schedule == ScheduleStatus.DONE,
    )
    _assert_none([
        step for step in steps
        if step.after.schedule not in CLOSED and step.after.key not in done
    ])


def test_fixtures_are_held_only_while_the_schedule_is_open(steps):
    held = {
        ScheduleStatus.PENDING: (),
        ScheduleStatus.CONFIRMED: ("reserved",),
        ScheduleStatus.RUNNING: ("loaned",),
    }
    _assert_none([
        step for step in steps
        if tuple(loan for loan in step.after.loans if loan in ("reserved", "loaned"))
        != held.get(step.after.schedule, ())
    ])


def test_emergency_stop_only_ends_by_confirming_it_is_safe(steps):
    leaving = [step for step in steps if step.before.device == "EMERGENCY" and step.after.device != "EMERGENCY"]
    assert leaving
    _assert_none([
        step for step in leaving
        if step.action != CONFIRM_SAFE or step.after.device != "FINISHING"
    ])


def _end_times_are_right(step: Step) -> bool:
    before = {test.execution_id: test.ended_at for test in step.before.tests}
    after = {test.execution_id: test.ended_at for test in step.after.tests}
    running = step.after.active_execution_id if step.after.device in ("RUNNING", "PAUSED") else None
    # 還在跑的那次沒有結束時間，其他每一次都有
    if [test_id for test_id, ended_at in after.items() if ended_at is None] != ([running] if running else []):
        return False
    for test in step.after.tests:
        previous = before.get(test.execution_id)
        if previous is not None:
            if test.ended_at != previous:  # 結束過的不能再改
                return False
        elif test.ended_at is not None and not step.started_at <= test.ended_at <= step.finished_at:
            return False
        # 結束的測試剛好有一份結果，結束時間跟啟動那一列相同
        if test.ended_at is not None and test.results != (test.ended_at,):
            return False
    return before.keys() <= after.keys()


def test_every_execution_ends_exactly_when_its_test_ends(steps):
    _assert_none([step for step in steps if not _end_times_are_right(step)])
