"""
設備校驗 & 維護排程 API
"""
import datetime
from typing import Optional, List
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict
from sqlalchemy import func
from .models import (
    SessionLocal, DeviceCalibration, DeviceMaintenance, MaintenanceType, CalibrationStatus,
)
from .auth import require_admin, current_user
from .utils import _now_utc_naive, _to_naive_utc
from .constants import DEVICE_IDS
from .audit_log import log_audit

router = APIRouter(tags=["maintenance"])


# ── Pydantic Schemas ─────────────────────────────────────────────────────────



class CalibrationCreate(BaseModel):
    calibration_date: datetime.datetime
    next_calibration_date: datetime.datetime
    interval_days: int = 365
    result: str
    notes: Optional[str] = None
    created_by: str


class CalibrationUpdate(BaseModel):
    calibration_date: Optional[datetime.datetime] = None
    next_calibration_date: Optional[datetime.datetime] = None
    interval_days: Optional[int] = None
    result: Optional[str] = None
    notes: Optional[str] = None
    created_by: Optional[str] = None


class CalibrationOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    device_id: str
    calibration_date: datetime.datetime
    next_calibration_date: datetime.datetime
    interval_days: int
    result: str
    notes: Optional[str]
    created_by: str
    created_at: Optional[datetime.datetime]


class MaintenanceCreate(BaseModel):
    maintenance_date: datetime.datetime
    maintenance_type: MaintenanceType
    description: str
    performed_by: str
    next_maintenance_date: Optional[datetime.datetime] = None


class MaintenanceUpdate(BaseModel):
    maintenance_date: Optional[datetime.datetime] = None
    maintenance_type: Optional[MaintenanceType] = None
    description: Optional[str] = None
    performed_by: Optional[str] = None
    next_maintenance_date: Optional[datetime.datetime] = None


class MaintenanceOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    device_id: str
    maintenance_date: datetime.datetime
    maintenance_type: str
    description: str
    performed_by: str
    next_maintenance_date: Optional[datetime.datetime]
    created_at: Optional[datetime.datetime]


# ── 輸入檢查 ─────────────────────────────────────────────────────────────────


def _require_device(device_id: str) -> None:
    """只有清單裡的設備能新增紀錄。編輯與刪除本來就要先找到那筆紀錄，不用另外擋。"""
    if device_id not in DEVICE_IDS:
        raise HTTPException(status_code=404, detail=f"設備 {device_id} 不存在")


def _require_text(value: Optional[str], label: str) -> None:
    """必填文字空白或只有空格就擋下。None 代表更新時沒有要改這一欄，不在這裡管。"""
    if value is not None and not value.strip():
        raise HTTPException(status_code=400, detail=f"{label} 為必填")


def _require_interval(days: Optional[int]) -> None:
    """間隔要大於 0。None 代表更新時沒有要改這一欄。文字與小數由欄位型別先擋（422）。"""
    if days is not None and days <= 0:
        raise HTTPException(status_code=400, detail="間隔(天)必須是大於 0 的整數")


def _require_date_order(this_date: datetime.datetime, next_date: Optional[datetime.datetime], label: str) -> None:
    """下次日期不能早於這次日期，同一天可以。

    兩個都是換算成 UTC 之後的時間，只比日期：下次日期一律是午夜，維護日期卻帶時分，
    直接比的話同一天會被當成早於。台北早上 8 點前的維護換成 UTC 是前一天，所以下次日期
    只早一天時這裡看不出來，由畫面照本地日期擋。反過來，比 UTC 慢的時區（如美洲）晚上做的
    維護換成 UTC 是隔天，下次日期選同一天會被誤擋；使用者都在台灣，不處理。
    """
    if next_date is not None and next_date.date() < this_date.date():
        raise HTTPException(status_code=400, detail=f"下次{label}不能早於{label}")


# ── Calibration Endpoints ────────────────────────────────────────────────────


@router.get("/api/devices/{device_id}/calibrations", response_model=List[CalibrationOut])
def list_calibrations(device_id: str):
    with SessionLocal() as db:
        return (
            db.query(DeviceCalibration)
            .filter(DeviceCalibration.device_id == device_id)
            .order_by(DeviceCalibration.id.desc())
            .all()
        )


@router.post("/api/devices/{device_id}/calibrations", response_model=CalibrationOut, status_code=201)
def create_calibration(device_id: str, body: CalibrationCreate, request: Request, _: None = Depends(require_admin)):
    u = current_user(request)
    _require_device(device_id)
    _require_text(body.created_by, "建立人")
    _require_interval(body.interval_days)
    with SessionLocal() as db:
        cal = DeviceCalibration(
            device_id=device_id,
            calibration_date=_to_naive_utc(body.calibration_date),
            next_calibration_date=_to_naive_utc(body.next_calibration_date),
            interval_days=body.interval_days,
            result=body.result,
            notes=body.notes,
            created_by=body.created_by,
        )
        _require_date_order(cal.calibration_date, cal.next_calibration_date, "校驗日期")
        db.add(cal)
        log_audit(db, str(u.user_id or "unknown"), u.role, "CALIBRATION_CREATE", "device", device_id,
                  f"新增校驗（{body.result}）")
        db.commit()
        db.refresh(cal)
        return cal


@router.put("/api/devices/{device_id}/calibrations/{cal_id}", response_model=CalibrationOut)
def update_calibration(
    device_id: str,
    cal_id: int,
    body: CalibrationUpdate,
    request: Request,
    _: None = Depends(require_admin),
):
    u = current_user(request)
    _require_text(body.created_by, "建立人")
    _require_interval(body.interval_days)
    with SessionLocal() as db:
        cal = (
            db.query(DeviceCalibration)
            .filter(DeviceCalibration.id == cal_id, DeviceCalibration.device_id == device_id)
            .first()
        )
        if not cal:
            raise HTTPException(status_code=404, detail="校驗紀錄不存在")
        for field, value in body.model_dump(exclude_none=True).items():
            if field in ("calibration_date", "next_calibration_date"):
                value = _to_naive_utc(value)
            setattr(cal, field, value)
        # 只送部分欄位、沒有改日期時不檢查，不讓以前存進去的顛倒日期擋住別的欄位。
        # 畫面每次都送整份，所以從畫面編輯那種紀錄要先把日期改對
        if body.calibration_date or body.next_calibration_date:
            _require_date_order(cal.calibration_date, cal.next_calibration_date, "校驗日期")
        log_audit(db, str(u.user_id or "unknown"), u.role, "CALIBRATION_UPDATE", "device", device_id,
                  f"更新校驗 #{cal_id}")
        db.commit()
        db.refresh(cal)
        return cal


@router.delete("/api/devices/{device_id}/calibrations/{cal_id}")
def delete_calibration(
    device_id: str,
    cal_id: int,
    request: Request,
    _: None = Depends(require_admin),
):
    u = current_user(request)
    with SessionLocal() as db:
        cal = (
            db.query(DeviceCalibration)
            .filter(DeviceCalibration.id == cal_id, DeviceCalibration.device_id == device_id)
            .first()
        )
        if not cal:
            raise HTTPException(status_code=404, detail="校驗紀錄不存在")
        db.delete(cal)
        log_audit(db, str(u.user_id or "unknown"), u.role, "CALIBRATION_DELETE", "device", device_id,
                  f"刪除校驗 #{cal_id}")
        db.commit()
        return {"ok": True}


# ── Maintenance Endpoints ────────────────────────────────────────────────────


@router.get("/api/devices/{device_id}/maintenances", response_model=List[MaintenanceOut])
def list_maintenances(device_id: str):
    with SessionLocal() as db:
        return (
            db.query(DeviceMaintenance)
            .filter(DeviceMaintenance.device_id == device_id)
            .order_by(DeviceMaintenance.id.desc())
            .all()
        )


@router.post("/api/devices/{device_id}/maintenances", response_model=MaintenanceOut, status_code=201)
def create_maintenance(device_id: str, body: MaintenanceCreate, request: Request, _: None = Depends(require_admin)):
    u = current_user(request)
    _require_device(device_id)
    _require_text(body.description, "說明")
    _require_text(body.performed_by, "執行人員")
    with SessionLocal() as db:
        maint = DeviceMaintenance(
            device_id=device_id,
            maintenance_date=_to_naive_utc(body.maintenance_date),
            maintenance_type=body.maintenance_type,
            description=body.description,
            performed_by=body.performed_by,
            next_maintenance_date=_to_naive_utc(body.next_maintenance_date),
        )
        _require_date_order(maint.maintenance_date, maint.next_maintenance_date, "維護日期")
        db.add(maint)
        log_audit(db, str(u.user_id or "unknown"), u.role, "MAINTENANCE_CREATE", "device", device_id,
                  f"新增維護（{body.maintenance_type}）")
        db.commit()
        db.refresh(maint)
        return maint


@router.put("/api/devices/{device_id}/maintenances/{maint_id}", response_model=MaintenanceOut)
def update_maintenance(
    device_id: str,
    maint_id: int,
    body: MaintenanceUpdate,
    request: Request,
    _: None = Depends(require_admin),
):
    u = current_user(request)
    _require_text(body.description, "說明")
    _require_text(body.performed_by, "執行人員")
    with SessionLocal() as db:
        maint = (
            db.query(DeviceMaintenance)
            .filter(DeviceMaintenance.id == maint_id, DeviceMaintenance.device_id == device_id)
            .first()
        )
        if not maint:
            raise HTTPException(status_code=404, detail="維護紀錄不存在")
        for field, value in body.model_dump(exclude_unset=True).items():
            if value is None and field != "next_maintenance_date":
                continue
            if value is not None and field in ("maintenance_date", "next_maintenance_date"):
                value = _to_naive_utc(value)
            setattr(maint, field, value)
        if body.maintenance_date or body.next_maintenance_date:
            _require_date_order(maint.maintenance_date, maint.next_maintenance_date, "維護日期")
        log_audit(db, str(u.user_id or "unknown"), u.role, "MAINTENANCE_UPDATE", "device", device_id,
                  f"更新維護 #{maint_id}")
        db.commit()
        db.refresh(maint)
        return maint


@router.delete("/api/devices/{device_id}/maintenances/{maint_id}")
def delete_maintenance(
    device_id: str,
    maint_id: int,
    request: Request,
    _: None = Depends(require_admin),
):
    u = current_user(request)
    with SessionLocal() as db:
        maint = (
            db.query(DeviceMaintenance)
            .filter(DeviceMaintenance.id == maint_id, DeviceMaintenance.device_id == device_id)
            .first()
        )
        if not maint:
            raise HTTPException(status_code=404, detail="維護紀錄不存在")
        db.delete(maint)
        log_audit(db, str(u.user_id or "unknown"), u.role, "MAINTENANCE_DELETE", "device", device_id,
                  f"刪除維護 #{maint_id}")
        db.commit()
        return {"ok": True}


# ── Calibration Status Summary ───────────────────────────────────────────────


@router.get("/api/maintenance/calibration-status")
def calibration_status():
    """回傳所有設備的校驗狀態摘要。

    每台只看校驗日期最新的那筆，同一天有好幾筆就看最後建立的。不能挑下次到期日最晚的：
    今天校驗不通過，會被以前那筆到期日更晚的「通過」蓋掉。
    """
    today = _now_utc_naive()
    with SessionLocal() as db:
        # 由舊到新排好，同一台後面的蓋掉前面的，留下來的就是最新那筆。
        # 只比日期不比時分：校驗以天為單位，直接打 API 可能會帶時分。
        rows = (
            db.query(DeviceCalibration)
            .order_by(func.date(DeviceCalibration.calibration_date), DeviceCalibration.id)
            .all()
        )
        latest_map = {r.device_id: r for r in rows}

    result = {}
    for device_id in DEVICE_IDS:
        latest = latest_map.get(device_id)
        if not latest:
            result[device_id] = {
                "status": CalibrationStatus.UNKNOWN,
                "next_calibration_date": None,
                "days_remaining": None,
            }
            continue
        days_remaining = (latest.next_calibration_date - today).days
        # 不通過就是不通過，跟到期日無關。結果欄位沒有限制可填的值，"pass" 以外一律算
        # 不通過，跟維護頁那張表的判斷一致。
        if latest.result != "pass":
            status = CalibrationStatus.FAILED
        elif days_remaining < 0:
            status = CalibrationStatus.OVERDUE
        elif days_remaining <= 30:
            status = CalibrationStatus.DUE_SOON
        else:
            status = CalibrationStatus.OK
        result[device_id] = {
            "status": status,
            "next_calibration_date": latest.next_calibration_date.isoformat(),
            "days_remaining": days_remaining,
        }
    return result
