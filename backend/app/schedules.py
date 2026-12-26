"""
排程系統 API
"""
import asyncio
import datetime
import json
from typing import Optional, List
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict
from .models import (
    SessionLocal, Schedule, ScheduleStatus, DeviceBlockedPeriod,
    User, ScheduleFixture, FixtureLoan,
)
from .fixture_lifecycle import (
    acquire_fixture_allocation_lock,
    assert_stock_available,
    create_schedule_reservation,
    sync_schedule_reservations,
)
from .standards import STANDARD_TREE, get_standard
from .constants import DEVICE_IDS
from .auth import require_admin, current_user
from .line import push_message
from .utils import _now_utc, _now_utc_naive, _to_naive_utc, _parse_conditions
from .audit_log import log_audit
from .schedule_api import schedule_start_http_error
from .schedule_service import (
    ACTIVE_STATUSES, CLOSED_STATUSES,
    _complete_schedule, _release_schedule_fixtures,
    _calc_condition_hours, _calc_total_hours,
    _build_running_until,
    _build_schedule_fixtures_map, _enrich,
    _find_earliest_slot, _auto_assign,
    _force_normal_stop, _register_schedule_start_job,
    ScheduleStartActor,
    find_overlapping_schedule, start_schedule as start_schedule_service,
)

router = APIRouter(prefix="/api/schedules", tags=["schedules"])
blocked_router = APIRouter(prefix="/api/device-blocked-periods", tags=["schedules"])

# 人可以改成的狀態。「待審核」只在申請時給、「異常」只由啟動失敗判定，都不能用修改排程改回去
SETTABLE_STATUSES = (
    ScheduleStatus.CONFIRMED, ScheduleStatus.RUNNING, ScheduleStatus.DONE, ScheduleStatus.CANCELLED,
)


# ── Pydantic Schemas ────────────────────────────────────────────────────────


class FixtureItem(BaseModel):
    fixture_id: int
    quantity: int = 1


class ScheduleCreate(BaseModel):
    project_number: str
    sample_name: str
    standard: str
    conditions: List[str]  # sop_id list
    note: Optional[str] = None
    applicant_name: Optional[str] = None
    fixtures: List[FixtureItem] = []


class SchedulePatch(BaseModel):
    status: Optional[str] = None
    device_id: Optional[str] = None
    start_time: Optional[datetime.datetime] = None
    end_time: Optional[datetime.datetime] = None
    note: Optional[str] = None
    rejection_note: Optional[str] = None


class ScheduleFixtureOut(BaseModel):
    fixture_id: int
    quantity: int
    interface_type: str
    form_factor: str


class ScheduleOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    project_number: str
    sample_name: str
    applicant_name: Optional[str]
    applicant_user_id: Optional[int]
    device_id: Optional[str]
    standard: str
    conditions: List[str]
    start_time: Optional[datetime.datetime]
    end_time: Optional[datetime.datetime]
    status: ScheduleStatus
    current_condition_index: int = 0
    note: Optional[str]
    rejection_note: Optional[str] = None
    created_by: Optional[int]
    confirmed_by: Optional[int]
    created_at: datetime.datetime
    updated_at: datetime.datetime
    total_hours: Optional[float] = None
    condition_names: Optional[List[str]] = None
    fixtures: List[ScheduleFixtureOut] = []


class SchedulePreviewOut(BaseModel):
    device_id: Optional[str]
    start_time: str
    end_time: str
    total_hours: float


class BlockedPeriodCreate(BaseModel):
    device_id: str
    start_time: datetime.datetime
    end_time: datetime.datetime
    reason: Optional[str] = None


class BlockedPeriodPatch(BaseModel):
    device_id: Optional[str] = None
    start_time: Optional[datetime.datetime] = None
    end_time: Optional[datetime.datetime] = None
    reason: Optional[str] = None


class BlockedPeriodOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    device_id: str
    start_time: datetime.datetime
    end_time: datetime.datetime
    reason: Optional[str]
    created_by: Optional[int]
    created_at: datetime.datetime



# ── Schedules 端點 ─────────────────────────────────────────────────────────


def _assert_known_conditions(conditions: List[str]) -> None:
    for sop_id in conditions:
        if not get_standard(sop_id):
            raise HTTPException(status_code=400, detail=f"無效的測試條件：{sop_id}")


@router.get("/preview", response_model=SchedulePreviewOut)
def preview_schedule(request: Request, conditions: str, device_id: Optional[str] = None):
    """預覽排程時間（不寫入 DB）。conditions 為逗號分隔的 sop_id 清單。"""
    cond_list = [c.strip() for c in conditions.split(",") if c.strip()]
    if not cond_list:
        raise HTTPException(status_code=400, detail="至少需要一個測試條件")
    _assert_known_conditions(cond_list)

    total_hours = _calc_total_hours(cond_list)
    cache = getattr(request.app.state, "AICM_CACHE", {})
    running_until = _build_running_until(cache)
    with SessionLocal() as db:
        if device_id and device_id in DEVICE_IDS:
            start = _find_earliest_slot(device_id, total_hours, db, running_until)
            assigned_device = device_id
        else:
            assigned_device, start, _ = _auto_assign(cond_list, db, running_until, cache)

    end = start + datetime.timedelta(hours=total_hours)
    return {
        "device_id": assigned_device,
        "start_time": start.isoformat(),
        "end_time": end.isoformat(),
        "total_hours": round(total_hours, 2),
    }


@router.get("/standards-tree")
def get_standards_tree():
    """回傳三層標準樹供前端條件選擇器使用"""
    result = {}
    for std_key, std_data in STANDARD_TREE.items():
        result[std_key] = {
            "label": std_key,
            "versions": {}
        }
        for ver_key, ver_data in std_data["versions"].items():
            result[std_key]["versions"][ver_key] = {
                "label": ver_key,
                "tests": {}
            }
            for test_key, test_data in ver_data["tests"].items():
                result[std_key]["versions"][ver_key]["tests"][test_key] = {
                    "sop_id": test_data["sop_id"],
                    "name": test_data["name"],
                    "high_temperature": test_data.get("high_temperature"),
                    "low_temperature": test_data.get("low_temperature"),
                    "dwell_time_hours": test_data.get("dwell_time_hours"),
                    "cycles": test_data.get("cycles", 1),
                    "ramp_rate": test_data.get("ramp_rate", 1.0),
                    "estimated_hours": round(_calc_condition_hours(test_data["sop_id"]), 1),
                }
    return result


@router.get("/gantt")
def get_gantt(request: Request):
    """甘特圖資料：排程 + 不可用時段 + 設備即時狀態"""
    cache = getattr(request.app.state, "AICM_CACHE", {})
    with SessionLocal() as db:
        schedules = (
            db.query(Schedule)
            .order_by(Schedule.start_time)
            .all()
        )
        blocked = (
            db.query(DeviceBlockedPeriod)
            .order_by(DeviceBlockedPeriod.start_time.asc(), DeviceBlockedPeriod.id.asc())
            .all()
        )
        fixtures_map = _build_schedule_fixtures_map(db, [s.id for s in schedules])

        return {
            "schedules": [_enrich(s, fixtures_map) for s in schedules],
            "blocked_periods": [
                {
                    "id": b.id,
                    "device_id": b.device_id,
                    "start_time": b.start_time,
                    "end_time": b.end_time,
                    "reason": b.reason,
                }
                for b in blocked
            ],
            "devices": DEVICE_IDS,
            "device_statuses": {did: cache[did].get("status", "OFFLINE") for did in DEVICE_IDS if did in cache},
        }


@router.get("", response_model=list[ScheduleOut])
def list_schedules(request: Request, status: Optional[str] = None):
    """排程清單（可依 status 篩選）"""
    with SessionLocal() as db:
        q = db.query(Schedule)
        if status:
            q = q.filter(Schedule.status == status)
        schedules = q.order_by(Schedule.created_at.desc()).limit(200).all()
        fixtures_map = _build_schedule_fixtures_map(db, [s.id for s in schedules])
        return [_enrich(s, fixtures_map) for s in schedules]


@router.get("/{schedule_id}", response_model=ScheduleOut)
def get_schedule(schedule_id: int):
    with SessionLocal() as db:
        s = db.query(Schedule).filter(Schedule.id == schedule_id).first()
        if not s:
            raise HTTPException(status_code=404, detail="找不到排程")
        return _enrich(s, _build_schedule_fixtures_map(db, [s.id]))


@router.post("", response_model=ScheduleOut, status_code=201)
def create_schedule(body: ScheduleCreate, request: Request, _: None = Depends(require_admin)):
    """提交新排程申請（admin）"""

    if not body.conditions:
        raise HTTPException(status_code=400, detail="至少選擇一個測試條件")

    _assert_known_conditions(body.conditions)

    # 預約治具數量必須為正：負數會在轉為 reserved 借出時灌大可借量（繞過 create_loan 的守衛）
    if any(fi.quantity <= 0 for fi in body.fixtures):
        raise HTTPException(status_code=400, detail="預約治具數量必須大於 0")

    _cu = current_user(request)
    user_id = _cu.user_id
    applicant_name = body.applicant_name

    # 從 DB 取 display_name（若未提供）
    if not applicant_name and user_id:
        with SessionLocal() as db:
            u = db.query(User).filter(User.id == user_id).first()
            if u:
                applicant_name = u.display_name

    with SessionLocal() as db:
        s = Schedule(
            project_number=body.project_number,
            sample_name=body.sample_name,
            applicant_name=applicant_name,
            applicant_user_id=user_id,
            standard=body.standard,
            conditions=json.dumps(body.conditions, ensure_ascii=False),
            status=ScheduleStatus.PENDING,
            note=body.note,
            created_by=user_id,
        )
        db.add(s)
        db.flush()
        for fi in body.fixtures:
            db.add(ScheduleFixture(
                schedule_id=s.id,
                fixture_id=fi.fixture_id,
                quantity=fi.quantity,
            ))
        log_audit(db, str(user_id or "unknown"), _cu.role, "CREATE", "schedule", s.id,
                  f"{s.project_number} / {s.sample_name}")
        db.commit()
        db.refresh(s)
        return _enrich(s, _build_schedule_fixtures_map(db, [s.id]))


def _slot_changed(body: "SchedulePatch") -> bool:
    """請求是否試圖變更設備或時段（純改備註不需重新檢查衝突）。"""
    return any(v is not None for v in (body.device_id, body.start_time, body.end_time))


def _assert_no_overlap(db, schedule_id: int, device_id, start, end) -> None:
    """同一設備上不得有時段重疊的有效排程。"""
    overlap = find_overlapping_schedule(db, schedule_id, device_id, start, end)
    if overlap:
        raise HTTPException(
            status_code=409,
            detail=f"時段與排程 #{overlap.id}（{overlap.project_number}）重疊"
        )


def _sync_reserved_fixture_assignment(db, schedule_id: int, device_id, due_date) -> None:
    """排程改機台或時段時，同步尚未借出的治具預約資訊。"""
    sync_schedule_reservations(db, schedule_id, device_id, due_date)


def _reserve_schedule_fixtures(db, s: Schedule, device_id, due_date) -> None:
    """把排程預約的治具落地成 reserved 借出；庫存不夠或治具已刪除就整筆擋下。

    排程確認以前沒有守門：兩張排程各自預約同一支治具、加起來超過庫存時兩張都能
    確認成功，可借量被扣到 0，到現場才發現治具不夠分。這裡與手動借出共用
    fixture_lifecycle.assert_stock_available，兩條路的判準一致。
    """
    rows = db.query(ScheduleFixture).filter(ScheduleFixture.schedule_id == s.id).all()
    if not rows:
        return

    # 同一支治具在一張排程裡可能有多筆，要加總後才比得出夠不夠
    needed: dict[int, int] = {}
    for sf in rows:
        needed[sf.fixture_id] = needed.get(sf.fixture_id, 0) + sf.quantity
    assert_stock_available(db, needed)

    for sf in rows:
        create_schedule_reservation(
            db,
            schedule_id=s.id,
            fixture_id=sf.fixture_id,
            borrower_name=s.applicant_name or "排程系統",
            borrower_user_id=s.applicant_user_id,
            device_id=device_id,
            project_name=f"{s.project_number} / {s.sample_name}",
            quantity=sf.quantity,
            due_date=due_date,
        )


def _schedule_start_actor(user, action: str) -> ScheduleStartActor:
    return ScheduleStartActor(
        actor=str(user.user_id or "unknown"),
        role=user.role,
        action=action,
        operator=user.username or "管理員",
        operator_user_id=user.user_id,
    )


def _patch_schedule_db(schedule_id: int, body: "SchedulePatch", user_id, role, cache: dict):
    """準備排程更新，並回傳 transaction 外仍需執行的設備與 scheduler 動作。

    status=RUNNING 在這裡只驗證請求，不寫入排程；實際啟動統一交給
    start_schedule，讓設備、執行紀錄、排程與治具能在同一個 transaction 轉換。
    """
    cancelled_device_id = None
    completed_device_id = None
    explicit_start = body.status == ScheduleStatus.RUNNING
    immediate_start = None
    scheduled_start = None
    # 同一次修改共用一個時間，治具歸還時間與排程 updated_at 才不會差幾毫秒對不起來
    now = _now_utc_naive()

    with SessionLocal() as db:
        if body.status == ScheduleStatus.CONFIRMED:
            acquire_fixture_allocation_lock(db)
        s = db.query(Schedule).filter(Schedule.id == schedule_id).first()
        if not s:
            raise HTTPException(status_code=404, detail="找不到排程")
        # 送出的人可能開著舊畫面，不知道別人已經結案；放行的話已完成會被改成已取消。
        # 沒帶狀態的修改（補備註）不受影響
        if body.status is not None and s.status in CLOSED_STATUSES:
            raise HTTPException(status_code=409, detail=f"排程已是「{s.status}」，不能再改狀態")
        if body.status is not None and body.status not in SETTABLE_STATUSES:
            raise HTTPException(
                status_code=400,
                detail=f"不能把排程改成「{body.status}」，只能改成：{'、'.join(SETTABLE_STATUSES)}",
            )
        # 完成排程會讓設備直接降溫，等於跳過緊急停止後的「確認安全」
        if (
            body.status == ScheduleStatus.DONE
            and s.status == ScheduleStatus.RUNNING
            and (cache.get(s.device_id) or {}).get("status") == "EMERGENCY"
        ):
            raise HTTPException(
                status_code=409,
                detail=f"{s.device_id} 正在緊急停止中，請先到設備頁確認安全，再把排程改成已完成",
            )

        # 只改其中一個時間時，另一個用排程原本的
        new_start = _to_naive_utc(body.start_time) or s.start_time
        new_end = _to_naive_utc(body.end_time) or s.end_time
        # 沒有要改時間就不查：以前存進去的顛倒時段不能反過來擋住取消或補備註
        time_changed = body.start_time is not None or body.end_time is not None
        if time_changed and new_start and new_end and new_end <= new_start:
            raise HTTPException(status_code=400, detail="結束時間必須晚於開始時間")

        if body.note is not None:
            s.note = body.note
        if body.rejection_note is not None:
            s.rejection_note = body.rejection_note

        if body.status == ScheduleStatus.CONFIRMED:
            if s.status != ScheduleStatus.PENDING:
                raise HTTPException(status_code=409, detail=f"排程已是「{s.status}」，無法重複確認")
            conditions = _parse_conditions(s.conditions)
            running_until = _build_running_until(cache)
            if body.device_id and body.start_time and body.end_time:
                device_id = body.device_id
                start = _to_naive_utc(body.start_time)
                end = _to_naive_utc(body.end_time)
                _assert_no_overlap(db, schedule_id, device_id, start, end)
            elif body.device_id:
                device_id = body.device_id
                total_hours = _calc_total_hours(conditions)
                start = _find_earliest_slot(device_id, total_hours, db, running_until)
                end = start + datetime.timedelta(hours=total_hours)
            else:
                device_id, start, end = _auto_assign(conditions, db, running_until, cache)

            s.device_id = device_id
            s.start_time = start
            s.end_time = end
            s.confirmed_by = user_id

            now_utc = _now_utc()
            start_aware = (
                start.astimezone(datetime.timezone.utc)
                if start.tzinfo is not None
                else start.replace(tzinfo=datetime.timezone.utc)
            )
            immediate_start = start_aware <= now_utc
            scheduled_start = start
            # 一律先落地為「已確認 + 治具已預約」。即時啟動的排程由 start_schedule
            # 在設備真的進入 RUNNING 後，才推進狀態並把預約治具轉為借出。
            s.status = ScheduleStatus.CONFIRMED
            _reserve_schedule_fixtures(db, s, device_id, end)

        elif body.status == ScheduleStatus.RUNNING:
            if s.status != ScheduleStatus.CONFIRMED:
                raise HTTPException(
                    status_code=409,
                    detail=f"排程目前為「{s.status}」，只有「已確認」排程能啟動",
                )
            if (
                _slot_changed(body)
                or body.note is not None
                or body.rejection_note is not None
            ):
                raise HTTPException(
                    status_code=409,
                    detail="啟動排程不能同時修改內容，請先儲存修改後再啟動",
                )
        elif body.status in CLOSED_STATUSES:
            original_status = s.status
            original_device_id = s.device_id
            new_device_id = body.device_id or s.device_id
            s.device_id = new_device_id
            s.start_time = new_start
            s.end_time = new_end

            if body.status == ScheduleStatus.CANCELLED:
                s.status = ScheduleStatus.CANCELLED
                # 取消＝釋放預約治具、把借出中的收回（與「異常」共用同一支，避免兩路漂掉）
                _release_schedule_fixtures(db, schedule_id, now, return_loaned=True)
                if original_status == ScheduleStatus.RUNNING and original_device_id:
                    cancelled_device_id = original_device_id
            else:
                _complete_schedule(db, s, now)
                if original_status == ScheduleStatus.RUNNING and original_device_id:
                    completed_device_id = original_device_id

        else:
            new_device_id = body.device_id if body.device_id is not None else s.device_id
            if _slot_changed(body) and s.status == ScheduleStatus.RUNNING:
                raise HTTPException(
                    status_code=409,
                    detail="進行中的排程不能更換設備或時段",
                )
            if _slot_changed(body) and s.status in ACTIVE_STATUSES:
                _assert_no_overlap(db, schedule_id, new_device_id, new_start, new_end)

            s.device_id = new_device_id
            s.start_time = new_start
            s.end_time = new_end
            if _slot_changed(body) and s.status == ScheduleStatus.CONFIRMED:
                _sync_reserved_fixture_assignment(
                    db,
                    schedule_id,
                    new_device_id,
                    new_end,
                )
                scheduled_start = new_start

        # 明確啟動刻意不在這裡 commit；caller 接著呼叫 start_schedule，避免排程先變成
        # RUNNING、設備與治具卻尚未成功轉換的半完成狀態。
        if not explicit_start:
            s.updated_at = now
            if body.status:
                action_map = {
                    ScheduleStatus.CONFIRMED: "CONFIRM",
                    ScheduleStatus.CANCELLED: "CANCEL",
                    ScheduleStatus.DONE: "DONE",
                }
                action = action_map[body.status]
                log_audit(db, str(user_id or "unknown"), role, action, "schedule", schedule_id,
                          f"{s.project_number} / {s.sample_name}")
            db.commit()
            db.refresh(s)
        result = (
            None if immediate_start or explicit_start
            else _enrich(s, _build_schedule_fixtures_map(db, [s.id]))
        )

    return {
        "result": result,
        "immediate_start": immediate_start,
        "scheduled_start": scheduled_start,
        "cancelled_device_id": cancelled_device_id,
        "completed_device_id": completed_device_id,
    }


@router.patch("/{schedule_id}", response_model=ScheduleOut)
async def patch_schedule(
    schedule_id: int,
    body: SchedulePatch,
    request: Request,
    _: None = Depends(require_admin),
):
    """
    更新排程（admin only）。
    status=已確認 時若無指定設備，自動排程。
    """
    u = current_user(request)
    user_id = u.user_id

    _cache = getattr(request.app.state, "AICM_CACHE", {})
    _states = request.app.state.DEVICE_STATE
    _scheduler = getattr(request.app.state, "scheduler", None)

    out = await asyncio.to_thread(_patch_schedule_db, schedule_id, body, user_id, u.role, _cache)
    actor = _schedule_start_actor(u, "START")
    explicit_start = body.status == ScheduleStatus.RUNNING

    if out["immediate_start"] or explicit_start:
        # 設備忙碌時不會啟動；排程維持「已確認」，由 fallback 於設備空出後重試。
        start_result = await start_schedule_service(schedule_id, actor, _states)
        if explicit_start and not start_result.started:
            raise schedule_start_http_error(start_result)
        out["result"] = await asyncio.to_thread(get_schedule, schedule_id)
    elif _scheduler and out["scheduled_start"]:
        _register_schedule_start_job(
            _scheduler,
            schedule_id,
            _states,
            out["scheduled_start"],
        )

    if body.status == ScheduleStatus.CANCELLED and _scheduler:
        try:
            _scheduler.remove_job(f"sched_{schedule_id}")
        except Exception:
            pass
    if out["cancelled_device_id"]:
        await _force_normal_stop(out["cancelled_device_id"], _states)
    if out["completed_device_id"]:
        await _states.finish(out["completed_device_id"], notify=False)

    return out["result"]


def _delete_schedule_db(schedule_id: int, user_id, role):
    with SessionLocal() as db:
        s = db.query(Schedule).filter(Schedule.id == schedule_id).first()
        if not s:
            raise HTTPException(status_code=404, detail="找不到排程")
        stop_device_id = s.device_id if s.status == ScheduleStatus.RUNNING else None
        detail = f"{s.project_number} / {s.sample_name}"
        db.query(ScheduleFixture).filter(ScheduleFixture.schedule_id == schedule_id).delete(synchronize_session=False)
        # 刪排程＝比照取消：預約的丟掉、借出中的收回來（不是連借用紀錄一起硬刪）。
        # 借出歷史要留著才查得到那批治具曾被誰借走、何時還。
        _release_schedule_fixtures(db, schedule_id, _now_utc_naive(), return_loaned=True)
        # 排程本身要刪掉，留下來的借用紀錄不能再指向一筆不存在的排程
        # （外鍵的 SET NULL 也會做同一件事，這裡明寫是為了讓刪除的意圖留在程式碼裡）
        db.query(FixtureLoan).filter(
            FixtureLoan.schedule_id == schedule_id,
        ).update({"schedule_id": None}, synchronize_session=False)
        db.delete(s)
        log_audit(db, str(user_id or "unknown"), role, "DELETE", "schedule", schedule_id, detail)
        db.commit()
    return stop_device_id


@router.delete("/{schedule_id}")
async def delete_schedule(schedule_id: int, request: Request, _: None = Depends(require_admin)):
    _states = request.app.state.DEVICE_STATE
    _scheduler = getattr(request.app.state, "scheduler", None)
    u = current_user(request)
    user_id = u.user_id

    stop_device_id = await asyncio.to_thread(_delete_schedule_db, schedule_id, user_id, u.role)

    if _scheduler:
        try:
            _scheduler.remove_job(f"sched_{schedule_id}")
        except Exception:
            pass
    if stop_device_id:
        await _force_normal_stop(stop_device_id, _states)

    return {"ok": True}


# ── 條件確認端點 ──────────────────────────────────────────────────────────────


def _confirm_condition_db(schedule_id: int, now, user_id, role):
    with SessionLocal() as db:
        schedule = db.query(Schedule).filter(Schedule.id == schedule_id).first()
        if not schedule:
            raise HTTPException(status_code=404, detail="找不到排程")
        if schedule.status != ScheduleStatus.RUNNING:
            raise HTTPException(status_code=400, detail="排程不在進行中狀態")

        conditions = _parse_conditions(schedule.conditions)
        idx = schedule.current_condition_index or 0
        progress_is_broken = (
            not isinstance(conditions, list)
            or not conditions
            or not isinstance(idx, int)
            or idx < 0
            or idx > len(conditions)
        )

        if progress_is_broken:
            # 交給 start_schedule 的 BROKEN transition 收斂為 ERROR 並釋放治具；
            # 不能在這裡誤判為全部完成，也不能只回 400 讓 RUNNING 永久卡住。
            return {"completed": False, "push_msg": None}
        if idx < len(conditions):
            next_sop_id = conditions[idx]
            log_audit(db, str(user_id or "unknown"), role, "CONFIRM_CONDITION", "schedule", schedule_id,
                      f"條件 {idx}/{len(conditions)}，下一條：{next_sop_id}")
            db.commit()
            return {"completed": False, "push_msg": None}
        else:
            _complete_schedule(db, schedule, now)
            log_audit(db, str(user_id or "unknown"), role, "COMPLETE", "schedule", schedule_id,
                      f"{schedule.project_number} / {schedule.sample_name}")
            db.commit()
            return {
                "completed": True,
                "next_sop_id": None,
                "push_msg": (
                    f"✅ 測試完成\n專案：{schedule.project_number} / {schedule.sample_name}"
                    f"\n設備：{schedule.device_id}"
                ),
            }


@router.post("/{schedule_id}/confirm-condition")
async def confirm_condition(schedule_id: int, request: Request, _: None = Depends(require_admin)):
    states = request.app.state.DEVICE_STATE
    u = current_user(request)
    user_id = u.user_id

    result = await asyncio.to_thread(_confirm_condition_db, schedule_id, _now_utc_naive(), user_id, u.role)

    if result["completed"]:
        asyncio.create_task(push_message(result["push_msg"]))
        return {"status": "completed"}

    start_result = await start_schedule_service(
        schedule_id,
        _schedule_start_actor(u, "START_CONDITION"),
        states,
        continuation=True,
    )
    if not start_result.started:
        raise schedule_start_http_error(start_result)
    return {"status": "started", "sop_id": start_result.sop_id}


@router.post("/{schedule_id}/start")
async def start_schedule_route(schedule_id: int, request: Request, _: None = Depends(require_admin)):
    """手動立即啟動「已確認」排程（補救 APScheduler 漏掉的情況）。"""
    states = request.app.state.DEVICE_STATE
    u = current_user(request)
    result = await start_schedule_service(
        schedule_id,
        _schedule_start_actor(u, "START"),
        states,
    )
    if not result.started:
        raise schedule_start_http_error(result)
    return {
        "status": "started",
        "device_id": result.device_id,
        "sop_id": result.sop_id,
    }


# ── Device Blocked Periods 端點 ────────────────────────────────────────────


def _blocked_period_dict(b: DeviceBlockedPeriod) -> dict:
    return {
        "id": b.id,
        "device_id": b.device_id,
        "start_time": b.start_time,
        "end_time": b.end_time,
        "reason": b.reason,
        "created_by": b.created_by,
        "created_at": b.created_at,
    }


def _blocked_period_label(b: DeviceBlockedPeriod) -> str:
    return (
        f"{b.device_id} {b.start_time.isoformat()}～{b.end_time.isoformat()}"
        f"（{b.reason or '未填原因'}）"
    )


@blocked_router.get("", response_model=list[BlockedPeriodOut])
def list_blocked_periods():
    with SessionLocal() as db:
        items = db.query(DeviceBlockedPeriod).order_by(DeviceBlockedPeriod.start_time).all()
        return [_blocked_period_dict(b) for b in items]


@blocked_router.post("", response_model=BlockedPeriodOut, status_code=201)
def create_blocked_period(body: BlockedPeriodCreate, actor=Depends(require_admin)):
    if body.end_time <= body.start_time:
        raise HTTPException(status_code=400, detail="結束時間必須晚於開始時間")

    if body.device_id not in DEVICE_IDS:
        raise HTTPException(status_code=400, detail=f"無效的設備 ID：{body.device_id}")

    with SessionLocal() as db:
        b = DeviceBlockedPeriod(
            device_id=body.device_id,
            start_time=_to_naive_utc(body.start_time),
            end_time=_to_naive_utc(body.end_time),
            reason=body.reason,
            created_by=actor.user_id,
        )
        db.add(b)
        db.flush()
        log_audit(
            db,
            str(actor.user_id or "unknown"),
            actor.role,
            "CREATE",
            "device_blocked_period",
            b.id,
            f"新增設備不可用時段：{_blocked_period_label(b)}",
        )
        db.commit()
        db.refresh(b)
        return _blocked_period_dict(b)


@blocked_router.patch("/{period_id}", response_model=BlockedPeriodOut)
def update_blocked_period(period_id: int, body: BlockedPeriodPatch, actor=Depends(require_admin)):
    with SessionLocal() as db:
        b = db.query(DeviceBlockedPeriod).filter(DeviceBlockedPeriod.id == period_id).first()
        if not b:
            raise HTTPException(status_code=404, detail="找不到紀錄")
        before = _blocked_period_label(b)
        if body.device_id is not None:
            if body.device_id not in DEVICE_IDS:
                raise HTTPException(status_code=400, detail=f"無效的設備 ID：{body.device_id}")
            b.device_id = body.device_id
        if body.start_time is not None:
            b.start_time = _to_naive_utc(body.start_time)
        if body.end_time is not None:
            b.end_time = _to_naive_utc(body.end_time)
        if body.reason is not None:
            b.reason = body.reason
        if b.end_time <= b.start_time:
            raise HTTPException(status_code=400, detail="結束時間必須晚於開始時間")
        after = _blocked_period_label(b)
        log_audit(
            db,
            str(actor.user_id or "unknown"),
            actor.role,
            "UPDATE",
            "device_blocked_period",
            period_id,
            f"更新設備不可用時段：{before} → {after}",
        )
        db.commit()
        db.refresh(b)
        return _blocked_period_dict(b)


@blocked_router.delete("/{period_id}")
def delete_blocked_period(period_id: int, actor=Depends(require_admin)):
    with SessionLocal() as db:
        b = db.query(DeviceBlockedPeriod).filter(DeviceBlockedPeriod.id == period_id).first()
        if not b:
            raise HTTPException(status_code=404, detail="找不到紀錄")
        detail = f"刪除設備不可用時段：{_blocked_period_label(b)}"
        db.delete(b)
        log_audit(
            db,
            str(actor.user_id or "unknown"),
            actor.role,
            "DELETE",
            "device_blocked_period",
            period_id,
            detail,
        )
        db.commit()
    return {"ok": True}
