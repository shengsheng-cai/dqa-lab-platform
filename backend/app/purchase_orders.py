from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel
from typing import Optional
from .models import SessionLocal, PurchaseOrder, Fixture
from .auth import require_admin, current_user
from .utils import _now_utc_naive
from .audit_log import log_audit
from .fixture_lifecycle import adjust_fixture_quantity, assert_fixture_not_deleted

router = APIRouter(prefix="/api/purchase-orders", tags=["purchase-orders"])

PURCHASE_PENDING = "pending"
PURCHASE_ARRIVED = "arrived"
PURCHASE_CANCELLED = "cancelled"
PURCHASE_STATUSES = (PURCHASE_PENDING, PURCHASE_ARRIVED, PURCHASE_CANCELLED)
# 到貨與取消都保留為結案紀錄；只有 pending 可刪除或轉入終態。
PURCHASE_TERMINAL_STATUSES = (PURCHASE_ARRIVED, PURCHASE_CANCELLED)


class PurchaseOrderOut(BaseModel):
    id: int
    fixture_id: int
    fixture_label: str
    quantity: int
    unit_price: Optional[float] = None
    total_price: Optional[float] = None
    vendor: Optional[str] = None
    status: str
    ordered_at: Optional[str] = None
    arrived_at: Optional[str] = None
    note: Optional[str] = None
    created_at: str


def _fmt_dt(dt) -> Optional[str]:
    if dt is None:
        return None
    return dt.strftime("%Y-%m-%d %H:%M:%S")


def _order_to_dict(o: PurchaseOrder, fixtures: dict) -> dict:
    fixture = fixtures.get(o.fixture_id)
    fixture_label = (
        f"{fixture.interface_type} / {fixture.form_factor}" if fixture else f"ID:{o.fixture_id}"
    )
    return {
        "id": o.id,
        "fixture_id": o.fixture_id,
        "fixture_label": fixture_label,
        "quantity": o.quantity,
        "unit_price": o.unit_price,
        "total_price": o.total_price,
        "vendor": o.vendor,
        "status": o.status,
        "ordered_at": _fmt_dt(o.ordered_at),
        "arrived_at": _fmt_dt(o.arrived_at),
        "note": o.note,
        "created_at": _fmt_dt(o.created_at),
    }


@router.get("/", response_model=list[PurchaseOrderOut])
def list_purchase_orders(status: Optional[str] = None):
    """列出採購清單，可用 ?status=pending/arrived/cancelled 篩選"""
    with SessionLocal() as db:
        q = db.query(PurchaseOrder)
        if status:
            q = q.filter(PurchaseOrder.status == status)
        orders = q.order_by(PurchaseOrder.created_at.desc()).all()
        fixture_ids = {o.fixture_id for o in orders}
        fixtures = {f.id: f for f in db.query(Fixture).filter(Fixture.id.in_(fixture_ids)).all()}
        return [_order_to_dict(o, fixtures) for o in orders]


class PurchaseOrderCreate(BaseModel):
    fixture_id: int
    quantity: int
    vendor: Optional[str] = None
    unit_price: Optional[float] = None
    note: Optional[str] = None


@router.post("/", response_model=PurchaseOrderOut)
def create_purchase_order(body: PurchaseOrderCreate, request: Request, _: None = Depends(require_admin)):
    """新增採購單（admin only）"""

    if body.quantity <= 0:
        raise HTTPException(status_code=400, detail="數量必須大於 0")

    u = current_user(request)
    with SessionLocal() as db:
        fixture = db.query(Fixture).filter(Fixture.id == body.fixture_id).first()
        if not fixture:
            raise HTTPException(status_code=404, detail="治具不存在")
        assert_fixture_not_deleted(fixture)

        total_price = (
            round(body.unit_price * body.quantity, 2)
            if body.unit_price is not None
            else None
        )
        order = PurchaseOrder(
            fixture_id=body.fixture_id,
            quantity=body.quantity,
            vendor=body.vendor,
            unit_price=body.unit_price,
            total_price=total_price,
            note=body.note,
            status=PURCHASE_PENDING,
        )
        db.add(order)
        db.flush()
        log_audit(db, str(u.user_id or "unknown"), u.role, "CREATE", "purchase_order", order.id,
                  f"新增採購單（治具 #{body.fixture_id} × {body.quantity}）")
        db.commit()
        db.refresh(order)
        return _order_to_dict(order, {fixture.id: fixture})


class PurchaseOrderUpdate(BaseModel):
    status: Optional[str] = None        # pending / arrived / cancelled
    vendor: Optional[str] = None
    unit_price: Optional[float] = None
    note: Optional[str] = None
    arrived_quantity: Optional[int] = None  # 到貨時填寫，自動累加至治具庫存


@router.patch("/{order_id}", response_model=PurchaseOrderOut)
def update_purchase_order(order_id: int, body: PurchaseOrderUpdate, request: Request, _: None = Depends(require_admin)):
    """更新採購單；status=arrived 時自動將 arrived_quantity 加入治具庫存（admin only）"""

    u = current_user(request)
    with SessionLocal() as db:
        order = db.query(PurchaseOrder).filter(PurchaseOrder.id == order_id).first()
        if not order:
            raise HTTPException(status_code=404, detail="採購單不存在")
        if body.status is not None and body.status not in PURCHASE_STATUSES:
            raise HTTPException(status_code=400, detail="無效的採購單狀態")
        if (
            order.status in PURCHASE_TERMINAL_STATUSES
            and body.status is not None
            and body.status != order.status
        ):
            raise HTTPException(status_code=409, detail="已結案的採購單不可重新開啟")
        if body.arrived_quantity is not None and body.arrived_quantity <= 0:
            raise HTTPException(status_code=400, detail="到貨數量必須大於 0")

        if body.vendor is not None:
            order.vendor = body.vendor
        if body.unit_price is not None:
            order.unit_price = body.unit_price
            order.total_price = round(body.unit_price * order.quantity, 2)
        if body.note is not None:
            order.note = body.note

        audit_detail = f"更新採購單 #{order_id}"
        if body.status == PURCHASE_ARRIVED and order.status != PURCHASE_ARRIVED:
            fixture = (
                db.query(Fixture)
                .filter(Fixture.id == order.fixture_id, Fixture.is_active)
                .first()
            )
            # 刪治具時已經會擋，但以前刪掉的治具可能還留著採購單
            if not fixture:
                raise HTTPException(
                    status_code=409,
                    detail="治具已刪除，無法到貨入庫，請刪除這張採購單",
                )
            order.status = PURCHASE_ARRIVED
            order.arrived_at = _now_utc_naive()
            # 累加庫存
            arrived_qty = (
                body.arrived_quantity if body.arrived_quantity is not None
                else order.quantity
            )
            adjust_fixture_quantity(fixture, arrived_qty)
            fixture.shortage = max(0, (fixture.shortage or 0) - arrived_qty)
            audit_detail = f"採購單 #{order_id} 到貨（+{arrived_qty} 入庫，治具 #{order.fixture_id}）"
        elif body.status in (PURCHASE_PENDING, PURCHASE_CANCELLED):
            order.status = body.status
            audit_detail = f"採購單 #{order_id} → {body.status}"

        log_audit(db, str(u.user_id or "unknown"), u.role, "UPDATE", "purchase_order", order_id,
                  audit_detail)
        db.commit()
        db.refresh(order)
        fixture = db.query(Fixture).filter(Fixture.id == order.fixture_id).first()
        return _order_to_dict(order, {order.fixture_id: fixture})


@router.delete("/{order_id}")
def delete_purchase_order(order_id: int, request: Request, _: None = Depends(require_admin)):
    """刪除採購單（admin only，僅限 pending 狀態）"""

    u = current_user(request)
    with SessionLocal() as db:
        order = db.query(PurchaseOrder).filter(PurchaseOrder.id == order_id).first()
        if not order:
            raise HTTPException(status_code=404, detail="採購單不存在")
        if order.status != PURCHASE_PENDING:
            raise HTTPException(status_code=400, detail="只有待採購的採購單可以刪除")
        db.delete(order)
        log_audit(db, str(u.user_id or "unknown"), u.role, "DELETE", "purchase_order", order_id,
                  f"刪除採購單 #{order_id}")
        db.commit()
        return {"status": "deleted"}
