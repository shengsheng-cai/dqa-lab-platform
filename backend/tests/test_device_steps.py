"""
步驟勾選與手動模式由後端記，每台設備各記各的。

以前這兩件事都放在瀏覽器裡：自動步驟要有人開著設備頁才會打勾，幾個瀏覽器同時看會各記一份，
手動模式的開關則是五台共用一個。這裡驗後端那一份：
- 自動步驟跟著模擬器真的走到哪裡打勾，沒做到的不打勾
- 人工勾選、取消、手動模式走真的路由，重啟後還在
"""
import asyncio
import datetime
import json

import pytest

from app.device_state import DeviceStateManager
from app.devices import build_device_list
from app.models import DeviceState
from app.simulator import (
    _apply_simulated_item_with_retry, _sim_handle_running, phases_of_condition,
)
from app.standards import STANDARDS_AND_SOPS

DEVICE = "CH-01"
OTHER = "CH-02"
COLD = "iec60068_ab_-40_16h"  # 單溫，五步全自動
CYCLE = "iec60068_nb_-40_+85_5cycle"  # 雙溫五循環，六步全自動
BY_HAND = "iec60068_ad_-25_48h"  # 五步全部人工勾


def _ok(resp):
    assert resp.status_code == 200, resp.text
    return resp.json()


def _start(client, sop_id, device=DEVICE):
    _ok(client.post("/start", json={"device_id": device, "sop_id": sop_id, "operator": "甲"}))


def _tick_step(client, step_id, completed, device=DEVICE):
    return client.post(
        f"/api/devices/{device}/progress", json={"step_id": step_id, "completed": completed},
    )


def _set_manual(client, enabled, device=DEVICE):
    return client.post(f"/api/devices/{device}/manual-mode", json={"enabled": enabled})


class _Clock:
    """把模擬器往前推，一步當作一分鐘；走的是模擬器本來的那兩支函式。"""

    def __init__(self, states, device=DEVICE):
        self.states = states
        self.device = device
        self.now = datetime.datetime(2026, 12, 24)
        self.dwell_start: dict = {}
        self.dwell_elapsed: dict = {}

    def step(self):
        asyncio.run(self._step())

    async def _step(self):
        item = dict(self.states[self.device])
        phase = item.get("sim_phase")
        self.now += datetime.timedelta(minutes=1)

        await _sim_handle_running(
            self.device, item, self.now, self.dwell_start, self.dwell_elapsed, 60.0,
        )
        assert await _apply_simulated_item_with_retry(
            self.states, self.device, item,
            expected_status="RUNNING", expected_sim_phase=phase,
        ) is not None

    def run_until(self, reached, limit=20_000):
        async def _run():
            for _ in range(limit):
                if reached(self.states[self.device]):
                    return
                await self._step()
            raise AssertionError(f"推了 {limit} 步還沒到，停在 {self.states[self.device]['sim_phase']}")

        asyncio.run(_run())

    def run_to(self, phase):
        self.run_until(lambda item: item["sim_phase"] == phase)


def _done(states, device=DEVICE) -> list[int]:
    return list(states[device]["completed_step_ids"])


# ── 自動步驟 ─────────────────────────────────────────────────────────────────


def test_single_temperature_steps_follow_the_simulator(lab):
    """沒有人開著畫面，步驟也照真的走到哪裡打勾。"""
    client, _Session, states = lab
    _start(client, COLD)
    clock = _Clock(states)
    assert _done(states) == []

    clock.step()
    assert _done(states) == [1]
    clock.run_to("dwell_high")
    assert _done(states) == [1, 2]
    clock.run_until(lambda item: item["dwell_half_fired"])
    assert _done(states) == [1, 2, 3]
    clock.run_to("ramp_to_ambient")
    assert _done(states) == [1, 2, 3, 4, 5]
    clock.run_to("done")
    assert _done(states) == [1, 2, 3, 4, 5]


def test_cycle_steps_follow_the_simulator(lab):
    client, _Session, states = lab
    _start(client, CYCLE)
    clock = _Clock(states)

    clock.run_to("dwell_high")
    assert _done(states) == [1, 2]
    clock.run_to("ramp_to_low2")
    assert _done(states) == [1, 2]
    clock.run_to("dwell_low")
    assert _done(states) == [1, 2, 3]
    clock.run_until(lambda item: item["sim_cycle"] == 2)
    assert _done(states) == [1, 2, 3], "五圈才做完兩圈，還沒過半"
    clock.run_until(lambda item: item["sim_cycle"] == 3)
    assert _done(states) == [1, 2, 3, 4]
    clock.run_to("ramp_to_ambient")
    assert _done(states) == [1, 2, 3, 4, 5, 6]


@pytest.mark.parametrize("sop_id", sorted(STANDARDS_AND_SOPS))
def test_every_condition_finishes_with_all_auto_steps_done(lab, sop_id):
    """每個測試條件自然跑完，自動步驟都要打滿、人工步驟一個都不能代勾。

    順路記下真的經過哪些相位：手動跳相位只准跳到這些，多一個少一個都不對。
    """
    client, _Session, states = lab
    _start(client, sop_id)
    passed = []

    def finished(item):
        if item["sim_phase"] not in passed:
            passed.append(item["sim_phase"])
        return item["sim_phase"] == "done"

    _Clock(states).run_until(finished)

    assert ["idle", *phases_of_condition(sop_id), "stabilize", "done"] == passed

    auto = [s["step_id"] for s in STANDARDS_AND_SOPS[sop_id]["steps"] if s.get("auto_trigger")]
    assert _done(states) == auto


@pytest.mark.parametrize("sop_id", [COLD, CYCLE])
def test_ending_early_only_keeps_steps_that_really_happened(lab, sop_id):
    """提前結束會直接跳到回常溫，被跳過的停留與循環不得算成做過。"""
    client, _Session, states = lab
    _start(client, sop_id)
    clock = _Clock(states)
    clock.run_to("dwell_high")

    _ok(client.post(f"/api/devices/{DEVICE}/set-phase", json={"phase": "ramp_to_ambient"}))

    assert _done(states) == [1, 2]
    clock.run_to("done")
    assert _done(states) == [1, 2]


def test_jumping_to_a_dwell_waits_for_the_temperature(lab):
    """跳到停留的當下溫度還沒到，要等到了才算「達到目標溫度」。"""
    client, _Session, states = lab
    _start(client, COLD)
    clock = _Clock(states)
    clock.step()

    _ok(client.post(f"/api/devices/{DEVICE}/set-phase", json={"phase": "dwell_high"}))
    assert _done(states) == [1]
    clock.step()
    assert _done(states) == [1, 2]


@pytest.mark.parametrize("sop_id, missing", [
    ("iec60068_ba_+85_16h", ["ramp_to_low", "ramp_to_low2", "dwell_low"]),
    (COLD, ["ramp_to_high", "ramp_to_low2", "dwell_low"]),
    ("iec60068_db_25_55_6cycle", ["ramp_to_low"]),
    (CYCLE, []),
])
def test_cannot_jump_to_a_phase_the_condition_does_not_have(lab, sop_id, missing):
    """跳到沒有的相位，模擬器會拿不存在的溫度去算而停掉，其他設備也跟著停。"""
    client, _Session, states = lab
    _start(client, sop_id)
    for phase in [*missing, "stabilize", "亂寫"]:
        resp = client.post(f"/api/devices/{DEVICE}/set-phase", json={"phase": phase})
        assert resp.status_code == 400, f"{phase} 不該放行"
        assert phase in resp.json()["detail"]
        assert states[DEVICE]["sim_phase"] == "idle"

    for phase in phases_of_condition(sop_id):
        _ok(client.post(f"/api/devices/{DEVICE}/set-phase", json={"phase": phase}))
        assert states[DEVICE]["sim_phase"] == phase
        _Clock(states).step()


def test_jumping_a_phase_on_an_idle_device_says_it_is_not_running(lab):
    client, _Session, _states = lab
    resp = client.post(f"/api/devices/{DEVICE}/set-phase", json={"phase": "ramp_to_low2"})
    assert resp.status_code == 400
    assert resp.json()["detail"] == "設備未在執行中"


def test_unchecked_auto_step_is_not_checked_again_every_second(lab):
    client, _Session, states = lab
    _start(client, COLD)
    clock = _Clock(states)
    clock.run_to("dwell_high")
    _ok(_tick_step(client, 2, False))

    for _ in range(5):
        clock.step()

    assert _done(states) == [1]


def test_simulator_does_not_overwrite_a_check_made_in_between(lab):
    """模擬器先讀了狀態、人接著打勾、模擬器才寫回去：那個勾不能被蓋掉。"""
    client, _Session, states = lab
    _start(client, BY_HAND)
    clock = _Clock(states)
    clock.step()
    stale = dict(states[DEVICE])

    _ok(_tick_step(client, 1, True))
    asyncio.run(_apply_simulated_item_with_retry(
        states, DEVICE, {**stale, "temperature": 20.0},
        expected_status="RUNNING", expected_sim_phase=stale["sim_phase"],
    ))

    assert states[DEVICE]["temperature"] == 20.0
    assert _done(states) == [1]


# ── 人工勾選 ─────────────────────────────────────────────────────────────────


def test_checking_and_unchecking_steps(lab):
    client, _Session, states = lab
    _start(client, BY_HAND)
    for step_id in (1, 2, 3):
        body = _ok(_tick_step(client, step_id, True))
    assert body["completed_step_ids"] == [1, 2, 3]

    # 取消一步，後面的也一起清掉
    assert _ok(_tick_step(client, 2, False))["completed_step_ids"] == [1]
    assert _done(states) == [1]


def test_two_people_checking_the_same_step_count_once(lab):
    client, _Session, states = lab
    _start(client, BY_HAND)
    _ok(_tick_step(client, 1, True))
    _ok(_tick_step(client, 1, True))
    assert _done(states) == [1]


def test_unknown_step_is_rejected(lab):
    client, _Session, states = lab
    _start(client, BY_HAND)
    assert _tick_step(client, 99, True).status_code == 404
    assert _tick_step(client, -1, True).status_code == 404
    assert _done(states) == []


def test_steps_and_manual_mode_need_a_running_test(lab):
    client, _Session, states = lab
    assert _tick_step(client, 1, True).status_code == 400
    assert _set_manual(client, True).status_code == 400

    _start(client, BY_HAND)
    _ok(client.post(f"/api/stop/{DEVICE}/normal"))
    assert _tick_step(client, 1, True).status_code == 400
    assert _set_manual(client, True).status_code == 400


# ── 手動模式 ─────────────────────────────────────────────────────────────────


def test_manual_mode_belongs_to_one_device(lab):
    client, _Session, states = lab
    _start(client, COLD)
    _start(client, COLD, device=OTHER)

    assert _ok(_set_manual(client, True))["manual_mode"] is True

    shown = {d["device_id"]: d["manual_mode"] for d in build_device_list(states)}
    assert shown == {DEVICE: True, OTHER: False}


@pytest.mark.parametrize("through_emergency", [False, True], ids=["正常停止", "緊急停止後"])
def test_stopping_in_manual_mode_does_not_notify(lab, through_emergency):
    """手動模式是除錯用，停止後的「測試已中止」不推播；由後端判斷，不靠畫面告知。"""
    client, _Session, states = lab
    _start(client, COLD)
    _start(client, COLD, device=OTHER)
    _ok(_set_manual(client, True))

    for device in (DEVICE, OTHER):
        if through_emergency:
            _ok(client.post(f"/api/stop/{device}/emergency"))
        _ok(client.post(f"/api/stop/{device}/normal"))

    assert states[DEVICE]["skip_push"] is True
    assert states[OTHER]["skip_push"] is False


# ── 重啟與下一次測試 ─────────────────────────────────────────────────────────


def test_steps_and_manual_mode_survive_a_restart(lab):
    client, Session, _states = lab
    _start(client, BY_HAND)
    _ok(_tick_step(client, 1, True))
    _ok(_tick_step(client, 2, True))
    _ok(_set_manual(client, True))

    restored = DeviceStateManager.restore([DEVICE, OTHER])

    assert _done(restored) == [1, 2]
    assert restored[DEVICE]["manual_mode"] is True
    assert _done(restored, OTHER) == []
    assert restored[OTHER]["manual_mode"] is False
    shown = {d["device_id"]: d for d in build_device_list(restored)}
    assert list(shown[DEVICE]["completed_step_ids"]) == [1, 2]
    assert shown[DEVICE]["completed_steps"] == 2
    with Session() as db:
        row = db.get(DeviceState, DEVICE)
        assert json.loads(row.completed_step_ids) == [1, 2]
        assert row.completed_steps == 2


def test_next_test_starts_clean(lab):
    client, _Session, states = lab
    _start(client, BY_HAND)
    _ok(_tick_step(client, 1, True))
    _ok(_set_manual(client, True))
    _ok(client.post(f"/api/stop/{DEVICE}/normal"))
    asyncio.run(states.advance(DEVICE, temperature=25.0, complete=True))

    _start(client, BY_HAND)

    assert _done(states) == []
    assert states[DEVICE]["manual_mode"] is False
