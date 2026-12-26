"""
T-15: fixtures API 補充測試
- delete_fixture：有 reserved/loaned 借用、待到貨的採購單、或待審核的排程要用時不可刪除
- update_inventory：負數盤點擋下、歸零合法；有借出或預約在外時不收盤點
- 更正舊盤點：只補差額，盤點之後的到貨、遺失、重新盤點都不會被蓋掉
- 整批盤點：全部存或全部不存，失敗時說出是哪一種治具
- 改數字或刪除盤點紀錄：一定要填原因，事後查得到改了什麼、刪了什麼
- 已刪除的治具：不能再盤、不能更正舊盤點，但舊盤點紀錄仍刪得掉
- create_loan：借用人指到不存在的帳號要被擋
- 保管人只能從 PATCH /{id}/keeper 設定，編輯治具碰不到它
"""
import datetime

import pytest

from app.fixture_lifecycle import adjust_fixture_quantity
from app.fixtures import router as fixtures_router
from app.models import (
    AuditLog, Fixture, FixtureInventoryLog, FixtureInventoryLogEdit, FixtureLoan, PurchaseOrder,
    Schedule, ScheduleFixture, ScheduleStatus, User,
)
from app.utils import _now_utc_naive


@pytest.fixture()
def admin_client(api_client):
    import app.fixtures as fixtures_module
    with api_client(fixtures_module, fixtures_router) as (client, Session):
        yield client, Session


def _seed_fixture_with_loan(Session, loan_status: str) -> int:
    with Session() as db:
        fixture = Fixture(
            interface_type="USB",
            form_factor="Desktop",
            total_quantity=5,
            shortage=0,
            is_active=True,
        )
        db.add(fixture)
        db.flush()
        db.add(
            FixtureLoan(
                fixture_id=fixture.id,
                borrower_name="測試人員",
                quantity=1,
                status=loan_status,
                loan_date=datetime.datetime.now(),
            )
        )
        db.commit()
        return fixture.id


def _seed_loan_due_at(Session, fixture_id: int, due: datetime.datetime, borrower: str) -> None:
    with Session() as db:
        db.add(FixtureLoan(
            fixture_id=fixture_id,
            borrower_name=borrower,
            quantity=1,
            status="loaned",
            loan_date=datetime.datetime.now(),
            due_date=due,
        ))
        db.commit()


def test_summary_due_today_uses_caller_day_window(admin_client):
    """「今日到期」要照呼叫端給的日界算，不是照 UTC 當天。

    後端存 naive UTC、也不知道使用者在哪個時區。台北凌晨 0–8 點時 UTC 還是前一天，
    用 UTC 日界會把昨天到期的算成今天的。
    """
    client, Session = admin_client
    fixture_id = _seed_fixture_with_loan(Session, "reserved")

    # 刻意用一個不是「今天」的日期：台北 2026-01-15 整天 = UTC 1/14 16:00 起算 24 小時。
    # 這樣後端若忽略參數、改用 UTC 當日，這條就會抓到 0 筆而失敗。
    day_start = datetime.datetime(2026, 1, 14, 16, 0, 0)
    day_end = datetime.datetime(2026, 1, 15, 15, 59, 59, 999000)
    _seed_loan_due_at(Session, fixture_id, datetime.datetime(2026, 1, 15, 15, 0, 0), "台北 1/15 到期")
    _seed_loan_due_at(Session, fixture_id, datetime.datetime(2026, 1, 14, 15, 0, 0), "台北 1/14 到期")

    resp = client.get("/api/fixtures/summary", params={
        "due_from": day_start.isoformat() + "Z",
        "due_to": day_end.isoformat() + "Z",
    })

    assert resp.status_code == 200
    assert resp.json()["due_today"] == 1, "本地日界內只有一筆到期，前一天那筆不該被算進來"


def test_summary_without_window_falls_back_to_utc_day(admin_client):
    """沒帶日界時退回 UTC 當日，舊呼叫端不會壞掉。"""
    client, Session = admin_client
    fixture_id = _seed_fixture_with_loan(Session, "reserved")
    _seed_loan_due_at(Session, fixture_id, _now_utc_naive(), "UTC 今天到期")

    resp = client.get("/api/fixtures/summary")

    assert resp.status_code == 200
    assert resp.json()["due_today"] == 1


def test_delete_fixture_blocks_reserved_loan(admin_client):
    client, Session = admin_client
    fixture_id = _seed_fixture_with_loan(Session, "reserved")

    resp = client.delete(f"/api/fixtures/{fixture_id}")

    assert resp.status_code == 400
    assert "借出/預約未結束" in resp.json()["detail"]


def _seed_purchase_orders(Session, fixture_id: int, *statuses: str) -> None:
    with Session() as db:
        db.add_all(PurchaseOrder(fixture_id=fixture_id, quantity=3, status=s) for s in statuses)
        db.commit()


def test_delete_fixture_blocks_pending_purchase_orders(admin_client):
    """還有採購單待到貨時不能刪治具，並說出還有幾筆；已到貨的不算。"""
    client, Session = admin_client
    fixture_id = _seed_plain_fixture(Session)
    _seed_purchase_orders(Session, fixture_id, "pending", "pending", "arrived")

    resp = client.delete(f"/api/fixtures/{fixture_id}")

    assert resp.status_code == 400
    assert "還有 2 筆待到貨" in resp.json()["detail"]
    with Session() as db:
        assert db.get(Fixture, fixture_id).is_active


def test_delete_fixture_ignores_closed_and_other_fixtures_orders(admin_client):
    """已到貨、已取消的採購單，以及別種治具的待到貨，都不該擋住刪除。"""
    client, Session = admin_client
    fixture_id = _seed_plain_fixture(Session)
    other_id = _seed_plain_fixture(Session)
    _seed_purchase_orders(Session, fixture_id, "arrived", "cancelled")
    _seed_purchase_orders(Session, other_id, "pending")

    resp = client.delete(f"/api/fixtures/{fixture_id}")

    assert resp.status_code == 200
    with Session() as db:
        assert not db.get(Fixture, fixture_id).is_active


def _seed_schedule_using(Session, fixture_id: int, status: ScheduleStatus, rows: int = 1) -> None:
    with Session() as db:
        schedule = Schedule(
            project_number="P-1", sample_name="s", standard="IEC 60068",
            conditions='["iec60068_ab_-40_16h"]', status=status,
        )
        db.add(schedule)
        db.flush()
        db.add_all(
            ScheduleFixture(schedule_id=schedule.id, fixture_id=fixture_id, quantity=1)
            for _ in range(rows)
        )
        db.commit()


def test_delete_fixture_blocks_pending_schedules(admin_client):
    """待審核的排程還沒預約治具，借出紀錄查不到它，要另外擋；同一筆排程列兩次只算一筆。"""
    client, Session = admin_client
    fixture_id = _seed_plain_fixture(Session)
    _seed_schedule_using(Session, fixture_id, ScheduleStatus.PENDING, rows=2)
    _seed_schedule_using(Session, fixture_id, ScheduleStatus.PENDING)
    _seed_schedule_using(Session, fixture_id, ScheduleStatus.CANCELLED)

    resp = client.delete(f"/api/fixtures/{fixture_id}")

    assert resp.status_code == 400
    assert "還有 2 筆待審核的排程要用" in resp.json()["detail"]
    with Session() as db:
        assert db.get(Fixture, fixture_id).is_active


def test_delete_fixture_ignores_ended_and_other_fixtures_schedules(admin_client):
    """已取消、已完成、異常的排程不會再用到治具；別種治具的待審核排程也不該擋住刪除。"""
    client, Session = admin_client
    fixture_id = _seed_plain_fixture(Session)
    other_id = _seed_plain_fixture(Session)
    for status in (ScheduleStatus.CANCELLED, ScheduleStatus.DONE, ScheduleStatus.ERROR):
        _seed_schedule_using(Session, fixture_id, status)
    _seed_schedule_using(Session, other_id, ScheduleStatus.PENDING)

    resp = client.delete(f"/api/fixtures/{fixture_id}")

    assert resp.status_code == 200, resp.text
    with Session() as db:
        assert not db.get(Fixture, fixture_id).is_active


def test_create_loan_rejects_unknown_borrower(admin_client):
    """借用人指到不存在的帳號時回 404，不要讓外鍵把它變成 500。"""
    client, Session = admin_client
    fixture_id = _seed_fixture_with_loan(Session, "returned")

    resp = client.post("/api/fixtures/loans", json={
        "fixture_id": fixture_id,
        "borrower_name": "查無此人",
        "borrower_user_id": 999,
        "quantity": 1,
    })

    assert resp.status_code == 404
    assert resp.json()["detail"] == "使用者不存在"


def _extend(client, loan_id: int):
    return client.post(
        f"/api/fixtures/loans/{loan_id}/extend",
        json={"new_due_date": "2030-01-01T00:00:00Z", "reason": "還要用"},
    )


def _only_loan(Session) -> tuple[int, datetime.datetime | None, str | None]:
    with Session() as db:
        loan = db.query(FixtureLoan).one()
        return loan.id, loan.due_date, loan.extension_note


@pytest.mark.parametrize("status, label", [
    ("returned", "已歸還"), ("damaged", "損壞"), ("lost", "遺失"),
])
def test_ended_loan_cannot_be_extended(admin_client, status, label):
    """已經結束的借用沒有期限可延，要說出它是怎麼結束的。"""
    client, Session = admin_client
    _seed_fixture_with_loan(Session, status)
    before = _only_loan(Session)

    resp = _extend(client, before[0])

    assert resp.status_code == 400, resp.text
    assert label in resp.json()["detail"]
    assert _only_loan(Session) == before


@pytest.mark.parametrize("status", ["loaned", "reserved"])
def test_open_loan_can_still_be_extended(admin_client, status):
    client, Session = admin_client
    _seed_fixture_with_loan(Session, status)

    assert _extend(client, _only_loan(Session)[0]).status_code == 200
    assert _only_loan(Session)[1] == datetime.datetime(2030, 1, 1)


def _seed_plain_fixture(Session, total_quantity: int = 5) -> int:
    with Session() as db:
        fixture = Fixture(
            interface_type="USB",
            form_factor="Desktop",
            total_quantity=total_quantity,
            shortage=0,
            is_active=True,
        )
        db.add(fixture)
        db.commit()
        return fixture.id


def test_inventory_rejects_negative(admin_client):
    """盤點負數 → 400，庫存不變（負庫存會讓可借量計算連鎖出錯）"""
    client, Session = admin_client
    fixture_id = _seed_plain_fixture(Session, total_quantity=5)

    resp = client.post(f"/api/fixtures/{fixture_id}/inventory?actual_quantity=-1")

    assert resp.status_code == 400
    assert "不可為負數" in resp.json()["detail"]
    with Session() as db:
        f = db.query(Fixture).filter(Fixture.id == fixture_id).first()
        assert f.total_quantity == 5  # 未被改動


def test_inventory_allows_zero(admin_client):
    """盤點歸零（0）合法 → 200，庫存變 0"""
    client, Session = admin_client
    fixture_id = _seed_plain_fixture(Session, total_quantity=5)

    resp = client.post(f"/api/fixtures/{fixture_id}/inventory?actual_quantity=0")

    assert resp.status_code == 200
    with Session() as db:
        f = db.query(Fixture).filter(Fixture.id == fixture_id).first()
        assert f.total_quantity == 0


@pytest.mark.parametrize("loan_status", ["loaned", "reserved"])
@pytest.mark.parametrize("url", [
    "/api/fixtures/{fixture_id}/inventory?actual_quantity=4",
    "/api/fixtures/inventory-logs?fixture_id={fixture_id}&actual_quantity=4",
])
def test_inventory_rejects_fixture_with_units_out(admin_client, loan_status, url):
    """盤點填的是現場數到的數量。有一件借出或預約在外時，架上只數得到 4，
    照 4 覆寫總數，那一件歸還後庫存也回不來，所以兩個盤點入口都要擋。"""
    client, Session = admin_client
    fixture_id = _seed_fixture_with_loan(Session, loan_status)

    resp = client.post(url.format(fixture_id=fixture_id))

    assert resp.status_code == 409, resp.text
    assert "在外" in resp.json()["detail"]
    with Session() as db:
        assert db.get(Fixture, fixture_id).total_quantity == 5
        assert db.query(FixtureInventoryLog).count() == 0


def test_inventory_allows_fixture_whose_loans_are_returned(admin_client):
    """借用紀錄都已歸還就沒有東西在外，照常可以盤。"""
    client, Session = admin_client
    fixture_id = _seed_fixture_with_loan(Session, "returned")

    resp = client.post(f"/api/fixtures/{fixture_id}/inventory?actual_quantity=4")

    assert resp.status_code == 200, resp.text
    with Session() as db:
        assert db.get(Fixture, fixture_id).total_quantity == 4


def test_inventory_log_rejects_negative(admin_client):
    """第二道門：POST /inventory-logs 也要經生命週期守衛 → 400，庫存不變。"""
    client, Session = admin_client
    fixture_id = _seed_plain_fixture(Session, total_quantity=5)

    resp = client.post(
        f"/api/fixtures/inventory-logs?fixture_id={fixture_id}&actual_quantity=-1"
    )

    assert resp.status_code == 400
    assert "不可為負數" in resp.json()["detail"]
    with Session() as db:
        f = db.query(Fixture).filter(Fixture.id == fixture_id).first()
        assert f.total_quantity == 5


def test_inventory_log_patch_rejects_negative(admin_client):
    """編輯既有盤點紀錄也必須走同一道守衛，不能把主檔寫成負庫存。"""
    client, Session = admin_client
    fixture_id = _seed_plain_fixture(Session, total_quantity=5)
    with Session() as db:
        log = FixtureInventoryLog(
            fixture_id=fixture_id,
            previous_quantity=5,
            counted_quantity=5,
            difference=0,
            counted_by="admin",
        )
        db.add(log)
        db.commit()
        log_id = log.id

    resp = client.patch(
        f"/api/fixtures/inventory-logs/{log_id}?actual_quantity=-1"
    )

    assert resp.status_code == 400
    assert "不可為負數" in resp.json()["detail"]
    with Session() as db:
        fixture = db.query(Fixture).filter(Fixture.id == fixture_id).first()
        log = db.query(FixtureInventoryLog).filter(
            FixtureInventoryLog.id == log_id
        ).first()
        assert fixture.total_quantity == 5
        assert log.counted_quantity == 5


# ---------- 更正舊盤點 ----------


def _count(client, fixture_id: int, quantity: int) -> int:
    resp = client.post(
        f"/api/fixtures/inventory-logs?fixture_id={fixture_id}&actual_quantity={quantity}"
    )
    assert resp.status_code == 200, resp.text
    return resp.json()["id"]


def _correct(client, log_id: int, quantity: int, reason: str = "數錯了"):
    return client.patch(
        f"/api/fixtures/inventory-logs/{log_id}",
        params={"actual_quantity": quantity, "reason": reason},
    )


def _delete_log(client, log_id: int, reason: str = "重複盤點"):
    return client.delete(f"/api/fixtures/inventory-logs/{log_id}", params={"reason": reason})


def _change_stock(Session, fixture_id: int, delta: int) -> None:
    """盤點之後庫存又變動，例如到貨入庫或遺失扣帳。"""
    with Session() as db:
        adjust_fixture_quantity(db.get(Fixture, fixture_id), delta)
        db.commit()


def _put_units_out(Session, fixture_id: int, loaned: int = 0, reserved: int = 0) -> None:
    with Session() as db:
        for status, quantity in (("loaned", loaned), ("reserved", reserved)):
            if quantity:
                db.add(FixtureLoan(
                    fixture_id=fixture_id, borrower_name="測試人員",
                    quantity=quantity, status=status,
                ))
        db.commit()


def _stock(Session, fixture_id: int) -> int:
    with Session() as db:
        return db.get(Fixture, fixture_id).total_quantity


def _counted(Session, log_id: int) -> tuple[int, int]:
    with Session() as db:
        log = db.get(FixtureInventoryLog, log_id)
        return log.counted_quantity, log.difference


@pytest.mark.parametrize("change, corrected, expected", [
    (4, 6, 10),   # 到貨 4 件後才發現少數了 1 件
    (4, 3, 7),    # 到貨 4 件後才發現多數了 2 件
    (-1, 6, 5),   # 遺失 1 件後才發現少數了 1 件
    (0, 6, 6),    # 庫存沒變過：結果就是更正後的數字
])
def test_correcting_count_only_applies_the_difference(admin_client, change, corrected, expected):
    """更正盤點只補數錯的那幾件，盤點之後的到貨與遺失都要留著。"""
    client, Session = admin_client
    fixture_id = _seed_plain_fixture(Session, total_quantity=5)
    log_id = _count(client, fixture_id, 5)
    _change_stock(Session, fixture_id, change)

    resp = _correct(client, log_id, corrected)

    assert resp.status_code == 200, resp.text
    assert _stock(Session, fixture_id) == expected
    assert _counted(Session, log_id) == (corrected, corrected - 5)
    body = resp.json()
    assert (body["stock_before"], body["stock_after"]) == (5 + change, expected)
    assert body["recounted_later"] is False


def test_correcting_count_twice_does_not_add_twice(admin_client):
    """同一個數字送兩次（例如存檔失敗後再按一次），第二次沒有差額可以補。"""
    client, Session = admin_client
    fixture_id = _seed_plain_fixture(Session, total_quantity=5)
    log_id = _count(client, fixture_id, 5)
    _change_stock(Session, fixture_id, 4)

    _correct(client, log_id, 6)
    resp = _correct(client, log_id, 6)

    assert resp.status_code == 200, resp.text
    assert _stock(Session, fixture_id) == 10


def test_correcting_superseded_count_only_changes_the_record(admin_client):
    """後來又盤過一次，庫存已經以那次為準；更正前一筆只改紀錄。"""
    client, Session = admin_client
    fixture_id = _seed_plain_fixture(Session, total_quantity=5)
    other_id = _seed_plain_fixture(Session, total_quantity=2)
    old_log = _count(client, fixture_id, 5)
    latest_log = _count(client, fixture_id, 8)
    # 別種治具後來的盤點不算「又盤過」
    _count(client, other_id, 2)

    resp = _correct(client, old_log, 6)

    assert resp.status_code == 200, resp.text
    assert resp.json()["recounted_later"] is True
    assert _stock(Session, fixture_id) == 8
    assert _counted(Session, old_log) == (6, 1)

    resp = _correct(client, latest_log, 9)

    assert resp.json()["recounted_later"] is False
    assert _stock(Session, fixture_id) == 9


@pytest.mark.parametrize("loaned, reserved, corrected", [(3, 0, 1), (2, 1, 2)])
def test_correcting_count_cannot_drop_below_units_out(admin_client, loaned, reserved, corrected):
    """更正後的總數不能比借出加預約的還少；剛好相等可以。"""
    client, Session = admin_client
    fixture_id = _seed_plain_fixture(Session, total_quantity=5)
    log_id = _count(client, fixture_id, 5)
    _put_units_out(Session, fixture_id, loaned=loaned, reserved=reserved)

    resp = _correct(client, log_id, corrected)

    assert resp.status_code == 409, resp.text
    detail = resp.json()["detail"]
    assert "USB — Desktop" in detail and "3 件借出或預約在外" in detail
    assert _stock(Session, fixture_id) == 5
    assert _counted(Session, log_id) == (5, 0)

    assert _correct(client, log_id, 3).status_code == 200
    assert _stock(Session, fixture_id) == 3


def test_correcting_count_cannot_make_stock_negative(admin_client):
    """盤點後遺失 4 件剩 1 件，再把盤點往下改 3 件，庫存會變負數，要擋下。"""
    client, Session = admin_client
    fixture_id = _seed_plain_fixture(Session, total_quantity=5)
    log_id = _count(client, fixture_id, 5)
    _change_stock(Session, fixture_id, -4)

    resp = _correct(client, log_id, 2)

    assert resp.status_code == 409, resp.text
    assert "USB — Desktop" in resp.json()["detail"]
    assert _stock(Session, fixture_id) == 1
    assert _counted(Session, log_id) == (5, 0)


def test_correcting_count_can_restore_shrunk_total_while_units_are_out(admin_client):
    """BUG-014 留下的情況：借出 2 件時照架上的 3 件盤，總數被改小。更正回 5 件要能用。"""
    client, Session = admin_client
    fixture_id = _seed_plain_fixture(Session, total_quantity=5)
    log_id = _count(client, fixture_id, 3)
    _put_units_out(Session, fixture_id, loaned=2)

    resp = _correct(client, log_id, 5)

    assert resp.status_code == 200, resp.text
    assert _stock(Session, fixture_id) == 5


# ---------- 整批盤點：全部存或全部不存 ----------


def _batch(client, counts=(), corrections=(), deletions=(), reason="數錯了"):
    return client.post("/api/fixtures/inventory-logs/batch", json={
        "counts": [{"fixture_id": f, "actual_quantity": q} for f, q in counts],
        "corrections": [
            {"log_id": log_id, "fixture_id": f, "actual_quantity": q, "reason": reason}
            for log_id, f, q in corrections
        ],
        "deletions": [
            {"log_id": log_id, "fixture_id": f, "reason": reason} for log_id, f in deletions
        ],
    })


def _snapshot(Session) -> dict:
    """庫存、盤點紀錄、修改紀錄、稽核四份一起比：任何一份留下半套都算沒有整批退回。"""
    with Session() as db:
        return {
            "stock": {f.id: f.total_quantity for f in db.query(Fixture)},
            "logs": {
                log.id: (log.fixture_id, log.counted_quantity, log.difference)
                for log in db.query(FixtureInventoryLog)
            },
            "edits": db.query(FixtureInventoryLogEdit).count(),
            "audits": db.query(AuditLog).count(),
        }


def test_batch_applies_counts_corrections_and_deletes_together(admin_client):
    client, Session = admin_client
    counted, corrected, removed = (_seed_plain_fixture(Session, total_quantity=5) for _ in range(3))
    corrected_log = _count(client, corrected, 5)
    removed_log = _count(client, removed, 5)

    resp = _batch(client, counts=[(counted, 3)], corrections=[(corrected_log, corrected, 6)],
                  deletions=[(removed_log, removed)])

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert [(c["fixture_id"], c["previous_quantity"], c["counted_quantity"], c["difference"])
            for c in body["created"]] == [(counted, 5, 3, -2)]
    assert body["created"][0]["fixture_interface"] == "USB"
    assert body["created"][0]["counted_at"]
    assert [(c["id"], c["stock_before"], c["stock_after"]) for c in body["corrected"]] == [
        (corrected_log, 5, 6)]
    assert body["deleted"] == [removed_log]
    after = _snapshot(Session)
    assert after["stock"] == {counted: 3, corrected: 6, removed: 5}
    assert after["logs"] == {
        corrected_log: (corrected, 6, 1),
        body["created"][0]["id"]: (counted, 3, -2),
    }
    with Session() as db:
        actions = [a.action for a in db.query(AuditLog).order_by(AuditLog.id)]
    assert actions[-3:] == ["INVENTORY_LOG_UPDATE", "INVENTORY_LOG_DELETE", "INVENTORY"]


@pytest.mark.parametrize("bad, status, reason", [
    ("借走", 409, "在外"),
    ("負數", 400, "不可為負數"),
])
def test_batch_with_one_bad_count_saves_nothing(admin_client, bad, status, reason):
    """壞的那種排在最後：前面的新增、修改、刪除都已經做過了，也要一起退回，並說出是哪一種。"""
    client, Session = admin_client
    good, corrected, removed = (_seed_plain_fixture(Session, total_quantity=5) for _ in range(3))
    with Session() as db:
        broken = Fixture(interface_type="HDMI", form_factor="2.1", total_quantity=5,
                         shortage=0, is_active=True)
        db.add(broken)
        db.commit()
        broken_id = broken.id
    corrected_log = _count(client, corrected, 5)
    removed_log = _count(client, removed, 5)
    if bad == "借走":
        _put_units_out(Session, broken_id, loaned=1)
    before = _snapshot(Session)

    resp = _batch(client, counts=[(good, 3), (broken_id, -1 if bad == "負數" else 4)],
                  corrections=[(corrected_log, corrected, 6)], deletions=[(removed_log, removed)])

    assert resp.status_code == status, resp.text
    assert "HDMI — 2.1" in resp.json()["detail"]
    assert reason in resp.json()["detail"]
    assert _snapshot(Session) == before


@pytest.mark.parametrize("quantity, status, reason", [
    (1, 409, "在外"),
    (-1, 400, "不可為負數"),
])
def test_batch_with_one_bad_correction_saves_nothing(admin_client, quantity, status, reason):
    client, Session = admin_client
    good, broken = (_seed_plain_fixture(Session, total_quantity=5) for _ in range(2))
    good_log, broken_log = _count(client, good, 5), _count(client, broken, 5)
    _put_units_out(Session, broken, loaned=3)
    before = _snapshot(Session)

    resp = _batch(client, corrections=[(good_log, good, 6), (broken_log, broken, quantity)])

    assert resp.status_code == status, resp.text
    assert "USB — Desktop" in resp.json()["detail"]
    assert reason in resp.json()["detail"]
    assert _snapshot(Session) == before


def test_batch_skips_records_someone_else_already_deleted(admin_client):
    """要刪的已經不在，結果就是使用者要的；其他變更照樣存，並回報實際刪了哪幾筆。"""
    client, Session = admin_client
    fixture_id = _seed_plain_fixture(Session, total_quantity=5)
    gone, still_there = _count(client, fixture_id, 5), _count(client, fixture_id, 5)
    _delete_log(client, gone)

    resp = _batch(client, deletions=[(gone, fixture_id), (still_there, fixture_id)])

    assert resp.status_code == 200, resp.text
    assert resp.json()["deleted"] == [still_there]
    assert _snapshot(Session)["logs"] == {}


def test_batch_correcting_a_deleted_record_names_the_fixture(admin_client):
    """要改的紀錄已經不在，沒有東西可以改，整批不存；紀錄沒了也要說得出是哪一種治具。"""
    client, Session = admin_client
    fixture_id, other = (_seed_plain_fixture(Session, total_quantity=5) for _ in range(2))
    gone, other_log = _count(client, fixture_id, 5), _count(client, other, 5)
    _delete_log(client, gone)
    before = _snapshot(Session)

    resp = _batch(client, corrections=[(other_log, other, 6), (gone, fixture_id, 6)])

    assert resp.status_code == 404, resp.text
    assert "USB — Desktop" in resp.json()["detail"]
    assert "已經被刪除" in resp.json()["detail"]
    assert _snapshot(Session) == before


@pytest.mark.parametrize("action", ["更正", "刪除"])
def test_batch_leaves_another_fixture_that_reused_the_id_alone(admin_client, action):
    """SQLite 會把刪掉的最後一個編號發給下一筆。畫面上那筆已被刪掉、編號給了另一種治具，
    這時只認編號的話，會改到或刪掉別人剛盤的那筆。"""
    client, Session = admin_client
    fixture_id, other = (_seed_plain_fixture(Session, total_quantity=5) for _ in range(2))
    gone = _count(client, fixture_id, 5)
    _delete_log(client, gone)
    assert _count(client, other, 5) == gone  # 編號真的被重複使用，這條才有意義
    before = _snapshot(Session)

    if action == "更正":
        assert _batch(client, corrections=[(gone, fixture_id, 9)]).status_code == 404
    else:
        resp = _batch(client, deletions=[(gone, fixture_id)])
        assert resp.status_code == 200, resp.text
        assert resp.json()["deleted"] == []

    assert _snapshot(Session) == before


def test_batch_corrects_before_deleting(admin_client):
    """同一種先數到 5、後來數到 8。把 5 更正成 6、同時刪掉後來那筆：庫存以 8 為準。
    先刪的話，會認不出後來又盤過，多補 1 件變成 9。"""
    client, Session = admin_client
    fixture_id = _seed_plain_fixture(Session, total_quantity=5)
    first, latest = _count(client, fixture_id, 5), _count(client, fixture_id, 8)

    resp = _batch(client, corrections=[(first, fixture_id, 6)], deletions=[(latest, fixture_id)])

    assert resp.status_code == 200, resp.text
    assert resp.json()["corrected"][0]["recounted_later"] is True
    assert _stock(Session, fixture_id) == 8


def test_batch_count_of_unknown_fixture_saves_nothing(admin_client):
    client, Session = admin_client
    fixture_id = _seed_plain_fixture(Session, total_quantity=5)
    before = _snapshot(Session)

    resp = _batch(client, counts=[(fixture_id, 3), (9999, 1)])

    assert resp.status_code == 404
    assert "9999" in resp.json()["detail"]
    assert _snapshot(Session) == before


# ---------- 改數字或刪除都要留原因 ----------


@pytest.mark.parametrize("reason", ["", "   ", None])
@pytest.mark.parametrize("action", ["更正", "刪除"])
@pytest.mark.parametrize("batch", [True, False])
def test_changing_a_count_without_a_reason_saves_nothing(admin_client, batch, action, reason):
    """沒填、只填空格、整個欄位沒送都一樣擋下；整批時連同時送的新盤點也不能存。"""
    client, Session = admin_client
    fixture_id, other = (_seed_plain_fixture(Session, total_quantity=5) for _ in range(2))
    log_id = _count(client, fixture_id, 5)
    before = _snapshot(Session)
    extra = {} if reason is None else {"reason": reason}

    if batch:
        ref = {"log_id": log_id, "fixture_id": fixture_id, **extra}
        changes = (
            {"corrections": [{**ref, "actual_quantity": 6}]} if action == "更正"
            else {"deletions": [ref]}
        )
        resp = client.post("/api/fixtures/inventory-logs/batch", json={
            "counts": [{"fixture_id": other, "actual_quantity": 3}], **changes,
        })
    else:
        url = f"/api/fixtures/inventory-logs/{log_id}"
        resp = (
            client.patch(url, params={"actual_quantity": 6, **extra}) if action == "更正"
            else client.delete(url, params=extra)
        )

    assert resp.status_code == 400, resp.text
    assert "USB — Desktop" in resp.json()["detail"]
    assert "原因" in resp.json()["detail"]
    assert _snapshot(Session) == before


@pytest.mark.parametrize("batch", [True, False])
def test_every_correction_stays_visible_on_the_record(api_client, batch):
    """同一筆改兩次，兩次的原本幾、改成幾、誰、什麼時候、為什麼都查得到，順序照發生先後。"""
    import app.fixtures as fixtures_module
    with api_client(fixtures_module, fixtures_router, username="wang") as (client, Session):
        fixture_id = _seed_plain_fixture(Session, total_quantity=5)
        log_id, untouched = _count(client, fixture_id, 5), _count(client, fixture_id, 5)

        for quantity, reason in ((6, " 漏數一件 "), (4, "拿到別種的")):
            if batch:
                resp = _batch(client, corrections=[(log_id, fixture_id, quantity)], reason=reason)
            else:
                resp = _correct(client, log_id, quantity, reason)
            assert resp.status_code == 200, resp.text
        returned = resp.json()["corrected"][0]["edits"] if batch else resp.json()["edits"]

        listed = {
            log["id"]: log["edits"] for log in client.get("/api/fixtures/inventory-logs").json()
        }
        with Session() as db:
            audits = [
                a.detail
                for a in db.query(AuditLog).filter(AuditLog.action == "INVENTORY_LOG_UPDATE")
            ]

    assert listed[untouched] == []
    # 畫面存完直接換上回應裡的內容，所以回應要跟重新讀到的一樣
    assert returned == listed[log_id]
    assert [
        (e["old_quantity"], e["new_quantity"], e["edited_by"], e["reason"]) for e in listed[log_id]
    ] == [(5, 6, "wang", "漏數一件"), (6, 4, "wang", "拿到別種的")]
    assert all(e["edited_at"] for e in listed[log_id])
    assert "原因：漏數一件" in audits[0] and "原因：拿到別種的" in audits[1]


@pytest.mark.parametrize("batch", [True, False])
def test_deleting_a_count_records_what_was_deleted_and_why(admin_client, batch):
    """紀錄刪掉後只剩稽核日誌可查，所以那裡要寫出哪種治具、盤到幾、為什麼刪。"""
    client, Session = admin_client
    fixture_id = _seed_plain_fixture(Session, total_quantity=5)
    log_id = _count(client, fixture_id, 7)
    _correct(client, log_id, 8)

    if batch:
        resp = _batch(client, deletions=[(log_id, fixture_id)], reason=" 盤錯治具 ")
    else:
        resp = _delete_log(client, log_id, " 盤錯治具 ")

    assert resp.status_code == 200, resp.text
    with Session() as db:
        detail = db.query(AuditLog).filter(AuditLog.action == "INVENTORY_LOG_DELETE").one().detail
        assert db.query(FixtureInventoryLogEdit).count() == 0
    assert "USB — Desktop" in detail
    assert "盤到 8" in detail
    assert detail.endswith("原因：盤錯治具")


def test_new_record_reusing_a_deleted_id_starts_without_history(admin_client):
    """SQLite 會把刪掉的編號發給下一筆；修改紀錄沒跟著刪的話，會掛到別種治具剛盤的那筆上。"""
    client, Session = admin_client
    fixture_id, other = (_seed_plain_fixture(Session, total_quantity=5) for _ in range(2))
    gone = _count(client, fixture_id, 5)
    _correct(client, gone, 6)
    _delete_log(client, gone)

    assert _count(client, other, 5) == gone  # 編號真的被重複使用，這條才有意義

    assert client.get("/api/fixtures/inventory-logs").json()[0]["edits"] == []


@pytest.mark.parametrize("batch", [True, False])
def test_sending_the_same_count_needs_no_reason_and_leaves_no_trace(admin_client, batch):
    """數字沒變就不算修改：不用填原因，也不能多出一筆「5 → 5」。"""
    client, Session = admin_client
    fixture_id = _seed_plain_fixture(Session, total_quantity=5)
    log_id = _count(client, fixture_id, 5)
    before = _snapshot(Session)

    if batch:
        resp = _batch(client, corrections=[(log_id, fixture_id, 5)], reason="")
    else:
        resp = _correct(client, log_id, 5, "")

    assert resp.status_code == 200, resp.text
    assert _snapshot(Session) == before


# ---------- 治具已經被刪除 ----------


def _seed_deleted_fixture(client, Session) -> tuple[int, int]:
    """盤過一次之後才被刪除的 HDMI，回傳（治具 id, 那筆盤點紀錄 id）。"""
    with Session() as db:
        fixture = Fixture(interface_type="HDMI", form_factor="2.1", total_quantity=5,
                          shortage=0, is_active=True)
        db.add(fixture)
        db.commit()
        fixture_id = fixture.id
    log_id = _count(client, fixture_id, 5)
    assert client.delete(f"/api/fixtures/{fixture_id}").status_code == 200
    return fixture_id, log_id


@pytest.mark.parametrize("method, url", [
    ("POST", "/api/fixtures/{fixture_id}/inventory?actual_quantity=3"),
    ("POST", "/api/fixtures/inventory-logs?fixture_id={fixture_id}&actual_quantity=3"),
    ("PATCH", "/api/fixtures/inventory-logs/{log_id}?actual_quantity=3"),
])
def test_deleted_fixture_cannot_be_counted_or_corrected(admin_client, method, url):
    """畫面還沒更新時別人刪掉了治具，再盤下去會改到清單上看不到的庫存。"""
    client, Session = admin_client
    fixture_id, log_id = _seed_deleted_fixture(client, Session)
    before = _snapshot(Session)

    resp = client.request(method, url.format(fixture_id=fixture_id, log_id=log_id))

    assert resp.status_code == 404, resp.text
    assert "HDMI — 2.1 已經被刪除" in resp.json()["detail"]
    assert _snapshot(Session) == before


@pytest.mark.parametrize("action", ["盤點", "更正"])
def test_batch_with_a_deleted_fixture_saves_nothing(admin_client, action):
    """其他治具的新增、修改、刪除都沒問題，也要跟著整批退回。"""
    client, Session = admin_client
    good, corrected, removed = (_seed_plain_fixture(Session, total_quantity=5) for _ in range(3))
    corrected_log, removed_log = _count(client, corrected, 5), _count(client, removed, 5)
    gone, gone_log = _seed_deleted_fixture(client, Session)
    before = _snapshot(Session)
    counts, corrections = [(good, 3)], [(corrected_log, corrected, 6)]
    if action == "盤點":
        counts.append((gone, 3))
    else:
        corrections.append((gone_log, gone, 3))

    resp = _batch(client, counts=counts, corrections=corrections, deletions=[(removed_log, removed)])

    assert resp.status_code == 404, resp.text
    assert "HDMI — 2.1 已經被刪除" in resp.json()["detail"]
    assert _snapshot(Session) == before


@pytest.mark.parametrize("batch", [True, False])
def test_records_of_a_deleted_fixture_can_still_be_deleted(admin_client, batch):
    """刪除紀錄不動庫存，治具不在了也要清得掉。"""
    client, Session = admin_client
    fixture_id, log_id = _seed_deleted_fixture(client, Session)

    if batch:
        resp = _batch(client, deletions=[(log_id, fixture_id)])
    else:
        resp = _delete_log(client, log_id)

    assert resp.status_code == 200, resp.text
    assert _snapshot(Session)["logs"] == {}


def test_batch_is_admin_only(api_client):
    import app.fixtures as fixtures_module
    with api_client(fixtures_module, fixtures_router, role="guest") as (client, Session):
        fixture_id = _seed_plain_fixture(Session, total_quantity=5)

        assert _batch(client, counts=[(fixture_id, 3)]).status_code == 403
        assert _stock(Session, fixture_id) == 5


def test_create_fixture_rejects_negative_stock(admin_client):
    """新增／編輯 schema 也要擋負數，不能只靠畫面上的 input min。"""
    client, _ = admin_client

    resp = client.post(
        "/api/fixtures/",
        json={
            "interface_type": "USB",
            "form_factor": "Adapter",
            "total_quantity": -1,
            "shortage": 0,
        },
    )

    assert resp.status_code == 422


# ── 保管人只有一個來源 ───────────────────────────────────────────────
# 保管人以前有兩個寫入口：這支 API 的 keeper_name 純文字，以及 PATCH /{id}/keeper 指定
# 的人員。畫面顯示優先用人員那邊的名字，於是「在編輯治具改了保管人、按儲存、畫面沒變，
# 但文字已經寫進資料庫」。下面兩條釘住「編輯治具碰不到保管人」。


def test_create_fixture_rejects_keeper_name(admin_client):
    """新增治具送 keeper_name 要被擋。

    收下再忽略也是一種「回你成功、其實什麼都沒做」，而那正是保管人原本的病。
    """
    client, Session = admin_client

    resp = client.post(
        "/api/fixtures/",
        json={
            "interface_type": "USB-C",
            "form_factor": "Gen2",
            "total_quantity": 1,
            "shortage": 0,
            "keeper_name": "王小明",
        },
    )

    assert resp.status_code == 422
    with Session() as db:
        assert db.query(Fixture).count() == 0


def test_update_fixture_rejects_keeper_name(admin_client):
    """編輯治具送 keeper_name 要被擋，已設定的保管人不能被它動到。"""
    client, Session = admin_client
    fixture_id = _seed_keeper_fixture(client, Session)

    resp = client.patch(
        f"/api/fixtures/{fixture_id}",
        json={
            "interface_type": "USB",
            "form_factor": "Desktop",
            "total_quantity": 1,
            "shortage": 0,
            "keeper_name": "李四",
        },
    )

    assert resp.status_code == 422
    _assert_keeper_is_chen(Session, fixture_id)


def test_update_fixture_leaves_keeper_untouched(admin_client):
    """正常編輯治具（不帶保管人）不得動到保管人——它的來源只有設定保管人那支。"""
    client, Session = admin_client
    fixture_id = _seed_keeper_fixture(client, Session)

    resp = client.patch(
        f"/api/fixtures/{fixture_id}",
        json={
            "interface_type": "USB",
            "form_factor": "Desktop",
            "total_quantity": 1,
            "shortage": 0,
            "note": "換個備註而已",
        },
    )

    assert resp.status_code == 200, resp.text
    assert resp.json()["keeper_name"] == "陳工"
    _assert_keeper_is_chen(Session, fixture_id)


def _seed_keeper_fixture(client, Session) -> int:
    """建一個治具，並用唯一的合法入口把保管人設成陳工。"""
    with Session() as db:
        db.add(User(id=2, username="chen", display_name="陳工", hashed_password="x", role="admin"))
        db.commit()

    fixture_id = _seed_plain_fixture(Session, total_quantity=1)
    assert client.patch(
        f"/api/fixtures/{fixture_id}/keeper", json={"keeper_user_id": 2}
    ).status_code == 200
    return fixture_id


def _assert_keeper_is_chen(Session, fixture_id: int) -> None:
    with Session() as db:
        fixture = db.query(Fixture).filter(Fixture.id == fixture_id).first()
        assert fixture.keeper_name == "陳工"
        assert fixture.keeper_user_id == 2


@pytest.mark.parametrize("keeper_user_id", [2, None])
def test_deleted_fixture_keeper_cannot_be_changed(admin_client, keeper_user_id):
    """已刪除的治具清單上看不到，設定或清除保管人都要擋。"""
    client, Session = admin_client
    fixture_id = _seed_keeper_fixture(client, Session)
    assert client.delete(f"/api/fixtures/{fixture_id}").status_code == 200

    resp = client.patch(f"/api/fixtures/{fixture_id}/keeper", json={"keeper_user_id": keeper_user_id})

    assert resp.status_code == 404, resp.text
    assert "已經被刪除" in resp.json()["detail"]
    _assert_keeper_is_chen(Session, fixture_id)


@pytest.mark.parametrize("missing_user_id", [999, 0])
def test_set_keeper_rejects_missing_user(admin_client, missing_user_id):
    """保管人不存在要回 404，不是伺服器錯誤，原本的保管人也不能動到。0 也是不存在的編號，不是清除。"""
    client, Session = admin_client
    fixture_id = _seed_keeper_fixture(client, Session)

    resp = client.patch(f"/api/fixtures/{fixture_id}/keeper", json={"keeper_user_id": missing_user_id})

    assert resp.status_code == 404
    assert resp.json()["detail"] == "使用者不存在"
    _assert_keeper_is_chen(Session, fixture_id)


def test_set_keeper_can_clear(admin_client):
    """送 null 才是清除保管人，編號和名字一起清掉。"""
    client, Session = admin_client
    fixture_id = _seed_keeper_fixture(client, Session)

    resp = client.patch(f"/api/fixtures/{fixture_id}/keeper", json={"keeper_user_id": None})

    assert resp.status_code == 200, resp.text
    with Session() as db:
        fixture = db.get(Fixture, fixture_id)
        assert (fixture.keeper_user_id, fixture.keeper_name) == (None, None)
