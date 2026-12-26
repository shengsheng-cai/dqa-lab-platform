"""治具庫存與借還生命週期的唯一業務邊界。

這個模組同時提供兩種不同層級的函式：

- 排程 service 可用的 transaction primitives 不依賴 FastAPI，包含
  ``activate_schedule_loans`` 與 ``release_schedule_loans``。
- route workflows 與 guards 會以 ``HTTPException`` 回報輸入或狀態錯誤，
  包含 ``assert_stock_available``、數量寫入及手動借還函式。

背景排程不得呼叫會丟出 ``HTTPException`` 的 route helpers；若要共用新的
守衛，應先回傳 domain result 或丟出 domain exception，再由 route 轉成 HTTP。
所有呼叫端都不得自行拼湊可借量公式或直接改借還狀態。
"""

import datetime
import time
from dataclasses import dataclass

from fastapi import HTTPException
from sqlalchemy import func
from sqlalchemy.exc import OperationalError

from .audit_log import log_audit
from .models import (
    Fixture,
    FixtureInventoryLog,
    FixtureInventoryLogEdit,
    FixtureLoan,
    ReturnCondition,
)

LOAN_RESERVED = "reserved"
LOAN_LOANED = "loaned"
LOAN_RETURNED = "returned"
LOAN_DAMAGED = "damaged"
LOAN_LOST = "lost"

ACTIVE_LOAN_STATUSES = (LOAN_LOANED, LOAN_RESERVED)
_ENDED_LOAN_LABELS = {LOAN_RETURNED: "已歸還", LOAN_DAMAGED: "損壞", LOAN_LOST: "遺失"}

_SQLITE_LOCK_RETRY_SECONDS = 5.0
_SQLITE_LOCK_POLL_SECONDS = 0.01


@dataclass(frozen=True)
class StockCounts:
    """一支治具的數量拆解：借出中 / 預約中 / 損壞 / 還能借。"""

    loaned: int
    reserved: int
    damaged: int
    available: int

    @property
    def units_out(self) -> int:
        """不在架上的件數：借出加預約。現場數不到，總數也不能比它少。"""
        return self.loaned + self.reserved


def acquire_fixture_allocation_lock(db) -> None:
    """在第一次讀庫存前序列化 SQLite 的借用／預約交易。

    SQLite 沒有 row-level ``FOR UPDATE``；``BEGIN IMMEDIATE`` 會先取得寫入保留鎖，
    直到呼叫端 commit／rollback 才釋放。如此第二個請求只能在前一筆提交後重新計算
    可借量。這必須是 session 的第一個 DB 操作，否則先前讀到的資料可能已經過期。

    測試使用 shared-cache in-memory SQLite，鎖衝突會立即回 ``SQLITE_LOCKED``，不會
    像檔案型 SQLite 等待 busy timeout，因此在同一個短期限內重試。
    """
    if db.get_bind().dialect.name != "sqlite":
        return
    if db.in_transaction():
        raise RuntimeError("治具配置鎖必須在 session 的第一次資料庫操作前取得")

    deadline = time.monotonic() + _SQLITE_LOCK_RETRY_SECONDS
    while True:
        try:
            db.connection().exec_driver_sql("BEGIN IMMEDIATE")
            return
        except OperationalError as exc:
            db.rollback()
            if "locked" not in str(exc).lower() or time.monotonic() >= deadline:
                raise
            time.sleep(_SQLITE_LOCK_POLL_SECONDS)


def build_loan_qty_map(db, fixture_ids: list[int]) -> dict:
    """一次 GROUP BY 查回所有 fixture 的借用數量。"""
    if not fixture_ids:
        return {}
    rows = (
        db.query(FixtureLoan.fixture_id, FixtureLoan.status, func.sum(FixtureLoan.quantity))
        .filter(FixtureLoan.fixture_id.in_(fixture_ids))
        .group_by(FixtureLoan.fixture_id, FixtureLoan.status)
        .all()
    )
    return {(fixture_id, status): quantity for fixture_id, status, quantity in rows}


def stock_counts(fixture: Fixture, loan_map: dict) -> StockCounts:
    """回傳庫存拆解；所有顯示與借出守衛共用同一份公式。"""
    loaned = loan_map.get((fixture.id, LOAN_LOANED), 0)
    reserved = loan_map.get((fixture.id, LOAN_RESERVED), 0)
    damaged = loan_map.get((fixture.id, LOAN_DAMAGED), 0)
    return StockCounts(
        loaned=loaned,
        reserved=reserved,
        damaged=damaged,
        available=max(0, fixture.total_quantity - loaned - reserved - damaged),
    )


def fetch_fixtures_map(db, fixture_ids) -> dict[int, Fixture]:
    ids = set(fixture_ids)
    if not ids:
        return {}
    return {
        fixture.id: fixture
        for fixture in db.query(Fixture).filter(Fixture.id.in_(ids)).all()
    }


def assert_stock_available(db, needed: dict[int, int]) -> None:
    """HTTP route guard：確認每支治具都還在、也借得夠，有一支不行就中止整筆操作。"""
    if not needed:
        return
    loan_map = build_loan_qty_map(db, list(needed))
    fixtures = fetch_fixtures_map(db, needed)
    for fixture_id, quantity in needed.items():
        if quantity <= 0:
            raise HTTPException(status_code=400, detail="治具數量必須大於 0")
        fixture = fixtures.get(fixture_id)
        if fixture is None:
            raise HTTPException(status_code=404, detail=f"治具不存在（#{fixture_id}）")
        assert_fixture_not_deleted(fixture)
        available = stock_counts(fixture, loan_map).available
        if available < quantity:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"治具庫存不足：{fixture.interface_type} {fixture.form_factor} "
                    f"需要 {quantity} 件，目前可借 {available} 件"
                ),
            )


def require_nonnegative_quantity(quantity: int, label: str = "庫存數量") -> int:
    """HTTP route guard：拒絕負數數量並回傳通過驗證的值。"""
    if quantity < 0:
        raise HTTPException(status_code=400, detail=f"{label}不可為負數")
    return quantity


def assert_loan_open(loan: FixtureLoan) -> None:
    """HTTP route guard：已經結束的借用沒有期限可延。"""
    if loan.status not in ACTIVE_LOAN_STATUSES:
        ended = _ENDED_LOAN_LABELS.get(loan.status, f"結束（{loan.status}）")
        raise HTTPException(status_code=400, detail=f"這筆借用已經是「{ended}」，不能再延期")


def set_fixture_quantity(fixture: Fixture, quantity: int) -> int:
    """設定總庫存；所有寫入路徑都必須經過這道非負數守衛。"""
    fixture.total_quantity = require_nonnegative_quantity(quantity)
    return fixture.total_quantity


def adjust_fixture_quantity(fixture: Fixture, delta: int) -> int:
    """以差額調整總庫存，並確保結果不會小於零。"""
    return set_fixture_quantity(fixture, (fixture.total_quantity or 0) + delta)


def _fixture_name(fixture: Fixture) -> str:
    """錯誤訊息裡的治具名稱；整批盤點時要靠它說出是哪一種擋住了。"""
    return f"{fixture.interface_type} — {fixture.form_factor}"


def assert_fixture_not_deleted(fixture: Fixture) -> None:
    """HTTP route guard：已刪除的治具不能再盤點、借出、採購或做其他修改。

    治具刪除後資料列和數量都還在，只是清單上看不到；照樣存的話，改到的是沒有人看得到的庫存，
    或是預約到現場已經沒有的治具。
    """
    if not fixture.is_active:
        raise HTTPException(
            status_code=404,
            detail=f"{_fixture_name(fixture)} 已經被刪除，不能再使用",
        )


def record_inventory_count(
    db,
    fixture: Fixture,
    actual_quantity: int,
    user_id,
    counted_by,
    role,
) -> tuple[FixtureInventoryLog, int, int]:
    """套用盤點數量、建立盤點紀錄與 audit；不 commit。

    盤點填的是現場數到的數量。有借出或預約在外時，現場數不到那幾件，照數到的覆寫總數會把
    還在外面的從庫存裡扣掉，歸還後也回不來，所以直接拒絕；確定要改總數的走編輯治具。
    """
    assert_fixture_not_deleted(fixture)
    require_nonnegative_quantity(actual_quantity, f"{_fixture_name(fixture)} 的盤點數量")
    counts = stock_counts(fixture, build_loan_qty_map(db, [fixture.id]))
    if counts.units_out:
        raise HTTPException(
            status_code=409,
            detail=(
                f"{_fixture_name(fixture)} 還有 "
                f"{counts.units_out} 件借出或預約在外，現場數不到完整數量；"
                "歸還後再盤，確定要改總數請用「編輯」"
            ),
        )
    previous = fixture.total_quantity
    set_fixture_quantity(fixture, actual_quantity)
    difference = actual_quantity - previous
    log = FixtureInventoryLog(
        fixture_id=fixture.id,
        previous_quantity=previous,
        counted_quantity=actual_quantity,
        difference=difference,
        counted_by=counted_by,
    )
    db.add(log)
    log_audit(
        db,
        str(user_id or "unknown"),
        role,
        "INVENTORY",
        "fixture",
        fixture.id,
        f"盤點：{previous} → {actual_quantity}（差：{difference:+d}）",
    )
    return log, previous, difference


def _require_reason(reason: str, fixture: Fixture, action: str) -> str:
    """HTTP route guard：改或刪盤點紀錄一定要說明原因，只填空格不算；回傳去掉頭尾空白的原因。"""
    reason = reason.strip()
    if not reason:
        raise HTTPException(
            status_code=400,
            detail=f"{action} {_fixture_name(fixture)} 的盤點紀錄要填原因",
        )
    return reason


@dataclass(frozen=True)
class CountCorrection:
    """更正一筆盤點之後的結果，讓呼叫端講得出庫存有沒有動、從幾變幾。"""

    stock_before: int
    stock_after: int
    recounted_later: bool


def update_inventory_log_count(
    db,
    fixture: Fixture,
    log: FixtureInventoryLog,
    actual_quantity: int,
    reason: str,
    user_id,
    edited_by,
    role,
) -> CountCorrection:
    """更正既有盤點紀錄、留下修改紀錄並寫 audit，庫存只補「更正後 − 原本數到」的差額；不 commit。

    不能直接把庫存設成更正後的數字：盤點之後可能又到貨或遺失，直接覆寫會把那些變動蓋掉。
    後來又盤過一次的，庫存已經以那次為準，這裡只改紀錄。
    數字沒變就不算修改：不用填原因，也不留任何紀錄。
    """
    assert_fixture_not_deleted(fixture)
    require_nonnegative_quantity(actual_quantity, f"{_fixture_name(fixture)} 的盤點數量")
    recounted_later = (
        db.query(FixtureInventoryLog.id)
        .filter(
            FixtureInventoryLog.fixture_id == fixture.id,
            FixtureInventoryLog.id > log.id,
        )
        .first()
        is not None
    )
    before = fixture.total_quantity
    previous_count = log.counted_quantity
    delta = actual_quantity - previous_count
    if not delta:
        return CountCorrection(before, before, recounted_later)
    reason = _require_reason(reason, fixture, "修改")
    if not recounted_later:
        _assert_correction_covers_units_out(db, fixture, before + delta)
        adjust_fixture_quantity(fixture, delta)
    log.counted_quantity = actual_quantity
    log.difference = actual_quantity - log.previous_quantity
    db.add(FixtureInventoryLogEdit(
        log_id=log.id,
        old_quantity=previous_count,
        new_quantity=actual_quantity,
        reason=reason,
        edited_by=edited_by,
    ))
    stock_note = (
        "之後又盤過，庫存不動"
        if recounted_later
        else f"庫存 {before} → {fixture.total_quantity}"
    )
    log_audit(
        db,
        str(user_id or "unknown"),
        role,
        "INVENTORY_LOG_UPDATE",
        "fixture",
        fixture.id,
        f"修改盤點紀錄 #{log.id}：{previous_count} → {actual_quantity}（{stock_note}），原因：{reason}",
    )
    return CountCorrection(before, fixture.total_quantity, recounted_later)


def delete_inventory_log(
    db, fixture: Fixture, log: FixtureInventoryLog, reason: str, user_id, role
) -> None:
    """刪除盤點紀錄並寫 audit，庫存不動；不 commit。

    紀錄刪掉後只剩 audit 可查，所以治具、盤到幾、為什麼刪都要寫進去。
    """
    reason = _require_reason(reason, fixture, "刪除")
    db.delete(log)
    log_audit(
        db,
        str(user_id or "unknown"),
        role,
        "INVENTORY_LOG_DELETE",
        "fixture",
        log.fixture_id,
        f"刪除盤點紀錄 #{log.id}：{_fixture_name(fixture)}，"
        f"盤點前 {log.previous_quantity}、盤到 {log.counted_quantity}，原因：{reason}",
    )


@dataclass(frozen=True)
class InventoryBatchResult:
    """整批盤點實際做了什麼。"""

    corrected: list[tuple[FixtureInventoryLog, CountCorrection]]
    deleted: list[int]
    created: list[tuple[FixtureInventoryLog, Fixture]]


def apply_inventory_batch(
    db,
    *,
    corrections: list[tuple[int, int, int, str]],
    deletions: list[tuple[int, int, str]],
    counts: list[tuple[int, int]],
    user_id,
    counted_by,
    role,
) -> InventoryBatchResult:
    """套用一次盤點的更正、刪除與新增；不 commit，任何一筆不行就丟例外由呼叫端整批退回。

    corrections 是（紀錄 id, 治具 id, 更正後數量, 原因），deletions 是（紀錄 id, 治具 id, 原因），
    counts 是（治具 id, 數到的數量）。

    更正一定要在刪除之前：更正看「後來有沒有又盤過」決定要不要動庫存，
    先刪掉後來那筆就認不出來，庫存會多補或少補。
    """
    fixtures = fetch_fixtures_map(
        db,
        [fixture_id for _, fixture_id, *_ in corrections]
        + [fixture_id for _, fixture_id, _ in deletions]
        + [fixture_id for fixture_id, _ in counts],
    )
    log_ids = {log_id for log_id, *_ in corrections} | {log_id for log_id, *_ in deletions}
    # 編號和治具都對得上才算同一筆：SQLite 會把刪掉的紀錄編號再發給下一筆，
    # 只認編號的話，會改到或刪掉別人剛盤的另一種治具
    logs = {
        (log.id, log.fixture_id): log
        for log in db.query(FixtureInventoryLog).filter(FixtureInventoryLog.id.in_(log_ids))
    }

    corrected = []
    for log_id, fixture_id, actual_quantity, reason in corrections:
        log, fixture = logs.get((log_id, fixture_id)), fixtures.get(fixture_id)
        if log is None or fixture is None:
            name = f"{_fixture_name(fixture)} 的" if fixture else ""
            raise HTTPException(
                status_code=404,
                detail=f"{name}盤點紀錄已經被刪除，請把那一列刪掉再儲存",
            )
        result = update_inventory_log_count(
            db, fixture, log, actual_quantity, reason, user_id, counted_by, role
        )
        corrected.append((log, result))

    # 別人已經刪掉的略過：結果就是使用者要的，不該因此擋住其他變更
    deleted = []
    for log_id, fixture_id, reason in deletions:
        # 同一筆送兩次時，第二次已經拿不到，不會重複刪
        log = logs.pop((log_id, fixture_id), None)
        if log is not None:
            delete_inventory_log(db, fixtures[fixture_id], log, reason, user_id, role)
            deleted.append(log_id)

    created = []
    for fixture_id, actual_quantity in counts:
        fixture = fixtures.get(fixture_id)
        if fixture is None:
            raise HTTPException(status_code=404, detail=f"治具不存在（#{fixture_id}）")
        log, _, _ = record_inventory_count(
            db, fixture, actual_quantity, user_id, counted_by, role
        )
        created.append((log, fixture))
    return InventoryBatchResult(corrected, deleted, created)


def _assert_correction_covers_units_out(db, fixture: Fixture, corrected: int) -> None:
    """HTTP route guard：更正後的總數不能是負數，也不能比借出加預約的還少。"""
    units_out = stock_counts(fixture, build_loan_qty_map(db, [fixture.id])).units_out
    if corrected >= units_out:
        return
    reason = (
        f"還有 {units_out} 件借出或預約在外，庫存不能比這個少"
        if units_out
        else "庫存不能是負數"
    )
    raise HTTPException(
        status_code=409,
        detail=(
            f"{_fixture_name(fixture)} 目前庫存 {fixture.total_quantity} 件，"
            f"照這次更正會變成 {corrected} 件；{reason}"
        ),
    )


def create_manual_loan(
    db,
    fixture: Fixture,
    *,
    borrower_name: str,
    borrower_user_id,
    device_id,
    project_name,
    quantity: int,
    due_date,
    loan_date: datetime.datetime,
) -> FixtureLoan:
    """建立手動借出；借出狀態只由生命週期模組指定。"""
    assert_stock_available(db, {fixture.id: quantity})
    loan = FixtureLoan(
        fixture_id=fixture.id,
        borrower_name=borrower_name,
        borrower_user_id=borrower_user_id,
        device_id=device_id,
        project_name=project_name,
        quantity=quantity,
        due_date=due_date,
        status=LOAN_LOANED,
        loan_date=loan_date,
    )
    db.add(loan)
    fixture.loan_count += 1
    return loan


def create_schedule_reservation(
    db,
    *,
    schedule_id: int,
    fixture_id: int,
    borrower_name: str,
    borrower_user_id,
    device_id,
    project_name: str,
    quantity: int,
    due_date,
) -> FixtureLoan:
    """建立排程預約；呼叫端須先以加總後數量通過庫存檢查。"""
    loan = FixtureLoan(
        schedule_id=schedule_id,
        fixture_id=fixture_id,
        borrower_name=borrower_name,
        borrower_user_id=borrower_user_id,
        device_id=device_id,
        project_name=project_name,
        quantity=quantity,
        due_date=due_date,
        status=LOAN_RESERVED,
    )
    db.add(loan)
    return loan


def sync_schedule_reservations(db, schedule_id: int, device_id, due_date) -> None:
    db.query(FixtureLoan).filter(
        FixtureLoan.schedule_id == schedule_id,
        FixtureLoan.status == LOAN_RESERVED,
    ).update(
        {"device_id": device_id, "due_date": due_date},
        synchronize_session=False,
    )


def activate_schedule_loans(
    db,
    schedule_id: int,
    loan_date: datetime.datetime,
) -> None:
    """將一筆排程的預約原子轉為借出。"""
    db.query(FixtureLoan).filter(
        FixtureLoan.schedule_id == schedule_id,
        FixtureLoan.status == LOAN_RESERVED,
    ).update(
        {"status": LOAN_LOANED, "loan_date": loan_date},
        synchronize_session=False,
    )


def release_schedule_loans(
    db,
    schedule_id: int,
    return_date: datetime.datetime,
    *,
    return_loaned: bool = False,
) -> None:
    """排程終止時刪除預約，必要時一併歸還已借出的治具。"""
    db.query(FixtureLoan).filter(
        FixtureLoan.schedule_id == schedule_id,
        FixtureLoan.status == LOAN_RESERVED,
    ).delete(synchronize_session=False)
    if return_loaned:
        db.query(FixtureLoan).filter(
            FixtureLoan.schedule_id == schedule_id,
            FixtureLoan.status == LOAN_LOANED,
        ).update(
            {"status": LOAN_RETURNED, "return_date": return_date},
            synchronize_session=False,
        )


def finish_manual_loan(
    db,
    loan: FixtureLoan,
    return_condition: ReturnCondition,
    return_date: datetime.datetime,
) -> None:
    """結束手動借出並處理正常、損壞、遺失三種結果。

    只收手動借出的紀錄。排程擁有的預約與借出由排程取消或結案時的
    release_schedule_loans 釋放：在這裡歸還一筆預約，排程詳情仍會顯示有預約，
    但測試開始時已經沒有預約可以轉成借出（activate_schedule_loans 靜靜更新 0 列），
    那份庫存已經回到可借池；選「遺失」還會扣掉一件根本沒被拿走的治具。
    """
    # 先判斷屬不屬於排程：排程的預約還沒結束，用「此紀錄已結束」回它會把人導向錯的方向。
    if loan.schedule_id is not None:
        raise HTTPException(
            status_code=400,
            detail="這筆借用屬於排程，請到排程頁面取消或結案來歸還",
        )
    if loan.status != LOAN_LOANED:
        raise HTTPException(status_code=400, detail="此紀錄已結束")

    loan.return_date = return_date
    loan.return_condition = return_condition

    if return_condition == ReturnCondition.NORMAL:
        loan.status = LOAN_RETURNED
    elif return_condition == ReturnCondition.DAMAGED:
        loan.status = LOAN_DAMAGED
    elif return_condition == ReturnCondition.LOST:
        loan.status = LOAN_LOST
        fixture = db.query(Fixture).filter(Fixture.id == loan.fixture_id).first()
        if fixture is not None:
            set_fixture_quantity(
                fixture,
                max(0, (fixture.total_quantity or 0) - loan.quantity),
            )
