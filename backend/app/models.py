from sqlalchemy import (
    create_engine,
    event,
    String,
    Integer,
    Float,
    DateTime,
    Text,
    Boolean,
    ForeignKey,
    Index,
    MetaData,
    false,
)
from sqlalchemy.orm import DeclarativeBase, sessionmaker, Mapped, mapped_column
from enum import StrEnum
import datetime
import logging
import os
from typing import Optional

logger = logging.getLogger("models")

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _normalize_database_url(raw_url: str | None) -> str:
    """Resolve relative SQLite paths to BASE_DIR-anchored absolute paths to avoid cwd-dependent duplicates."""
    if not raw_url:
        return f"sqlite:///{os.path.join(BASE_DIR, 'aicm.db')}"

    if raw_url in {"sqlite://", "sqlite:///:memory:"}:
        return raw_url

    if raw_url.startswith("sqlite:////"):
        return raw_url

    if raw_url.startswith("sqlite:///"):
        rel_path = raw_url[len("sqlite:///"):]
        if rel_path.startswith("./"):
            rel_path = rel_path[2:]
        abs_path = os.path.abspath(os.path.join(BASE_DIR, rel_path))
        return f"sqlite:///{abs_path}"

    return raw_url


_db_url = os.getenv("DATABASE_URL")
SQLALCHEMY_DATABASE_URL = _normalize_database_url(_db_url)

_connect_args = {"check_same_thread": False} if SQLALCHEMY_DATABASE_URL.startswith("sqlite") else {}
_pool_kwargs = (
    {"pool_pre_ping": True, "pool_recycle": 300}
    if not SQLALCHEMY_DATABASE_URL.startswith("sqlite")
    else {"pool_pre_ping": True}
)
engine = create_engine(SQLALCHEMY_DATABASE_URL, connect_args=_connect_args, **_pool_kwargs)


def make_session_factory(target_engine) -> sessionmaker:
    """正式程式與測試共用的 session 設定。

    測試各自寫一份的話，少了 autoflush=False 就會報出正式環境沒有的錯。
    """
    return sessionmaker(autocommit=False, autoflush=False, bind=target_engine)


SessionLocal = make_session_factory(engine)


def _enable_sqlite_foreign_keys(target_engine) -> None:
    """打開 SQLite 的外鍵檢查。

    SQLite 預設不理會外鍵宣告，而且這個開關是每條連線各自設定，所以要掛在 connect 事件上。
    沒開的話，刪掉被引用的資料只會留下指向不存在資料的孤兒 ID，schema 上寫的關聯等於裝飾。
    """
    if target_engine.dialect.name != "sqlite":
        return

    @event.listens_for(target_engine, "connect")
    def _set_sqlite_pragma(dbapi_connection, _connection_record):
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()


def _discard_unsent_writes(dbapi_connection, _connection_record, _reset_state) -> None:
    """連線歸還時，把還沒送出成功的內容退回。

    送出（commit）失敗時 SQLite 的交易仍然有效，而 SQLAlchemy 還連線時會以為已經退回過就跳過。
    沒存成的內容留在連線上，畫面說失敗、資料之後卻被別的存檔一起存進去；重試的地方會存兩次，
    留著的那筆還占著寫入，害下一筆也存不進去。在這裡做一次，每個存檔的地方就不用各自記得退回。
    """
    dbapi_connection.rollback()


def configure_engine(target_engine) -> None:
    """每個 engine 都要有的設定，建好就掛上。

    做成公開函式是因為測試自己建 engine，要能掛上同一份設定；session 則用 make_session_factory 建。
    Alembic 自己建的 engine 刻意不掛：SQLite 改表是「建新表→複製資料→丟掉舊表→改名」，開著外鍵檢查跑會被自己擋下來。
    """
    _enable_sqlite_foreign_keys(target_engine)
    event.listen(target_engine, "reset", _discard_unsent_writes)


configure_engine(engine)


def _utcnow() -> datetime.datetime:
    return datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)


class Base(DeclarativeBase):
    # 外鍵約束的名字由這條規則產生。SQLite 不能單獨 ALTER 掉一個約束，改外鍵一律要整表重建，
    # 而重建前得先叫得出名字；規則寫在這裡，migration 就不必替每條外鍵各取一個。
    metadata = MetaData(
        naming_convention={
            # "ix" 是 SQLAlchemy 的預設值，這裡要原樣抄回來——naming_convention 是整份取代，
            # 只寫 fk 會把索引的命名規則一起蓋掉，index=True 的索引就變成沒有名字。
            "ix": "ix_%(column_0_label)s",
            "fk": "fk_%(table_name)s_%(column_0_name)s",
        }
    )


# ---------- 使用者（多用戶權限）----------
class User(Base):
    __tablename__ = "users"

    id: Mapped[int] = mapped_column(primary_key=True, index=True)
    username: Mapped[str] = mapped_column(String, unique=True, index=True)
    display_name: Mapped[str] = mapped_column(String)
    hashed_password: Mapped[str] = mapped_column(String)
    role: Mapped[str] = mapped_column(String, default="admin")
    # role: admin / guest
    line_user_id: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    loan_limit: Mapped[int] = mapped_column(Integer, default=10)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    # token 持久化（後端重啟不失效）
    current_token: Mapped[Optional[str]] = mapped_column(
        String, nullable=True, index=True
    )
    token_expires_at: Mapped[Optional[datetime.datetime]] = mapped_column(
        DateTime, nullable=True
    )
    created_at: Mapped[datetime.datetime] = mapped_column(
        DateTime, default=_utcnow
    )


# ---------- 治具基本資料 ----------
class Fixture(Base):
    __tablename__ = "fixtures"

    id: Mapped[int] = mapped_column(primary_key=True, index=True)
    priority: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    interface_type: Mapped[str] = mapped_column(String)
    form_factor: Mapped[str] = mapped_column(String)
    size: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    purpose: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    estimated_usage: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    total_quantity: Mapped[int] = mapped_column(Integer, default=0)
    shortage: Mapped[int] = mapped_column(Integer, default=0)
    usage_frequency: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    replacement_years: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    note: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    keeper_name: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    keeper_user_id: Mapped[Optional[int]] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
    deputy_name: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    vendor: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    model_number: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    spec: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    lead_time: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    unit_price: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    loan_count: Mapped[int] = mapped_column(Integer, default=0)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime.datetime] = mapped_column(
        DateTime, default=_utcnow
    )

    __table_args__ = (Index("ix_fixtures_interface_type", "interface_type"),)


# ---------- 治具盤點紀錄 ----------
class FixtureInventoryLog(Base):
    __tablename__ = "fixture_inventory_logs"

    id: Mapped[int] = mapped_column(primary_key=True, index=True)
    fixture_id: Mapped[int] = mapped_column(
        ForeignKey("fixtures.id", ondelete="RESTRICT"),
        index=True,
    )
    previous_quantity: Mapped[int] = mapped_column(Integer)
    counted_quantity: Mapped[int] = mapped_column(Integer)
    difference: Mapped[int] = mapped_column(Integer)  # counted - previous
    counted_at: Mapped[datetime.datetime] = mapped_column(
        DateTime, default=_utcnow
    )
    counted_by: Mapped[Optional[str]] = mapped_column(String, nullable=True)


class FixtureInventoryLogEdit(Base):
    """盤點數字每改一次留一筆：原本幾、改成幾、誰、什麼時候、為什麼。

    盤點紀錄刪掉時這裡一定要跟著刪：SQLite 會把刪掉的編號發給下一筆盤點，
    留著的話，舊的修改紀錄會掛到別種治具剛盤的那筆上。刪除後要查，看稽核日誌。
    """

    __tablename__ = "fixture_inventory_log_edits"

    id: Mapped[int] = mapped_column(primary_key=True, index=True)
    log_id: Mapped[int] = mapped_column(
        ForeignKey("fixture_inventory_logs.id", ondelete="CASCADE"),
        index=True,
    )
    old_quantity: Mapped[int] = mapped_column(Integer)
    new_quantity: Mapped[int] = mapped_column(Integer)
    reason: Mapped[str] = mapped_column(Text)
    edited_by: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    edited_at: Mapped[datetime.datetime] = mapped_column(
        DateTime, default=_utcnow
    )


# ---------- 治具借出紀錄 ----------
class FixtureLoan(Base):
    __tablename__ = "fixture_loans"

    id: Mapped[int] = mapped_column(primary_key=True, index=True)
    fixture_id: Mapped[int] = mapped_column(
        ForeignKey("fixtures.id", ondelete="RESTRICT"),
        index=True,
    )
    borrower_name: Mapped[str] = mapped_column(String)
    borrower_user_id: Mapped[Optional[int]] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
    device_id: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    project_name: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    quantity: Mapped[int] = mapped_column(Integer, default=1)
    loan_date: Mapped[datetime.datetime] = mapped_column(
        DateTime, default=_utcnow
    )
    due_date: Mapped[Optional[datetime.datetime]] = mapped_column(
        DateTime, nullable=True
    )
    return_date: Mapped[Optional[datetime.datetime]] = mapped_column(
        DateTime, nullable=True
    )
    status: Mapped[str] = mapped_column(String, default="loaned")
    return_condition: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    extension_note: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    keeper_note: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime.datetime] = mapped_column(
        DateTime, default=_utcnow
    )

    schedule_id: Mapped[Optional[int]] = mapped_column(
        ForeignKey("schedules.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )

    __table_args__ = (
        Index("ix_fixture_loans_status", "status"),
        Index("ix_fixture_loans_due_date", "due_date"),
    )


# ---------- 排程治具關聯（中間表）----------
class ScheduleFixture(Base):
    __tablename__ = "schedule_fixtures"

    id: Mapped[int] = mapped_column(primary_key=True, index=True)
    schedule_id: Mapped[int] = mapped_column(
        ForeignKey("schedules.id", ondelete="CASCADE"),
        index=True,
    )
    fixture_id: Mapped[int] = mapped_column(
        ForeignKey("fixtures.id", ondelete="RESTRICT"),
        index=True,
    )
    quantity: Mapped[int] = mapped_column(Integer, default=1)
    created_at: Mapped[datetime.datetime] = mapped_column(
        DateTime, default=_utcnow
    )


# ---------- 採購紀錄 ----------
class PurchaseOrder(Base):
    __tablename__ = "purchase_orders"

    id: Mapped[int] = mapped_column(primary_key=True, index=True)
    fixture_id: Mapped[int] = mapped_column(
        ForeignKey("fixtures.id", ondelete="RESTRICT"),
        index=True,
    )
    quantity: Mapped[int] = mapped_column(Integer)
    unit_price: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    total_price: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    vendor: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    status: Mapped[str] = mapped_column(String, default="pending")
    ordered_at: Mapped[Optional[datetime.datetime]] = mapped_column(
        DateTime, nullable=True
    )
    arrived_at: Mapped[Optional[datetime.datetime]] = mapped_column(
        DateTime, nullable=True
    )
    note: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime.datetime] = mapped_column(
        DateTime, default=_utcnow
    )


# ---------- 訪客 Token ----------
class DemoToken(Base):
    __tablename__ = "demo_tokens"

    id: Mapped[int] = mapped_column(primary_key=True, index=True)
    token: Mapped[str] = mapped_column(String, unique=True, index=True)
    label: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    created_by: Mapped[Optional[int]] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
    expires_at: Mapped[Optional[datetime.datetime]] = mapped_column(
        DateTime, nullable=True
    )
    max_uses: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    use_count: Mapped[int] = mapped_column(Integer, default=0)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime.datetime] = mapped_column(
        DateTime, default=_utcnow
    )


# ---------- SOP 模板 ----------
class SopTemplate(Base):
    __tablename__ = "sop_templates"

    id: Mapped[int] = mapped_column(primary_key=True, index=True)
    sop_id: Mapped[str] = mapped_column(String, unique=True, index=True)
    name: Mapped[str] = mapped_column(String)
    test_type: Mapped[str] = mapped_column(String)
    version: Mapped[str] = mapped_column(String)
    description: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    steps_json: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime.datetime] = mapped_column(
        DateTime, default=_utcnow
    )


# ---------- SOP 執行主表 ----------
class SopExecution(Base):
    __tablename__ = "sop_executions"

    id: Mapped[int] = mapped_column(primary_key=True, index=True)
    sop_id: Mapped[str] = mapped_column(String, index=True)
    device_id: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    operator: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    operator_user_id: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    # 報告要印的受測樣品／案號／客戶都在 Schedule 上，執行紀錄本身沒有這些欄位。
    # 可為空：真正的臨時測試沒有對應案件，報告會據此明講「無對應案件」。
    schedule_id: Mapped[Optional[int]] = mapped_column(
        ForeignKey("schedules.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    test_started_at: Mapped[Optional[datetime.datetime]] = mapped_column(
        DateTime, nullable=True
    )
    test_ended_at: Mapped[Optional[datetime.datetime]] = mapped_column(
        DateTime, nullable=True
    )
    photo_before_path: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    photo_after_path: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    created_at: Mapped[datetime.datetime] = mapped_column(
        DateTime, default=_utcnow
    )


# ---------- SOP 步驟記錄 ----------
class StepRecord(Base):
    __tablename__ = "step_records"

    id: Mapped[int] = mapped_column(primary_key=True, index=True)
    execution_id: Mapped[int] = mapped_column(
        ForeignKey("sop_executions.id", ondelete="CASCADE"),
        index=True,
    )
    step_id: Mapped[int] = mapped_column(Integer)
    completed: Mapped[bool] = mapped_column(Boolean, default=False)
    parameters: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    photos: Mapped[Optional[str]] = mapped_column(Text, nullable=True)


# ---------- 裝置數據記錄 ----------
class DeviceData(Base):
    __tablename__ = "device_data"

    id: Mapped[int] = mapped_column(primary_key=True, index=True)
    device_id: Mapped[str] = mapped_column(String, index=True)
    timestamp: Mapped[datetime.datetime] = mapped_column(
        DateTime, default=_utcnow
    )
    temperature: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    humidity: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    raw_data: Mapped[Optional[str]] = mapped_column(Text, nullable=True)

    __table_args__ = (
        Index("ix_device_data_device_timestamp", "device_id", "timestamp"),
    )


# ---------- 設備狀態持久化 ----------
class DeviceState(Base):
    __tablename__ = "device_states"

    # --- 設備核心狀態 ---
    device_id: Mapped[str] = mapped_column(String, primary_key=True)
    status: Mapped[str] = mapped_column(String, default="IDLE")
    temperature: Mapped[float] = mapped_column(Float, default=25.0)
    humidity: Mapped[float] = mapped_column(Float, default=55.0)
    updated_at: Mapped[datetime.datetime] = mapped_column(
        DateTime,
        default=_utcnow,
    )

    # --- SOP 執行狀態 ---
    running_sop_id: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    running_sop_name: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    standard_id: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    active_sop_json: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    # 已完成的步驟編號（JSON 陣列）；completed_steps 是它的個數，只由 device_state 一起寫入
    completed_step_ids: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    completed_steps: Mapped[int] = mapped_column(Integer, default=0)
    total_steps: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    started_at: Mapped[Optional[datetime.datetime]] = mapped_column(
        DateTime, nullable=True
    )
    operator: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    operator_user_id: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    # 手動模式（除錯用）：自動步驟也能用手勾，停止後不推播。只管這一次測試
    manual_mode: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())
    skip_push: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())

    # --- 執行紀錄 ID（重啟後才知道測試結束時要存哪一筆）---
    active_execution_id: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)

    # --- 模擬器狀態（物理模擬引擎專用，未來可獨立為 SimulatorState 表）---
    sim_phase: Mapped[Optional[str]] = mapped_column(String, nullable=True, default="idle")
    sim_cycle: Mapped[int] = mapped_column(Integer, default=0)
    dwell_half_fired: Mapped[bool] = mapped_column(Boolean, default=False)
    dwell_high_start: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime, nullable=True)
    dwell_low_start: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime, nullable=True)
    # 回常溫後的常溫穩定計時起點；重啟後接回剩餘穩定時間，不從頭再穩定 30 分鐘
    stab_start: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime, nullable=True)

    # --- 暫停時間累計（估算結束時間要把暫停扣回去，否則暫停後排程會撞在一起）---
    paused_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime, nullable=True)
    pause_accum_seconds: Mapped[float] = mapped_column(Float, default=0.0, server_default="0")


# ---------- 異常紀錄 ----------
class ErrorLog(Base):
    __tablename__ = "error_logs"

    id: Mapped[int] = mapped_column(primary_key=True, index=True)
    device_id: Mapped[str] = mapped_column(String, index=True)
    error_type: Mapped[str] = mapped_column(String)
    sop_id: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    sop_name: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    temperature: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    humidity: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    note: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    completed_steps: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    total_steps: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    created_at: Mapped[datetime.datetime] = mapped_column(
        DateTime, default=_utcnow
    )


class ScheduleStatus(StrEnum):
    PENDING = "待審核"
    CONFIRMED = "已確認"
    RUNNING = "進行中"
    DONE = "已完成"
    CANCELLED = "已取消"
    ERROR = "異常"  # 已確認排程缺設備/條件，無法啟動 → 停止重試，只能取消後重新申請


class ReturnCondition(StrEnum):
    NORMAL = "normal"
    DAMAGED = "damaged"
    LOST = "lost"


class CalibrationStatus(StrEnum):
    """設備校驗狀態。由最新一筆校驗的結果與到期日算出來，不存在 DB，值的權威是這一份。

    前端拿它翻成中文顯示（`client/src/utils/calibration.js`）。這裡多一個值、前端沒跟上
    的話，設備卡的徽章會整個消失、左欄摘要會把它算進「未校驗」，兩邊都不會報錯——
    `backend/tests/test_calibration_status_labels.py` 就是擋這個漏法的。
    """
    OK = "ok"
    DUE_SOON = "due_soon"
    OVERDUE = "overdue"
    FAILED = "failed"
    UNKNOWN = "unknown"


class MaintenanceType(StrEnum):
    """設備維護的類型。

    欄位在 DB 是純字串，值的權威是這一份。以前沒有這份清單，前端各自維護一張中文
    對照表，種子資料寫了一個表上沒有的 `routine`，畫面就直接漏出英文代碼給使用者看。
    """
    PREVENTIVE = "preventive"
    CORRECTIVE = "corrective"
    INSPECTION = "inspection"


# ---------- 排程申請單 ----------
class Schedule(Base):
    __tablename__ = "schedules"

    id: Mapped[int] = mapped_column(primary_key=True, index=True)
    project_number: Mapped[str] = mapped_column(String)
    sample_name: Mapped[str] = mapped_column(String)
    applicant_name: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    applicant_user_id: Mapped[Optional[int]] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
    device_id: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    standard: Mapped[str] = mapped_column(String)  # e.g. "IEC 60068"
    conditions: Mapped[str] = mapped_column(Text)  # JSON list of sop_id strings
    start_time: Mapped[Optional[datetime.datetime]] = mapped_column(
        DateTime, nullable=True
    )
    end_time: Mapped[Optional[datetime.datetime]] = mapped_column(
        DateTime, nullable=True
    )
    # 可用的值見 ScheduleStatus
    status: Mapped[str] = mapped_column(String, default=ScheduleStatus.PENDING)
    current_condition_index: Mapped[int] = mapped_column(Integer, default=0)
    note: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    rejection_note: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    created_by: Mapped[Optional[int]] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
    confirmed_by: Mapped[Optional[int]] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
    created_at: Mapped[datetime.datetime] = mapped_column(
        DateTime, default=_utcnow
    )
    updated_at: Mapped[datetime.datetime] = mapped_column(
        DateTime,
        default=_utcnow,
        onupdate=_utcnow,
    )

    __table_args__ = (
        Index("ix_schedules_status", "status"),
        Index("ix_schedules_device_id", "device_id"),
    )


# ---------- 設備不可用時段 ----------
class DeviceBlockedPeriod(Base):
    __tablename__ = "device_blocked_periods"

    id: Mapped[int] = mapped_column(primary_key=True, index=True)
    device_id: Mapped[str] = mapped_column(String, index=True)
    start_time: Mapped[datetime.datetime] = mapped_column(DateTime)
    end_time: Mapped[datetime.datetime] = mapped_column(DateTime)
    reason: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    created_by: Mapped[Optional[int]] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
    created_at: Mapped[datetime.datetime] = mapped_column(
        DateTime, default=_utcnow
    )


# ---------- 稽核日誌 ----------
class AuditLog(Base):
    __tablename__ = "audit_logs"

    id: Mapped[int] = mapped_column(primary_key=True, index=True)
    timestamp: Mapped[datetime.datetime] = mapped_column(DateTime, default=_utcnow)
    actor: Mapped[str] = mapped_column(String)
    role: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    action: Mapped[str] = mapped_column(String)
    entity_type: Mapped[str] = mapped_column(String)
    entity_id: Mapped[str] = mapped_column(String)
    detail: Mapped[Optional[str]] = mapped_column(Text, nullable=True)


# ---------- 設備校驗紀錄 ----------
class DeviceCalibration(Base):
    __tablename__ = "device_calibrations"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    device_id: Mapped[str] = mapped_column(String(20), nullable=False, index=True)
    calibration_date: Mapped[datetime.datetime] = mapped_column(DateTime, nullable=False)
    next_calibration_date: Mapped[datetime.datetime] = mapped_column(DateTime, nullable=False)
    interval_days: Mapped[int] = mapped_column(
        Integer,
        default=365,
        nullable=False,
    )
    result: Mapped[str] = mapped_column(String(10), nullable=False)
    notes: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    created_by: Mapped[str] = mapped_column(String(100), nullable=False)
    created_at: Mapped[Optional[datetime.datetime]] = mapped_column(
        DateTime, default=_utcnow
    )


# ---------- 設備維護紀錄 ----------
class DeviceMaintenance(Base):
    __tablename__ = "device_maintenances"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    device_id: Mapped[str] = mapped_column(String(20), nullable=False, index=True)
    maintenance_date: Mapped[datetime.datetime] = mapped_column(DateTime, nullable=False)
    maintenance_type: Mapped[str] = mapped_column(String(50), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False)
    performed_by: Mapped[str] = mapped_column(String(100), nullable=False)
    next_maintenance_date: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[Optional[datetime.datetime]] = mapped_column(
        DateTime, default=_utcnow
    )


# ---------- 資料庫初始化 ----------
def ensure_admin_user():
    """Ensure the admin user exists and has the password from ADMIN_PASSWORD env var.

    - If the admin user already exists: update their password and set is_active=True.
    - If the admin user does not exist: create them with role='admin'.
    Does nothing when ADMIN_PASSWORD is not set.
    """
    import os
    import bcrypt as _bcrypt

    admin_password = os.getenv("ADMIN_PASSWORD", "")
    if not admin_password:
        return

    hashed = _bcrypt.hashpw(admin_password.encode(), _bcrypt.gensalt()).decode()

    with SessionLocal() as db:
        user = db.query(User).filter(User.username == "admin").first()
        if user:
            user.hashed_password = hashed
            user.is_active = True
            db.commit()
            logger.info("Admin 帳號密碼已更新")
        else:
            db.add(
                User(
                    username="admin",
                    display_name="Admin",
                    hashed_password=hashed,
                    role="admin",
                    is_active=True,
                )
            )
            db.commit()
            logger.info("Admin 帳號建立完成")


def init_db():
    """建立缺少的資料表並確保 admin 帳號存在。

    只負責「全新的資料庫」。既有資料庫要補欄位一律跑 `alembic upgrade head`——
    create_all 不會替既有資料表加欄，這裡也刻意不自己補，避免同一份 schema
    出現兩個權威、各自漏欄還互相以為對方有蓋到。
    """
    Base.metadata.create_all(bind=engine)
    ensure_admin_user()
