"""
T-11: 設備校驗 & 維護排程 API 測試
- CalibrationCRUD（list / create / update / delete）
- MaintenanceCRUD（list / create）
- calibration-status 摘要端點
"""
import datetime

import pytest

from app.constants import DEVICE_IDS
from app.devices_maintenance import router as maintenance_router
from app.models import AuditLog


@pytest.fixture()
def client(api_client):
    """guest client：只打唯讀端點。訪客不可寫入由 test_guest_authorization.py 走訪全部路由守著"""
    import app.devices_maintenance as dm_module
    with api_client(dm_module, maintenance_router, role="guest") as (c, _Session):
        yield c


@pytest.fixture()
def admin_client(api_client):
    """admin role client"""
    import app.devices_maintenance as dm_module
    with api_client(dm_module, maintenance_router, role="admin") as (c, _Session):
        yield c


# ── Calibration Tests ─────────────────────────────────────────────────────────


def test_list_calibrations_empty(client):
    """GET /api/devices/CH-99/calibrations → 200, []"""
    resp = client.get("/api/devices/CH-99/calibrations")
    assert resp.status_code == 200
    assert resp.json() == []


def test_create_calibration(admin_client):
    """POST → 201；GET 確認紀錄存在"""
    payload = {
        "calibration_date": "2026-01-15T00:00:00",
        "next_calibration_date": "2027-01-15T00:00:00",
        "interval_days": 365,
        "result": "pass",
        "notes": "測試校驗",
        "created_by": "admin",
    }
    resp = admin_client.post("/api/devices/CH-01/calibrations", json=payload)
    assert resp.status_code == 201
    data = resp.json()
    assert data["device_id"] == "CH-01"
    assert data["result"] == "pass"
    assert "certificate_number" not in data

    # GET 確認
    list_resp = admin_client.get("/api/devices/CH-01/calibrations")
    assert list_resp.status_code == 200
    records = list_resp.json()
    assert len(records) == 1
    assert "certificate_number" not in records[0]


def test_update_calibration(admin_client):
    """POST 建立後 PUT 更新 notes → 200，GET 確認"""
    payload = {
        "calibration_date": "2026-03-01T00:00:00",
        "next_calibration_date": "2027-03-01T00:00:00",
        "interval_days": 365,
        "result": "pass",
        "notes": "原始備註",
        "created_by": "admin",
    }
    create_resp = admin_client.post("/api/devices/CH-02/calibrations", json=payload)
    assert create_resp.status_code == 201
    cal_id = create_resp.json()["id"]

    update_resp = admin_client.put(
        f"/api/devices/CH-02/calibrations/{cal_id}",
        json={"notes": "已更新備註"},
    )
    assert update_resp.status_code == 200
    assert update_resp.json()["notes"] == "已更新備註"

    list_resp = admin_client.get("/api/devices/CH-02/calibrations")
    assert list_resp.json()[0]["notes"] == "已更新備註"


def test_delete_calibration(admin_client):
    """POST 建立後 DELETE → 200，GET 確認消失"""
    payload = {
        "calibration_date": "2026-04-01T00:00:00",
        "next_calibration_date": "2027-04-01T00:00:00",
        "interval_days": 365,
        "result": "pass",
        "created_by": "admin",
    }
    create_resp = admin_client.post("/api/devices/CH-03/calibrations", json=payload)
    assert create_resp.status_code == 201
    cal_id = create_resp.json()["id"]

    del_resp = admin_client.delete(f"/api/devices/CH-03/calibrations/{cal_id}")
    assert del_resp.status_code == 200

    list_resp = admin_client.get("/api/devices/CH-03/calibrations")
    assert list_resp.json() == []


# ── Maintenance Tests ─────────────────────────────────────────────────────────


def test_list_maintenances_empty(client):
    """GET /api/devices/CH-99/maintenances → 200, []"""
    resp = client.get("/api/devices/CH-99/maintenances")
    assert resp.status_code == 200
    assert resp.json() == []


def test_create_maintenance(admin_client):
    """POST → 201；GET 確認"""
    payload = {
        "maintenance_date": "2026-02-10T00:00:00",
        "maintenance_type": "preventive",
        "description": "更換密封條",
        "performed_by": "王工程師",
        "next_maintenance_date": "2026-08-10T00:00:00",
    }
    resp = admin_client.post("/api/devices/CH-01/maintenances", json=payload)
    assert resp.status_code == 201
    data = resp.json()
    assert data["device_id"] == "CH-01"
    assert data["maintenance_type"] == "preventive"
    assert data["performed_by"] == "王工程師"

    list_resp = admin_client.get("/api/devices/CH-01/maintenances")
    assert list_resp.status_code == 200
    assert len(list_resp.json()) == 1


def test_update_maintenance_can_clear_next_date(admin_client):
    """未傳下次維護日期時保留原值；明確傳 null 時清空。"""
    create_resp = admin_client.post(
        "/api/devices/CH-02/maintenances",
        json={
            "maintenance_date": "2026-02-10T00:00:00",
            "maintenance_type": "preventive",
            "description": "更換密封條",
            "performed_by": "王工程師",
            "next_maintenance_date": "2026-08-10T00:00:00",
        },
    )
    assert create_resp.status_code == 201
    maint_id = create_resp.json()["id"]

    update_resp = admin_client.put(
        f"/api/devices/CH-02/maintenances/{maint_id}",
        json={"description": "更換密封條與濾網"},
    )
    assert update_resp.status_code == 200
    assert update_resp.json()["next_maintenance_date"] == "2026-08-10T00:00:00"

    clear_resp = admin_client.put(
        f"/api/devices/CH-02/maintenances/{maint_id}",
        json={"next_maintenance_date": None},
    )
    assert clear_resp.status_code == 200
    assert clear_resp.json()["next_maintenance_date"] is None

    list_resp = admin_client.get("/api/devices/CH-02/maintenances")
    assert list_resp.status_code == 200
    assert list_resp.json()[0]["next_maintenance_date"] is None


# ── Audit Trail Tests ─────────────────────────────────────────────────────────


def test_calibration_writes_audit_trail(api_client):
    """建立與刪除校驗紀錄都要留下 audit（ISO 17025：校驗紀錄需可追溯），
    且 actor/role 帶入真實登入者（非寫死）。"""
    import app.devices_maintenance as dm_module
    payload = {
        "calibration_date": "2026-05-01T00:00:00",
        "next_calibration_date": "2027-05-01T00:00:00",
        "interval_days": 365,
        "result": "pass",
        "created_by": "admin",
    }
    with api_client(
        dm_module, maintenance_router, role="admin", user_id=7, username="tester",
    ) as (client, Session):
        create_resp = client.post("/api/devices/CH-04/calibrations", json=payload)
        assert create_resp.status_code == 201
        cal_id = create_resp.json()["id"]

        with Session() as s:
            row = (
                s.query(AuditLog)
                .filter(AuditLog.action == "CALIBRATION_CREATE")
                .one()
            )
            assert row.entity_type == "device"
            assert row.entity_id == "CH-04"
            assert row.actor == "7"      # 帶入真實 user_id，非 "unknown"
            assert row.role == "admin"   # 帶入真實 role，非寫死字串

        del_resp = client.delete(f"/api/devices/CH-04/calibrations/{cal_id}")
        assert del_resp.status_code == 200

        with Session() as s:
            actions = {r.action for r in s.query(AuditLog).all()}
            assert actions == {"CALIBRATION_CREATE", "CALIBRATION_DELETE"}


# ── Calibration Status API ────────────────────────────────────────────────────


def test_calibration_status_api(admin_client):
    """GET /api/maintenance/calibration-status → 200，包含 CH-01 到 CH-05，每項有 status"""
    resp = admin_client.get("/api/maintenance/calibration-status")
    assert resp.status_code == 200
    data = resp.json()

    for device_id in ["CH-01", "CH-02", "CH-03", "CH-04", "CH-05"]:
        assert device_id in data
        assert "status" in data[device_id]

    # 空 DB 時所有設備皆為 unknown
    for device_id in ["CH-01", "CH-02", "CH-03", "CH-04", "CH-05"]:
        assert data[device_id]["status"] == "unknown"


def _add_calibration(client, device_id, days_until_due, *, days_ago=365, at="00:00:00", result="pass"):
    """建一筆校驗：days_ago 天前做的、結果是 result，下次到期日距今 days_until_due 天（可為負）。"""
    today = datetime.date.today()
    resp = client.post(
        f"/api/devices/{device_id}/calibrations",
        json={
            "calibration_date": f"{today - datetime.timedelta(days=days_ago)}T{at}",
            "next_calibration_date": f"{today + datetime.timedelta(days=days_until_due)}T00:00:00",
            "interval_days": 365,
            "result": result,
            "created_by": "admin",
        },
    )
    assert resp.status_code == 201


def _status_of(client, device_id):
    resp = client.get("/api/maintenance/calibration-status")
    assert resp.status_code == 200
    return resp.json()[device_id]["status"]


@pytest.mark.parametrize(
    ("days_until_due", "expected_status"),
    [
        (-1, "overdue"),      # 昨天到期，overdue 的內側邊界
        (2, "due_soon"),      # 快到了
        (30, "due_soon"),     # due_soon 的內側邊界
        (32, "ok"),           # 門檻外
    ],
)
def test_calibration_status_classifies_by_days_remaining(
    admin_client, days_until_due, expected_status
):
    """三種分類都要算得出來。

    以前這支端點只有一條跑在空資料庫上的測試，那時答案恆為 unknown，所以
    整個 overdue / due_soon / ok 的判斷沒有任何東西守著：把三個分支全部改成
    回傳 ok，測試照樣全綠，逾期的設備在畫面上顯示正常（BUG-016）。

    不取 0 與 31 這兩個貼著門檻的值：後端拿「現在這一刻」跟到期日的午夜相減，
    所以剩餘天數會少算不到一天，貼著門檻的輸入會隨執行時間落到哪一邊而變。
    這裡驗的是分類邏輯，不是那個取整方式。
    """
    _add_calibration(admin_client, "CH-01", days_until_due)

    resp = admin_client.get("/api/maintenance/calibration-status")
    assert resp.status_code == 200
    entry = resp.json()["CH-01"]

    assert entry["status"] == expected_status
    assert entry["next_calibration_date"] is not None


def test_calibration_status_reads_the_latest_record_per_device(admin_client):
    """同一台有多筆校驗時看校驗日期最新的那筆，不看誰的到期日最晚，也不看誰最後才輸入。"""
    _add_calibration(admin_client, "CH-02", 10, days_ago=5)      # 最近一次校驗，先輸入
    _add_calibration(admin_client, "CH-02", 200, days_ago=100)   # 補登以前的，到期日反而更晚

    assert _status_of(admin_client, "CH-02") == "due_soon"

    # 沒建紀錄的設備維持 unknown，不會被別台的資料污染
    assert _status_of(admin_client, "CH-03") == "unknown"


@pytest.mark.parametrize("days_until_due", [-1, 2, 200])
def test_failed_calibration_is_reported_whatever_the_due_date(admin_client, days_until_due):
    """校驗不通過就是不通過，到期日還很久也不能顯示成正常。"""
    _add_calibration(admin_client, "CH-01", days_until_due, days_ago=30, result="fail")

    assert _status_of(admin_client, "CH-01") == "failed"


def test_failed_calibration_is_not_hidden_by_an_older_pass(admin_client):
    """以前採用到期日最晚的那筆，所以今天不通過會被到期日更晚的舊「通過」蓋掉。"""
    _add_calibration(admin_client, "CH-01", 400, days_ago=10)
    _add_calibration(admin_client, "CH-01", 365, days_ago=0, result="fail")

    assert _status_of(admin_client, "CH-01") == "failed"


def test_passing_again_on_the_same_day_clears_the_failure(admin_client):
    """同一天校驗兩次，看後建立的那筆：修好重驗通過就恢復正常。"""
    _add_calibration(admin_client, "CH-01", 365, days_ago=0, result="fail")
    _add_calibration(admin_client, "CH-01", 365, days_ago=0)

    assert _status_of(admin_client, "CH-01") == "ok"


def test_same_day_calibrations_ignore_the_time_of_day(admin_client):
    """校驗日期以天為單位。直接打 API 帶了時分，也不能讓同一天先建立的那筆贏過後建立的。"""
    _add_calibration(admin_client, "CH-01", 365, days_ago=0, at="09:00:00", result="fail")
    _add_calibration(admin_client, "CH-01", 365, days_ago=0)

    assert _status_of(admin_client, "CH-01") == "ok"


# ── 維護類型的允許值 ──────────────────────────────────────────────────────────


def test_create_maintenance_rejects_unknown_type(admin_client):
    """類型只收 preventive／corrective／inspection，其他一律擋。

    這個欄位以前是不設限的字串，前端各自維護一張中文對照表，於是種子資料寫進一個
    表上沒有的值（routine），畫面就把內部代碼原樣印給使用者看。值的權威要在後端。
    """
    resp = admin_client.post("/api/devices/CH-01/maintenances", json={
        "maintenance_date": "2026-02-10T00:00:00",
        "maintenance_type": "routine",
        "description": "例行清潔",
        "performed_by": "王工程師",
    })

    assert resp.status_code == 422
    assert admin_client.get("/api/devices/CH-01/maintenances").json() == []


def test_update_maintenance_rejects_unknown_type(admin_client):
    """編輯也要擋——不然舊資料改一改就能把不認得的值寫回去。"""
    created = admin_client.post("/api/devices/CH-01/maintenances", json={
        "maintenance_date": "2026-02-10T00:00:00",
        "maintenance_type": "preventive",
        "description": "更換密封條",
        "performed_by": "王工程師",
    })
    assert created.status_code == 201

    resp = admin_client.put(
        f"/api/devices/CH-01/maintenances/{created.json()['id']}",
        json={"maintenance_type": "routine"},
    )

    assert resp.status_code == 422
    after = admin_client.get("/api/devices/CH-01/maintenances").json()
    assert after[0]["maintenance_type"] == "preventive"

    # 換成合法值要存成乾淨的字串。欄位在 DB 是純字串，列舉如果落盤成
    # "MaintenanceType.INSPECTION" 之類的東西，畫面會安靜地變成未知類型。
    ok = admin_client.put(
        f"/api/devices/CH-01/maintenances/{created.json()['id']}",
        json={"maintenance_type": "inspection"},
    )
    assert ok.status_code == 200
    assert admin_client.get("/api/devices/CH-01/maintenances").json()[0]["maintenance_type"] == "inspection"


def test_legacy_unknown_type_still_reads(api_client):
    """資料庫裡躺著不認得的舊值時，讀取端不得整頁壞掉。

    寫入端收斂成三個值之後，很容易順手把輸出定義也改成同一個列舉——那樣舊資料
    一讀就 500，而前端「未知類型」那段畫面也永遠走不到。這條把那個不對稱釘住。
    """
    import app.devices_maintenance as dm_module
    from app.models import DeviceMaintenance

    with api_client(dm_module, maintenance_router, role="admin") as (client, Session):
        with Session() as db:
            db.add(DeviceMaintenance(
                device_id="CH-01",
                maintenance_date=datetime.datetime(2026, 2, 10),
                maintenance_type="routine",     # 這個值現在已經寫不進來了，只會存在於舊資料庫
                description="例行清潔",
                performed_by="王工程師",
            ))
            db.commit()

        resp = client.get("/api/devices/CH-01/maintenances")

        assert resp.status_code == 200, resp.text
        assert resp.json()[0]["maintenance_type"] == "routine"


# ── 必填欄位與下次日期 ────────────────────────────────────────────────────────

CALIBRATION = {
    "calibration_date": "2026-03-10T00:00:00Z",
    "next_calibration_date": "2027-03-10T00:00:00Z",
    "interval_days": 365,
    "result": "pass",
    "created_by": "陳工",
}
MAINTENANCE = {
    "maintenance_date": "2026-03-10T06:30:00Z",
    "maintenance_type": "preventive",
    "description": "更換密封條",
    "performed_by": "王工程師",
    "next_maintenance_date": "2026-09-10T00:00:00Z",
}

REQUIRED_TEXT = [
    ("calibrations", CALIBRATION, "created_by", "建立人"),
    ("maintenances", MAINTENANCE, "description", "說明"),
    ("maintenances", MAINTENANCE, "performed_by", "執行人員"),
]
NEXT_DATES = [
    ("calibrations", CALIBRATION, "next_calibration_date", "下次校驗日期"),
    ("maintenances", MAINTENANCE, "next_maintenance_date", "下次維護日期"),
]


def _create(client, kind, payload):
    resp = client.post(f"/api/devices/CH-01/{kind}", json=payload)
    assert resp.status_code == 201, resp.text
    return resp.json()


def _assert_rejected(resp, *words):
    assert resp.status_code == 400, resp.text
    for word in words:
        assert word in resp.json()["detail"]


@pytest.mark.parametrize("blank", ["", "   ", "\u3000"])
@pytest.mark.parametrize(("kind", "payload", "field", "label"), REQUIRED_TEXT)
def test_blank_required_field_is_rejected(admin_client, kind, payload, field, label, blank):
    """標了 * 的欄位空白或只有空格，新增與編輯都要擋下，並說出缺哪一欄。"""
    url = f"/api/devices/CH-01/{kind}"

    _assert_rejected(admin_client.post(url, json={**payload, field: blank}), label)
    assert admin_client.get(url).json() == []

    created = _create(admin_client, kind, payload)
    _assert_rejected(admin_client.put(f"{url}/{created['id']}", json={field: blank}), label)
    assert admin_client.get(url).json() == [created]


@pytest.mark.parametrize(("kind", "payload", "field", "label"), NEXT_DATES)
def test_next_date_before_this_date_is_rejected(admin_client, kind, payload, field, label):
    """下次日期早於這次日期，新增與編輯都要擋下。"""
    url = f"/api/devices/CH-01/{kind}"
    day_before = {field: "2026-03-09T00:00:00Z"}

    _assert_rejected(admin_client.post(url, json={**payload, **day_before}), label)
    assert admin_client.get(url).json() == []

    created = _create(admin_client, kind, payload)
    _assert_rejected(admin_client.put(f"{url}/{created['id']}", json=day_before), label)
    assert admin_client.get(url).json() == [created]


@pytest.mark.parametrize(("kind", "payload", "field", "label"), NEXT_DATES)
def test_moving_this_date_past_the_stored_next_date_is_rejected(admin_client, kind, payload, field, label):
    """編輯只送這次日期時，要跟資料庫裡原本的下次日期比。"""
    url = f"/api/devices/CH-01/{kind}"
    created = _create(admin_client, kind, payload)

    this_field = field.removeprefix("next_")
    _assert_rejected(admin_client.put(f"{url}/{created['id']}", json={this_field: "2028-01-01T00:00:00Z"}), label)
    assert admin_client.get(url).json() == [created]


@pytest.mark.parametrize(("kind", "payload", "field", "label"), NEXT_DATES)
def test_next_date_on_the_same_day_is_accepted(admin_client, kind, payload, field, label):
    """只比日期：維護有時分、下次日期一律是午夜，直接比時間的話同一天會被當成早於。"""
    created = _create(admin_client, kind, {**payload, field: "2026-03-10T00:00:00Z"})

    assert created[field] == "2026-03-10T00:00:00"


@pytest.mark.parametrize(("interval_days", "next_date"), [
    pytest.param(365, datetime.datetime(2026, 3, 1), id="日期顛倒"),
    pytest.param(-5, datetime.datetime(2027, 3, 10), id="間隔是負數"),
])
def test_editing_another_field_ignores_values_already_invalid(api_client, interval_days, next_date):
    """以前存進去的顛倒日期或負數間隔不擋別的欄位：這次沒有送那一欄，就不檢查。"""
    import app.devices_maintenance as dm_module
    from app.models import DeviceCalibration

    with api_client(dm_module, maintenance_router, role="admin") as (client, Session):
        with Session() as db:
            db.add(DeviceCalibration(
                id=1, device_id="CH-01", interval_days=interval_days, result="pass", created_by="陳工",
                calibration_date=datetime.datetime(2026, 3, 10),
                next_calibration_date=next_date,
            ))
            db.commit()

        resp = client.put("/api/devices/CH-01/calibrations/1", json={"notes": "補備註"})

        assert resp.status_code == 200, resp.text
        assert resp.json()["notes"] == "補備註"


# ── 校驗間隔 ──────────────────────────────────────────────────────────────────

INTERVAL_MESSAGE = "間隔(天)必須是大於 0 的整數"


@pytest.mark.parametrize(("bad", "status"), [(0, 400), (-5, 400), ("三十", 422), ("30天", 422), ("", 422), (1.5, 422)])
def test_interval_that_is_not_a_positive_integer_is_rejected(admin_client, bad, status):
    """間隔不是大於 0 的整數，新增與編輯都要擋下，資料不變。"""
    url = "/api/devices/CH-01/calibrations"

    created_resp = admin_client.post(url, json={**CALIBRATION, "interval_days": bad})
    assert created_resp.status_code == status, created_resp.text
    assert admin_client.get(url).json() == []

    created = _create(admin_client, "calibrations", CALIBRATION)
    updated_resp = admin_client.put(f"{url}/{created['id']}", json={"interval_days": bad})
    assert updated_resp.status_code == status, updated_resp.text
    assert admin_client.get(url).json() == [created]

    if status == 400:
        assert created_resp.json()["detail"] == updated_resp.json()["detail"] == INTERVAL_MESSAGE


def test_smallest_valid_interval_is_accepted(admin_client):
    """1 天是最小的合格值，新增與編輯都存得進去。"""
    created = _create(admin_client, "calibrations", {**CALIBRATION, "interval_days": 1})
    assert created["interval_days"] == 1

    url = f"/api/devices/CH-01/calibrations/{created['id']}"
    assert admin_client.put(url, json={"interval_days": 180}).json()["interval_days"] == 180
    assert admin_client.put(url, json={"interval_days": 1}).json()["interval_days"] == 1


@pytest.mark.parametrize(("kind", "payload"), [("calibrations", CALIBRATION), ("maintenances", MAINTENANCE)])
def test_record_for_unknown_device_is_rejected(admin_client, kind, payload):
    """不存在的設備不能新增紀錄，清單裡的每一台照常可以。"""
    url = f"/api/devices/CH-99/{kind}"

    resp = admin_client.post(url, json=payload)
    assert resp.status_code == 404
    assert resp.json() == {"detail": "設備 CH-99 不存在"}
    assert admin_client.get(url).json() == []

    for device_id in DEVICE_IDS:
        assert admin_client.post(f"/api/devices/{device_id}/{kind}", json=payload).status_code == 201
