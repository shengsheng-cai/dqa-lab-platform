"""
測試沒在跑的時間（暫停、後端關掉、電腦睡眠）不能算進保持與常溫穩定。

以前保持 1 小時的測試暫停一晚、中間重啟過，繼續之後馬上就結束；沒按暫停、只是後端關掉也一樣。
原因與做法寫在 device_state.py 的 _exclude_idle_time。

跑的是真的模擬器迴圈、真的落盤與還原，只有時鐘是假的（一輪當作 2 秒）。不用 test_device_steps.py
的 _Clock，因為它繞過迴圈：重啟會消失的累計就放在迴圈裡，暫停時不推進也是迴圈決定的。
"""
import asyncio
import datetime
import json
from typing import NamedTuple

import pytest

from app.device_state import DeviceStateManager
from app.simulator import data_simulator
from app.utils import device_free_at

DEVICE = "CH-01"
SOP = {
    "high_temperature": 85.0, "low_temperature": -40.0, "dwell_time_hours": 1, "cycles": 1,
    "ramp_rate": 60.0,
}
TICK_SECONDS = 2


class _Hold(NamedTuple):
    before: str  # 進入這段保持的前一個相位
    temperature: float
    phase: str
    minutes: int


DWELL_HIGH = _Hold("ramp_to_high", 85.0, "dwell_high", 60)
DWELL_LOW = _Hold("ramp_to_low2", -40.0, "dwell_low", 60)
STABILIZE = _Hold("ramp_to_ambient", 25.0, "stabilize", 30)


class _Backend:
    """可以關掉再開的後端，時間由測試推進。"""

    def __init__(self):
        self.now = datetime.datetime(2026, 12, 24)
        self.states: DeviceStateManager | None = None
        self._simulator: asyncio.Task | None = None
        self._go = asyncio.Semaphore(0)
        self._ticked = asyncio.Semaphore(0)

    @property
    def now_utc(self):
        return self.now.replace(tzinfo=datetime.timezone.utc)

    async def sleep(self, _seconds):
        self._ticked.release()
        await self._go.acquire()

    async def boot(self, states=None):
        """開後端；沒給狀態就從資料庫還原，等於重啟。"""
        if self._simulator is not None:
            self._simulator.cancel()
            await asyncio.gather(self._simulator, return_exceptions=True)
        self.states = states or DeviceStateManager.restore([DEVICE])
        self._simulator = asyncio.create_task(data_simulator(self.states))
        await self._ticked.acquire()

    async def run(self, minutes):
        for _ in range(int(minutes * 60 / TICK_SECONDS)):
            self.now += datetime.timedelta(seconds=TICK_SECONDS)
            self._go.release()
            await self._ticked.acquire()

    async def toggle_pause(self, expected):
        assert (await self.states.pause(DEVICE)).after["status"] == expected

    def wait_hours(self, hours):
        self.now += datetime.timedelta(hours=hours)

    def expected_end(self):
        return device_free_at(dict(self.states[DEVICE]), self.now_utc)

    async def minutes_until_leaving(self, phase):
        for minutes in range(1, 200):
            await self.run(1)
            if self.states[DEVICE]["sim_phase"] != phase:
                return minutes
        raise AssertionError(f"跑了 200 分鐘還在 {phase}")


@pytest.fixture()
def play(lab, monkeypatch):
    """照劇本跑：從剛進入保持的那一刻開始，把 _Backend 交給測試操作。

    lab 在這裡只用來擋住真的資料庫與推播。
    """
    def _play(hold, script):
        async def _run():
            backend = _Backend()
            monkeypatch.setattr("app.simulator._now_utc_naive", lambda: backend.now)
            monkeypatch.setattr("app.device_state._now_utc_naive", lambda: backend.now)
            monkeypatch.setattr("app.device_state._now_utc", lambda: backend.now_utc)
            monkeypatch.setattr("app.simulator.asyncio.sleep", backend.sleep)
            await backend.boot(DeviceStateManager({DEVICE: {
                "status": "RUNNING", "standard_id": "x", "sim_phase": hold.before,
                "sim_cycle": 0, "temperature": hold.temperature, "humidity": 50.0,
                "started_at": backend.now_utc,
                "active_sop_json": json.dumps(SOP),
            }}))
            assert backend.states[DEVICE]["sim_phase"] == hold.phase
            return await script(backend, hold.phase)

        return asyncio.run(_run())

    monkeypatch.setattr("app.simulator.get_ramp_rate", lambda _id: 60.0)
    monkeypatch.setattr("app.simulator.get_standard", lambda _id: SOP)
    return _play


ALL_HOLDS = pytest.mark.parametrize("hold", [DWELL_HIGH, DWELL_LOW, STABILIZE], ids=lambda h: h.phase)


@ALL_HOLDS
def test_restart_while_paused_keeps_remaining_time(play, hold):
    """保持 20 分鐘後暫停 20 小時，中間重啟；繼續後要跑滿剩下的時間。"""
    async def script(backend, phase):
        await backend.run(20)
        await backend.toggle_pause("PAUSED")
        backend.wait_hours(10)
        await backend.boot()
        backend.wait_hours(10)
        await backend.toggle_pause("RUNNING")
        return await backend.minutes_until_leaving(phase)

    assert play(hold, script) == pytest.approx(hold.minutes - 20, abs=1)


@ALL_HOLDS
def test_restart_after_resume_keeps_remaining_time(play, hold):
    """暫停過、已經繼續了才重啟：先前那段暫停一樣不能算進去。"""
    async def script(backend, phase):
        await backend.run(10)
        await backend.toggle_pause("PAUSED")
        backend.wait_hours(20)
        await backend.toggle_pause("RUNNING")
        await backend.run(10)
        await backend.boot()
        return await backend.minutes_until_leaving(phase)

    assert play(hold, script) == pytest.approx(hold.minutes - 20, abs=1)


def test_every_pause_in_the_same_hold_is_excluded(play):
    """同一段保持暫停兩次、重啟兩次，兩段暫停都不算。"""
    async def script(backend, phase):
        for _ in range(2):
            await backend.run(10)
            await backend.toggle_pause("PAUSED")
            backend.wait_hours(5)
            await backend.boot()
            await backend.toggle_pause("RUNNING")
        return await backend.minutes_until_leaving(phase)

    assert play(DWELL_HIGH, script) == pytest.approx(40, abs=1)


def test_pause_in_an_earlier_hold_does_not_lengthen_this_one(play):
    """高溫保持時暫停過，之後的低溫保持重啟，不能把前一段的暫停再扣一次而多跑。"""
    async def script(backend, phase):
        await backend.toggle_pause("PAUSED")
        backend.wait_hours(5)
        await backend.toggle_pause("RUNNING")
        await backend.minutes_until_leaving(phase)
        await backend.minutes_until_leaving("ramp_to_low2")
        assert backend.states[DEVICE]["sim_phase"] == "dwell_low"
        await backend.run(20)
        await backend.boot()
        return await backend.minutes_until_leaving("dwell_low")

    assert play(DWELL_HIGH, script) == pytest.approx(40, abs=2)


@ALL_HOLDS
def test_time_while_backend_is_off_is_not_counted(play, hold):
    """沒按暫停、後端自己關掉 2 小時：等於測試停在那裡，再開要跑滿剩下的時間。"""
    async def script(backend, phase):
        await backend.run(20)
        backend.wait_hours(2)
        await backend.boot()
        return await backend.minutes_until_leaving(phase)

    assert play(hold, script) == pytest.approx(hold.minutes - 20, abs=1)


def test_backend_off_twice_in_a_row_is_counted_once_each(play):
    """剛開起來還沒存檔又關掉：兩段關機時間各扣一次，不漏扣也不重複扣。"""
    async def script(backend, phase):
        await backend.run(20)
        for _ in range(2):
            backend.wait_hours(2)
            await backend.boot()
        return await backend.minutes_until_leaving(phase)

    assert play(DWELL_HIGH, script) == pytest.approx(40, abs=1)


@pytest.mark.parametrize("paused", [False, True], ids=["running", "paused"])
def test_expected_end_moves_back_by_the_time_backend_was_off(play, paused):
    """畫面與排程用的預計結束時間，要跟著往後移關機的時間；暫停中關機的不能扣兩次。"""
    async def script(backend, _phase):
        await backend.run(20)
        before = backend.expected_end()
        if paused:
            await backend.toggle_pause("PAUSED")
        backend.wait_hours(2)
        await backend.boot()
        if paused:
            await backend.toggle_pause("RUNNING")
        return (backend.expected_end() - before).total_seconds() / 3600

    assert play(DWELL_HIGH, script) == pytest.approx(2, abs=0.02)


@ALL_HOLDS
def test_time_while_computer_sleeps_is_not_counted(play, hold):
    """電腦睡眠時後端沒關、只是停住 2 小時：醒來後預計結束時間往後移，之後再重啟也要跑滿。"""
    async def script(backend, phase):
        await backend.run(10)
        before = backend.expected_end()
        backend.wait_hours(2)
        await backend.run(5)
        moved = (backend.expected_end() - before).total_seconds() / 3600
        await backend.boot()
        return moved, await backend.minutes_until_leaving(phase)

    moved, remaining = play(hold, script)
    assert moved == pytest.approx(2, abs=0.02)
    assert remaining == pytest.approx(hold.minutes - 15, abs=1)


@pytest.mark.parametrize("order", ["繼續後馬上睡眠", "睡醒馬上暫停"])
def test_sleep_right_next_to_a_pause_is_counted_once(play, order):
    """暫停與睡眠緊接著、中間模擬器一輪都沒跑到：兩段都要扣，而且各扣一次。"""
    async def script(backend, phase):
        await backend.run(15)
        before = backend.expected_end()
        if order == "繼續後馬上睡眠":
            await backend.toggle_pause("PAUSED")
            backend.wait_hours(3)
            await backend.run(1)
            await backend.toggle_pause("RUNNING")
            backend.wait_hours(2)
        else:
            backend.wait_hours(2)
            await backend.toggle_pause("PAUSED")
            await backend.run(1)
            backend.wait_hours(3)
            await backend.toggle_pause("RUNNING")
        await backend.run(1)
        moved = (backend.expected_end() - before).total_seconds() / 3600
        await backend.boot()
        return moved, await backend.minutes_until_leaving(phase)

    moved, remaining = play(DWELL_HIGH, script)
    assert moved == pytest.approx(5, abs=0.03)
    assert remaining == pytest.approx(44, abs=1)
