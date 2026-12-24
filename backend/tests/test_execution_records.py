"""
測試結束時，由後端把「這一次測試」的執行紀錄存完整。

一次測試有兩列：開始時建的啟動列，以及結束時存的那一列（含每個步驟有沒有做到）。
結束那列以前由瀏覽器送：幾個人看著就存幾筆、操作人員記成看畫面的人、沒人看就沒有步驟，
中途停止還會存成全部完成。

結束時間也要跟著這一次走：報告只撈開始到結束之間的溫度，寫到別筆的話，舊報告會混進
新測試的溫度，新報告反而是空的。

全部走真的路由與真的模擬器迴圈，沒有任何瀏覽器參與。
"""
import asyncio
import datetime
import json

import pytest
from sqlalchemy import event

from app.models import DeviceData, Schedule, ScheduleStatus, SopExecution, StepRecord, User
from app.reports import _fetch_execution_data
from app.schedule_service import ScheduleStartActor, start_schedule
from app.simulator import data_simulator
from app.sop import _create_execution_id_db
from app.utils import _now_utc_naive

DEVICE = "CH-01"
SOP_ID = "iec60068_ab_-40_16h"  # 五步全自動
BY_HAND = "iec60068_ad_-25_48h"  # 五步全部人工勾


def _ok(resp):
    assert resp.status_code == 200, resp.text
    return resp


def _start(client, sop_id=SOP_ID):
    _ok(client.post("/start", json={"device_id": DEVICE, "sop_id": sop_id, "operator": "甲"}))


def _check_steps(client, *step_ids):
    for step_id in step_ids:
        _ok(client.post(
            f"/api/devices/{DEVICE}/progress", json={"step_id": step_id, "completed": True},
        ))


def _add_schedule(Session, *, starts_in: datetime.timedelta, conditions=(SOP_ID,)) -> int:
    start_time = _now_utc_naive() + starts_in
    with Session() as db:
        schedule = Schedule(
            project_number="P-001", sample_name="樣品", standard="IEC 60068",
            device_id=DEVICE, conditions=json.dumps(conditions), status=ScheduleStatus.CONFIRMED,
            start_time=start_time, end_time=start_time + datetime.timedelta(hours=20),
        )
        db.add(schedule)
        db.commit()
        return schedule.id


def _start_schedule(client, Session, conditions=(SOP_ID,)) -> int:
    sid = _add_schedule(
        Session, starts_in=datetime.timedelta(minutes=-1), conditions=conditions,
    )
    _ok(client.post(f"/api/schedules/{sid}/start"))
    return sid


def _cool_down(states):
    """降溫走完、回到待機（正式環境由模擬器做這一步）。"""
    result = asyncio.run(states.advance(DEVICE, temperature=25.0, complete=True))
    assert result.after["status"] == "IDLE"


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


def _almost_done(states):
    """溫度曲線走完、常溫穩定也滿 30 分鐘，模擬器下一輪就會結束這次測試。"""
    asyncio.run(states.advance(
        DEVICE, temperature=25.0, sim_phase="stabilize", jumped=True,
        stab_start=(_now_utc_naive() - datetime.timedelta(minutes=31)).isoformat(),
    ))


def _steps(Session, execution_id) -> dict[int, bool]:
    with Session() as db:
        rows = db.query(StepRecord).filter(StepRecord.execution_id == execution_id)
        return {row.step_id: row.completed for row in rows}


def _assert_saved_once(Session, *, done, schedule_id=None) -> None:
    """啟動列加一筆含步驟的紀錄；那筆跟啟動列講的是同一次測試，步驟照實記。"""
    started, saved = _executions(Session)
    for field in ("sop_id", "device_id", "operator", "test_started_at", "test_ended_at"):
        assert getattr(saved, field) == getattr(started, field) is not None, field
    assert saved.operator_user_id == started.operator_user_id
    assert saved.schedule_id == started.schedule_id == schedule_id
    assert _steps(Session, started.id) == {}
    assert _steps(Session, saved.id) == {n: n in done for n in range(1, 6)}


def _condition_index(Session, sid) -> int:
    with Session() as db:
        return db.get(Schedule, sid).current_condition_index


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


def test_each_report_only_covers_its_own_run(lab):
    """正常停止後再跑一次並緊急停止：每一列的報告都只有自己那次的溫度。"""
    client, Session, states = lab
    _start(client)
    _add_reading(Session, -40.0)
    _ok(client.post(f"/api/stop/{DEVICE}/normal"))
    _cool_down(states)
    first_ended_at = _first_ended_at(Session)

    _start(client)
    _add_reading(Session, 85.0)
    _ok(client.post(f"/api/stop/{DEVICE}/emergency"))

    executions = _executions(Session)
    assert executions[0].test_ended_at == first_ended_at
    with Session() as db:
        temperatures = [
            [r.temperature for r in _fetch_execution_data(e.id, db)[2]]
            for e in executions
        ]
    # 每次測試各有啟動列與結束時存的那列，兩列印的是同一次
    assert temperatures == [[-40.0], [-40.0], [85.0], [85.0]]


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

    old, *current = _executions(Session)
    assert old.test_ended_at is None
    assert [e.test_ended_at is not None for e in current] == [True, True]


# ── 結束時存下的那一筆 ───────────────────────────────────────────────────────


@pytest.mark.parametrize("action", ["normal", "emergency"])
def test_stopping_saves_only_the_steps_that_were_done(lab, action):
    """中途停止照實存做到哪一步，降完溫、回到待機也不會再多存一筆。"""
    client, Session, states = lab
    _start(client)
    _check_steps(client, 1, 2)

    _ok(client.post(f"/api/stop/{DEVICE}/{action}"))
    _assert_saved_once(Session, done={1, 2})

    if action == "emergency":
        _ok(client.post(f"/api/stop/{DEVICE}/normal"))  # 確認安全，開始降溫
    else:
        _ok(client.post(f"/api/stop/{DEVICE}/emergency"))  # 降溫途中再按緊急停止
        _ok(client.post(f"/api/stop/{DEVICE}/normal"))
    _cool_down(states)
    _assert_saved_once(Session, done={1, 2})


@pytest.mark.parametrize("how", ["cancel", "delete", "done"])
def test_closing_a_running_schedule_saves_only_the_steps_that_were_done(lab, how):
    client, Session, states = lab
    sid = _start_schedule(client, Session)
    _check_steps(client, 1)

    if how == "delete":
        _ok(client.delete(f"/api/schedules/{sid}"))
    else:
        status = ScheduleStatus.CANCELLED if how == "cancel" else ScheduleStatus.DONE
        _ok(client.patch(f"/api/schedules/{sid}", json={"status": status}))

    assert states[DEVICE]["status"] == "FINISHING"
    # 刪掉的排程連結由外鍵清空，其餘要跟啟動列一樣連著同一個案件
    _assert_saved_once(Session, done={1}, schedule_id=None if how == "delete" else sid)


def test_finishing_saves_one_record_without_anyone_watching(lab, simulator_tick):
    client, Session, states = lab
    tick, _pushed = simulator_tick
    _start(client)
    _check_steps(client, 1, 2, 3, 4, 5)
    _almost_done(states)

    before = _now_utc_naive()
    tick(states)

    assert states[DEVICE]["status"] == "IDLE"
    _assert_saved_once(Session, done={1, 2, 3, 4, 5})
    assert _executions(Session)[1].operator == "甲"
    assert before <= _first_ended_at(Session) <= _now_utc_naive()
    tick(states)
    _assert_saved_once(Session, done={1, 2, 3, 4, 5})


def test_finishing_keeps_unchecked_manual_steps_unfinished(lab, simulator_tick):
    """人沒勾的步驟就是沒做，測試跑完也不代勾。"""
    client, Session, states = lab
    tick, _pushed = simulator_tick
    _start(client, BY_HAND)
    _check_steps(client, 1)
    _almost_done(states)

    tick(states)

    _assert_saved_once(Session, done={1})


def test_finishing_a_schedule_condition_links_the_record_to_the_case(lab, simulator_tick):
    client, Session, states = lab
    tick, _pushed = simulator_tick
    sid = _start_schedule(client, Session)
    _almost_done(states)

    tick(states)

    _assert_saved_once(Session, done=set(), schedule_id=sid)


def test_failed_save_leaves_the_test_running_and_is_saved_once_later(lab, simulator_tick):
    """回待機與存紀錄是同一筆交易：寫不進去就兩件都沒發生，下一輪再試。"""
    client, Session, states = lab
    tick, pushed = simulator_tick
    _start(client)
    _almost_done(states)

    def fail(_session):
        raise RuntimeError("database is locked")

    event.listen(Session, "before_commit", fail)
    tick(states)
    event.remove(Session, "before_commit", fail)

    assert states[DEVICE]["status"] == "RUNNING"
    assert len(_executions(Session)) == 1
    assert _first_ended_at(Session) is None
    assert pushed == []

    tick(states)
    assert states[DEVICE]["status"] == "IDLE"
    _assert_saved_once(Session, done=set())
    assert len(pushed) == 1


# ── 測試完成的推播 ───────────────────────────────────────────────────────────


@pytest.mark.parametrize("has_future_schedule", [False, True], ids=["沒有排程", "同台有未來排程"])
def test_ad_hoc_test_notifies_once_when_finished(lab, simulator_tick, has_future_schedule):
    """看的是這次測試屬不屬於排程，不是這台設備有沒有排程。"""
    client, Session, states = lab
    tick, pushed = simulator_tick
    if has_future_schedule:
        _add_schedule(Session, starts_in=datetime.timedelta(days=2))
    _start(client)
    sop_name = states[DEVICE]["running_sop_name"]
    _almost_done(states)

    tick(states)

    assert pushed == [f"✅ 測試完成\n設備：{DEVICE}\n測試：{sop_name}"]


def test_scheduled_test_waits_for_confirmation_before_notifying_completion(lab, simulator_tick):
    """屬於排程的只講條件完成；「測試完成」要等人員在排程頁面確認。"""
    client, Session, states = lab
    tick, pushed = simulator_tick
    _start_schedule(client, Session)
    _almost_done(states)

    tick(states)

    assert len(pushed) == 1
    assert pushed[0].startswith("✅ 條件 1/1 完成")


@pytest.mark.parametrize("scheduled", [False, True], ids=["臨時測試", "屬於排程"])
def test_manual_mode_does_not_notify_when_finished(lab, simulator_tick, scheduled):
    client, Session, states = lab
    tick, pushed = simulator_tick
    if scheduled:
        sid = _start_schedule(client, Session)
    else:
        _start(client)
    _ok(client.post(f"/api/devices/{DEVICE}/manual-mode", json={"enabled": True}))
    _almost_done(states)

    tick(states)

    assert states[DEVICE]["status"] == "IDLE"
    assert pushed == []
    if scheduled:  # 只是不通知，進度照樣往前，等人員確認
        assert _condition_index(Session, sid) == 1


def test_stopped_test_never_notifies_completion(lab, simulator_tick):
    client, _Session, states = lab
    tick, pushed = simulator_tick
    _start(client)
    _ok(client.post(f"/api/stop/{DEVICE}/normal"))

    tick(states)

    assert states[DEVICE]["status"] == "IDLE"
    assert len(pushed) == 1
    assert pushed[0].startswith("⏹ 測試已中止")


# ── 跑完一個條件，排程進度跟回待機一起存 ─────────────────────────────────────


@pytest.fixture(params=["寫入時失敗", "送出時失敗"])
def fail_progress_write(lab, request):
    """回傳一個函式：讓接下來幾次「排程進度加一」存不進資料庫，之後恢復正常。

    送出（commit）時失敗要另外驗：那時加一已經寫在連線上，沒退回的話重試會再加一次，
    還沒跑的條件就被跳過。
    """
    _client, Session, _states = lab
    fail_on_commit = request.param == "送出時失敗"
    with Session() as db:
        engine = db.get_bind()
    failures_left = 0
    progress_written = False

    def fail_once():
        nonlocal failures_left, progress_written
        progress_written = False
        if failures_left:
            failures_left -= 1
            raise RuntimeError("database is locked")

    def on_statement(_conn, _cursor, statement, *_rest):
        nonlocal progress_written
        if statement.startswith("UPDATE schedules SET current_condition_index"):
            if fail_on_commit:
                progress_written = True
            else:
                fail_once()

    def on_commit(_conn):
        if progress_written:
            fail_once()

    def set_failures(times):
        nonlocal failures_left
        failures_left = times

    event.listen(engine, "before_cursor_execute", on_statement)
    event.listen(engine, "commit", on_commit)
    yield set_failures
    event.remove(engine, "before_cursor_execute", on_statement)
    event.remove(engine, "commit", on_commit)


@pytest.mark.parametrize("failures", [1, 2])
def test_progress_is_retried_when_the_write_fails(lab, simulator_tick, fail_progress_write, failures):
    """進度沒寫進去，同一輪最多試三次；寫進去後照樣往前，確認後開始的是下一個條件。"""
    client, Session, states = lab
    tick, pushed = simulator_tick
    sid = _start_schedule(client, Session, conditions=(SOP_ID, BY_HAND))
    _almost_done(states)

    fail_progress_write(failures)
    tick(states)

    assert states[DEVICE]["status"] == "IDLE"
    assert _condition_index(Session, sid) == 1
    assert len(_executions(Session)) == 2  # 啟動列加結果列，重試不會多存
    assert len(pushed) == 1
    assert pushed[0].startswith("✅ 條件 1/2 完成")
    confirmed = _ok(client.post(f"/api/schedules/{sid}/confirm-condition")).json()
    assert confirmed["sop_id"] == BY_HAND


def test_device_stays_busy_until_progress_is_saved(lab, simulator_tick, fail_progress_write):
    """三次都寫不進去：設備不回待機，確認會被擋下，不會重跑同一個條件；寫得進去後自己接上。"""
    client, Session, states = lab
    tick, pushed = simulator_tick
    sid = _start_schedule(client, Session, conditions=(SOP_ID, BY_HAND))
    _almost_done(states)

    fail_progress_write(3)
    tick(states)

    assert states[DEVICE]["status"] == "RUNNING"
    assert _condition_index(Session, sid) == 0
    assert pushed == []
    assert client.post(f"/api/schedules/{sid}/confirm-condition").status_code == 409
    [started] = _executions(Session)
    assert started.test_ended_at is None

    tick(states)

    assert states[DEVICE]["status"] == "IDLE"
    assert _condition_index(Session, sid) == 1
    assert len(_executions(Session)) == 2
    assert len(pushed) == 1


# ── 步驟都勾完時，先按「儲存並下載報告」────────────────────────────────────────


def _save_now(client) -> int:
    return _ok(client.post(f"/api/devices/{DEVICE}/save-result")).json()["execution_id"]


def test_saving_early_gives_a_report_without_ending_the_test(lab):
    """除錯時勾完步驟就要拿得到報告，不用等測試跑完；設備照跑，啟動列也還沒結束。"""
    client, Session, states = lab
    _start(client)
    _check_steps(client, 1, 2, 3, 4, 5)

    before = _now_utc_naive()
    execution_id = _save_now(client)

    started, saved = _executions(Session)
    assert saved.id == execution_id
    assert saved.operator == "甲"
    assert before <= saved.test_ended_at <= _now_utc_naive()
    assert _steps(Session, saved.id) == {n: True for n in range(1, 6)}
    assert started.test_ended_at is None
    assert states[DEVICE]["status"] == "RUNNING"
    assert states[DEVICE]["saved_execution_id"] == execution_id


@pytest.mark.parametrize("how", ["自然跑完", "正常停止", "緊急停止"])
def test_ending_updates_the_early_save_instead_of_adding_another(lab, simulator_tick, how):
    """先存過的那筆，測試真的結束時更新成最後的樣子；補上的照片要留著。"""
    client, Session, states = lab
    tick, _pushed = simulator_tick
    _start(client)
    _check_steps(client, 1, 2, 3, 4, 5)
    execution_id = _save_now(client)
    assert _save_now(client) == execution_id  # 連按兩次也是同一筆
    with Session() as db:
        db.get(SopExecution, execution_id).photo_after_path = "after.jpg"
        db.commit()
    _ok(client.post(f"/api/devices/{DEVICE}/progress", json={"step_id": 5, "completed": False}))

    if how == "自然跑完":
        _almost_done(states)
        tick(states)
    else:
        _ok(client.post(f"/api/stop/{DEVICE}/{'normal' if how == '正常停止' else 'emergency'}"))

    _assert_saved_once(Session, done={1, 2, 3, 4})
    saved = _executions(Session)[1]
    assert (saved.id, saved.photo_after_path) == (execution_id, "after.jpg")
    assert not states[DEVICE].get("saved_execution_id")


def test_next_test_does_not_reuse_the_previous_early_save(lab):
    client, Session, states = lab
    _start(client)
    first = _save_now(client)
    _ok(client.post(f"/api/stop/{DEVICE}/normal"))
    _cool_down(states)

    _start(client)
    assert states[DEVICE]["saved_execution_id"] is None
    assert _save_now(client) != first
    assert len(_executions(Session)) == 4


def _reach_ambient_phase(states, **changes):
    asyncio.run(states.advance(DEVICE, temperature=-39.0, sim_phase="ramp_to_ambient", **changes))


def test_starting_to_return_to_ambient_saves_a_result_when_every_step_is_done(lab):
    """溫度曲線走完、步驟都做到時，設備頁不用按就要有下載可用；測試還沒結束。"""
    client, Session, states = lab
    _start(client)
    _check_steps(client, 1, 2, 3, 4, 5)

    _reach_ambient_phase(states)

    started, saved = _executions(Session)
    assert states[DEVICE]["saved_execution_id"] == saved.id
    assert states[DEVICE]["status"] == "RUNNING"
    assert started.test_ended_at is None
    _ok(client.post(f"/api/stop/{DEVICE}/normal"))
    _assert_saved_once(Session, done={1, 2, 3, 4, 5})


def test_leaving_early_with_unfinished_steps_waits_until_the_end_to_save(lab):
    client, Session, states = lab
    _start(client)
    _check_steps(client, 1)

    _reach_ambient_phase(states, jumped=True)

    assert states[DEVICE]["saved_execution_id"] is None
    assert len(_executions(Session)) == 1


def test_saving_early_needs_a_running_test(lab):
    client, Session, _states = lab

    assert client.post(f"/api/devices/{DEVICE}/save-result").status_code == 400
    assert _executions(Session) == []


# ── 排程測試的操作人員 ───────────────────────────────────────────────────────


def _result_operator_of_a_scheduled_test(Session, states, *, operator, user_id, confirmed_by=None):
    """由排程啟動一次測試、馬上停止，回傳 (啟動列, 結果列) 的操作人員。"""
    sid = _add_schedule(Session, starts_in=datetime.timedelta(minutes=-1))
    with Session() as db:
        db.get(Schedule, sid).confirmed_by = confirmed_by
        db.commit()
    actor = ScheduleStartActor(actor="test", operator=operator, operator_user_id=user_id)
    assert asyncio.run(start_schedule(sid, actor, states)).started
    with Session() as db:  # 測試跑到一半，同一個人又在別台填了別的名字：不是這次的
        db.add(SopExecution(
            sop_id=SOP_ID, device_id="CH-02", operator="跑到一半才填的",
            operator_user_id=user_id or confirmed_by,
        ))
        db.commit()
    asyncio.run(states.finish(DEVICE))
    return tuple(e.operator for e in _executions(Session) if e.schedule_id == sid)


@pytest.fixture()
def typed_names(lab):
    """陳工（帳號 chen）啟動測試時填過「老陳」，之後改填「陳先生」；林工沒有自己啟動過。"""
    _client, Session, states = lab
    with Session() as db:
        chen = User(username="chen", display_name="陳工", hashed_password="x")
        lin = User(username="lin", display_name="林工", hashed_password="x")
        db.add_all([chen, lin])
        db.flush()
        for name in ("老陳", "陳先生", "chen", ""):
            db.add(SopExecution(sop_id=SOP_ID, device_id="CH-02", operator=name, operator_user_id=chen.id))
        db.commit()
        return Session, states, chen.id, lin.id


def test_scheduled_test_result_shows_the_name_typed_by_that_person(typed_names):
    """排程啟動時沒有地方填人名，只拿得到登入帳號；結果要印那個人之前填過的名字。"""
    Session, states, chen, _lin = typed_names

    assert _result_operator_of_a_scheduled_test(
        Session, states, operator="chen", user_id=chen,
    ) == ("chen", "陳先生")


def test_automatically_started_test_shows_the_person_who_confirmed_it(typed_names):
    Session, states, chen, _lin = typed_names

    assert _result_operator_of_a_scheduled_test(
        Session, states, operator="排程系統", user_id=None, confirmed_by=chen,
    ) == ("排程系統", "陳先生")


def test_someone_who_never_typed_a_name_does_not_get_another_persons(typed_names):
    Session, states, _chen, lin = typed_names

    assert _result_operator_of_a_scheduled_test(
        Session, states, operator="lin", user_id=lin,
    ) == ("lin", "lin")


def test_name_typed_for_this_test_is_kept(typed_names):
    """到點的排程也能從設備頁啟動，那時有填人名，不得換成以前填的。"""
    Session, states, chen, _lin = typed_names

    assert _result_operator_of_a_scheduled_test(
        Session, states, operator="今天填的", user_id=chen,
    ) == ("今天填的", "今天填的")


@pytest.mark.parametrize("typed", ["chen", ""], ids=["填的就是帳號", "沒填"])
def test_ad_hoc_test_never_borrows_an_earlier_name(typed_names, typed):
    """在設備頁啟動時有地方填人名，那次填什麼就印什麼。"""
    Session, states, chen, _lin = typed_names
    asyncio.run(states.start(
        DEVICE, sop_id=SOP_ID, sop_name="測試", active_sop_json="{}", total_steps=0,
        operator=typed, operator_user_id=chen, started_at=_now_utc_naive(),
        create_execution=lambda db: _create_execution_id_db(
            db, SOP_ID, DEVICE, typed, _now_utc_naive(), chen,
        ),
    ))
    asyncio.run(states.finish(DEVICE))

    assert [e.operator for e in _executions(Session)[-2:]] == [typed, typed]
