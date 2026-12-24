# backend/init_db.py
# ⚠️ 注意：此檔案供首次建立資料庫 + Docker build time seed demo 資料使用。
# 後續 DB 結構變更請使用 Alembic：
#   alembic revision --autogenerate -m "描述變更"
#   alembic upgrade head
import datetime
import json
import os
import random
import secrets
import sys

sys.path.insert(0, os.path.dirname(__file__))

from app.models import (
    Base,
    engine,
    ensure_admin_user,
    SessionLocal,
    User,
    DeviceCalibration,
    DeviceMaintenance,
    MaintenanceType,
    DeviceBlockedPeriod,
    DeviceData,
    DeviceState,
    ErrorLog,
    Fixture,
    FixtureLoan,
    FixtureInventoryLog,
    PurchaseOrder,
    Schedule,
    ScheduleFixture,
    SopExecution,
)
from app.auth import hash_password
from app.sop import STANDARDS_AND_SOPS
from app.utils import _now_utc_naive

random.seed(42)  # 固定 seed，波形可重現


def _dt(**kw) -> datetime.datetime:
    """回傳 UTC 現在時間減去 timedelta。正數 = 過去，負數 = 未來。"""
    return _now_utc_naive() - datetime.timedelta(**kw)


def _day(**kw) -> datetime.datetime:
    """同 _dt，但正規化到當天午夜。校驗日期是以天為單位的期限，存進去帶著
    跑種子那一刻的時分秒，跟畫面上新增的紀錄（一律午夜）對不起來。"""
    return _dt(**kw).replace(hour=0, minute=0, second=0, microsecond=0)


print("正在重建資料表...")
Base.metadata.drop_all(bind=engine)
Base.metadata.create_all(bind=engine)
print("✅ 資料表重建完成！")

ensure_admin_user()
print("✅ Admin 帳號就緒！")

print("正在寫入 Demo 資料...")

with SessionLocal() as db:
    # ── 0. Users ───────────────────────────────────────────────────
    # Demo 資料裡到處都出現陳工、林工、王工，以前只是散在各處的文字，系統裡沒有這些人。
    # 治具保管人要指到「人」，所以他們得先是真的帳號。
    #
    # 密碼是隨機字串的雜湊：這幾個只是 demo 資料裡的人名，沒有人該登得進去。不要為了
    # 「反正登不進去」就塞一個不是雜湊的字串進去——bcrypt 比對到格式不對的值會丟例外，
    # 登入端點沒接，結果是有人拿這個帳號試登入就回 500，順便證實了這個帳號存在。
    # 雜湊一次三個人共用：bcrypt 故意跑得慢（每次約 0.24 秒），而這支種子腳本每個
    # E2E 測試檔都會重跑一次。三個帳號的原文都被丟掉了，共用同一個雜湊一樣沒人登得進去。
    unusable_password = hash_password(secrets.token_hex(32))
    staff = {}
    for username, display_name in [("chen", "陳工"), ("lin", "林工"), ("wang", "王工")]:
        user = User(
            username=username,
            display_name=display_name,
            hashed_password=unusable_password,
            role="admin",
        )
        db.add(user)
        staff[display_name] = user
    db.flush()

    def keeper(name: str) -> dict:
        """治具的保管人欄位。名字只寫一次，快照跟關聯就不會各寫各的、還互相矛盾。"""
        return {"keeper_name": name, "keeper_user_id": staff[name].id}

    # ── 1. Fixtures ────────────────────────────────────────────────
    f1 = Fixture(
        interface_type="M.2",
        form_factor="2280",
        size="22×80mm",
        total_quantity=4,
        shortage=0,
        **keeper("陳工"),
        vendor="固緯電子",
        unit_price=1200.0,
        loan_count=8,
    )
    f2 = Fixture(
        interface_type="PCIe x4",
        form_factor="Half-Height",
        size="167×76mm",
        total_quantity=2,
        shortage=0,
        **keeper("陳工"),
        vendor="Molex",
        unit_price=3500.0,
        loan_count=3,
    )
    f3 = Fixture(
        interface_type="USB-A",
        form_factor="Type-A 2.0",
        total_quantity=6,
        shortage=0,
        **keeper("林工"),
        unit_price=450.0,
        loan_count=15,
    )
    f4 = Fixture(
        interface_type="USB-C",
        form_factor="Gen2",
        total_quantity=3,
        shortage=1,
        **keeper("林工"),
        vendor="Samtec",
        unit_price=2200.0,
        loan_count=6,
    )
    f5 = Fixture(
        interface_type="RJ45",
        form_factor="1GbE",
        total_quantity=5,
        shortage=0,
        **keeper("陳工"),
        unit_price=800.0,
        loan_count=20,
    )
    f6 = Fixture(
        interface_type="MXM",
        form_factor="MXM-B",
        total_quantity=1,
        shortage=0,
        # 刻意留一筆「有名字、沒連到人員」的舊資料：張工在 demo 裡是借用人，沒有帳號。
        # Excel 匯入寫進來的名字對不到人時也是長這樣，畫面要標成「未連結人員」而不是
        # 當成正常設定過的保管人。沒有這筆的話，那段畫面在 demo 裡永遠不會出現。
        keeper_name="張工",
        vendor="NVIDIA",
        unit_price=15000.0,
        loan_count=2,
    )
    # 刻意留一支沒有任何借出或預約的治具：月盤點只盤得了現場數得到完整數量的品項，
    # 其他治具都有東西在外，沒有這支的話 demo 打開月盤點會一個都盤不了。
    f7 = Fixture(
        interface_type="HDMI",
        form_factor="2.1",
        total_quantity=4,
        shortage=0,
        **keeper("王工"),
        vendor="Bizlink",
        unit_price=600.0,
        loan_count=4,
    )
    db.add_all([f1, f2, f3, f4, f5, f6, f7])
    db.flush()

    # ── 2. Schedules ───────────────────────────────────────────────
    sch1 = Schedule(
        project_number="PRJ-2025-087",
        sample_name="IEC60068 熱循環模組測試",
        applicant_name="陳工",
        device_id="CH-01",
        standard="IEC 60068",
        conditions=json.dumps(["iec60068_nb_-40_+85_5cycle"]),
        start_time=_dt(hours=2),
        end_time=_dt(hours=-10),
        status="進行中",
        current_condition_index=0,
    )
    sch2 = Schedule(
        project_number="PRJ-2025-091",
        sample_name="EN50155 軌道車輛環境測試",
        applicant_name="林工",
        device_id="CH-02",
        standard="EN 50155",
        conditions=json.dumps(["iec60068_nb_-25_+70_3cycle"]),
        start_time=_dt(hours=2, minutes=50),
        end_time=_dt(hours=-7),
        status="進行中",
        current_condition_index=0,
    )
    sch3 = Schedule(
        project_number="PRJ-2025-095",
        sample_name="IEC61850 繼電保護裝置高溫測試",
        applicant_name="王工",
        device_id="CH-04",
        standard="IEC 61850-3",
        conditions=json.dumps(["iec61850_ed2_c1_high"]),
        start_time=_dt(hours=-20),
        end_time=_dt(hours=-36),
        status="已確認",
        current_condition_index=0,
    )
    sch4 = Schedule(
        project_number="PRJ-2025-099",
        sample_name="IEC60068 低溫儲存評估",
        applicant_name="張工",
        device_id=None,
        standard="IEC 60068",
        conditions=json.dumps(["iec60068_ab_-25_16h"]),
        status="待審核",
        current_condition_index=0,
    )
    sch5 = Schedule(
        project_number="PRJ-2025-072",
        sample_name="EN50155 完成品高低溫驗收",
        applicant_name="陳工",
        device_id="CH-04",
        standard="EN 50155",
        conditions=json.dumps(["en50155_2017_ot3_high", "en50155_2017_ot3_low"]),
        start_time=_dt(days=7),
        end_time=_dt(days=6),
        status="已完成",
        current_condition_index=1,
    )
    sch6 = Schedule(
        project_number="PRJ-2025-080",
        sample_name="IEC60068 濕熱循環測試",
        applicant_name="林工",
        device_id="CH-03",
        standard="IEC 60068",
        conditions=json.dumps(["iec60068_db_25_55_6cycle"]),
        status="已取消",
        current_condition_index=0,
        rejection_note="設備 CH-03 進入維修期，排程取消",
    )
    db.add_all([sch1, sch2, sch3, sch4, sch5, sch6])
    db.flush()

    # ── 3. SOP Executions ──────────────────────────────────────────
    ex1 = SopExecution(
        sop_id="iec60068_nb_-40_+85_5cycle",
        device_id="CH-01",
        operator="陳工",
        schedule_id=sch1.id,
        test_started_at=_dt(hours=2),
    )
    ex2 = SopExecution(
        sop_id="iec60068_nb_-25_+70_3cycle",
        device_id="CH-02",
        operator="林工",
        schedule_id=sch2.id,
        test_started_at=_dt(hours=4, minutes=26),
    )
    ex3 = SopExecution(
        sop_id="en50155_2017_ot3_high",
        device_id="CH-04",
        operator="陳工",
        test_started_at=_dt(days=7),
        test_ended_at=_dt(days=6),
    )
    db.add_all([ex1, ex2, ex3])
    db.flush()

    # ── 4. Device States ───────────────────────────────────────────
    def _sop_json(sop_id: str) -> str:
        data = dict(STANDARDS_AND_SOPS.get(sop_id, {}))
        data["sop_id"] = sop_id
        data["name"] = data.get("name", sop_id)
        return json.dumps(data, ensure_ascii=False)

    db.add_all(
        [
            DeviceState(
                device_id="CH-01",
                status="RUNNING",
                temperature=85.0,
                humidity=50.2,
                running_sop_id="iec60068_nb_-40_+85_5cycle",
                running_sop_name="Test Nb 漸進溫度循環：-40°C ↔ +85°C，2°C/min，5 循環",
                standard_id="iec60068_nb_-40_+85_5cycle",
                active_sop_json=_sop_json("iec60068_nb_-40_+85_5cycle"),
                sim_phase="dwell_high",
                sim_cycle=0,
                started_at=_dt(hours=2),
                dwell_high_start=_dt(minutes=24),
                completed_step_ids="[1, 2]",
                completed_steps=2,
                active_execution_id=ex1.id,
            ),
            DeviceState(
                device_id="CH-02",
                status="RUNNING",
                temperature=-25.0,
                humidity=48.5,
                running_sop_id="iec60068_nb_-25_+70_3cycle",
                running_sop_name="Test Nb 漸進溫度循環：-25°C ↔ +70°C，2°C/min，3 循環",
                standard_id="iec60068_nb_-25_+70_3cycle",
                active_sop_json=_sop_json("iec60068_nb_-25_+70_3cycle"),
                sim_phase="dwell_low",
                sim_cycle=0,
                started_at=_dt(hours=4, minutes=26),
                dwell_low_start=_dt(minutes=24),
                completed_step_ids="[1, 2, 3]",
                completed_steps=3,
                active_execution_id=ex2.id,
            ),
            DeviceState(device_id="CH-03", status="IDLE", temperature=25.0, humidity=55.0),
            DeviceState(device_id="CH-04", status="IDLE", temperature=25.0, humidity=55.0),
            DeviceState(device_id="CH-05", status="IDLE", temperature=25.0, humidity=55.0),
        ]
    )

    # ── 5. Device Data（波形正確對齊 sim_phase）────────────────────
    INTERVAL = 2  # minutes

    def _linspace(start: float, end: float, n: int) -> list:
        if n == 1:
            return [start]
        return [round(start + (end - start) * i / (n - 1), 1) for i in range(n)]

    def _dwell(temp: float, n: int, jitter: float = 0.3) -> list:
        return [round(temp + random.uniform(-jitter, jitter), 1) for _ in range(n)]

    ch01_temps = _linspace(25.0, -40.0, 17) + _linspace(-40.0, 85.0, 31) + _dwell(85.0, 12)
    ch02_temps = (
        _linspace(25.0, -25.0, 13)
        + _linspace(-25.0, 70.0, 24)
        + _dwell(70.0, 60)
        + _linspace(70.0, -25.0, 24)
        + _dwell(-25.0, 12)
    )

    records = []
    _ts_now = _now_utc_naive()
    for i, temp in enumerate(ch01_temps):
        records.append(
            DeviceData(
                device_id="CH-01",
                timestamp=_ts_now - datetime.timedelta(minutes=INTERVAL * (len(ch01_temps) - i)),
                temperature=temp,
                humidity=round(50.0 + random.uniform(-2.0, 2.0), 1),
            )
        )
    for i, temp in enumerate(ch02_temps):
        records.append(
            DeviceData(
                device_id="CH-02",
                timestamp=_ts_now - datetime.timedelta(minutes=INTERVAL * (len(ch02_temps) - i)),
                temperature=temp,
                humidity=round(52.0 + random.uniform(-2.0, 2.0), 1),
            )
        )
    db.add_all(records)

    # ── 6. DeviceBlockedPeriod（CH-03 維修中）─────────────────────
    db.add(
        DeviceBlockedPeriod(
            device_id="CH-03",
            start_time=_dt(days=2),
            end_time=_dt(days=-5),
            reason="冷凍壓縮機例行保養（每年一次）",
        )
    )

    # ── 7. Device Calibrations ─────────────────────────────────────
    db.add_all(
        [
            # 日期一律相對於現在。以前寫死成絕對日期，時間一走過去，本來標著「符合規範」
            # 的機台就自己變成紅色的校驗逾期——那不是設計出來的狀態，是放到過期的。
            # 現在這五台講的是一間有在管的實驗室：三台正常、一台快到期、一台逾期，而且
            # 逾期那台（CH-03）同時就在維修時段裡，逾期有原因、不是沒人理。
            DeviceCalibration(
                device_id="CH-01",
                calibration_date=_day(days=240),
                next_calibration_date=_day(days=-125),
                interval_days=365,
                result="pass",
                created_by="陳工",
                notes="溫度 ±0.3°C，濕度 ±1.5%RH，符合規範",
            ),
            DeviceCalibration(
                device_id="CH-02",
                calibration_date=_day(days=95),
                next_calibration_date=_day(days=-270),
                interval_days=365,
                result="pass",
                created_by="林工",
                notes="低溫精度 ±0.4°C，符合規範",
            ),
            DeviceCalibration(
                device_id="CH-03",
                calibration_date=_day(days=400),
                next_calibration_date=_day(days=35),
                interval_days=365,
                result="pass",
                created_by="陳工",
                notes="校驗合格；本次維修完成後一併安排複校，尚未執行",
            ),
            DeviceCalibration(
                device_id="CH-04",
                calibration_date=_day(days=345),
                next_calibration_date=_day(days=-20),
                interval_days=365,
                result="pass",
                created_by="王工",
                notes="溫濕度全範圍校驗通過；下次校驗已排入本月保養計畫",
            ),
            DeviceCalibration(
                device_id="CH-05",
                calibration_date=_day(days=150),
                next_calibration_date=_day(days=-215),
                interval_days=365,
                result="pass",
                created_by="林工",
                notes="濕度感測器更換後重新校驗，溫濕度均符合規範",
            ),
        ]
    )

    # ── 8. Device Maintenances ─────────────────────────────────────
    db.add_all(
        [
            DeviceMaintenance(
                device_id="CH-03",
                maintenance_date=_dt(days=2),
                maintenance_type=MaintenanceType.PREVENTIVE,
                description="冷凍壓縮機冷媒補充、過濾器更換、電氣連接件點檢",
                performed_by="廠商技師（鑫泰制冷）",
                next_maintenance_date=_dt(days=-363),
            ),
            DeviceMaintenance(
                device_id="CH-01",
                maintenance_date=_dt(days=60),
                maintenance_type=MaintenanceType.INSPECTION,
                description="例行清潔，加熱管目視檢查，溫度均勻性確認",
                performed_by="陳工",
                next_maintenance_date=_dt(days=-305),
            ),
            DeviceMaintenance(
                device_id="CH-02",
                maintenance_date=_dt(days=25),
                maintenance_type=MaintenanceType.CORRECTIVE,
                description="溫控板更換（原廠備料），更換後重新校驗確認",
                performed_by="廠商技師（安捷環境）",
            ),
        ]
    )

    # ── 9. Fixture Loans ───────────────────────────────────────────
    # 設計重點：展示新版 FixturePage 功能
    #   • f1、f3 各有 2 筆 active loans → 點擊借出數展開子列可見多筆
    #   • 只留 f3（黃工）一筆逾期 → 子列紅字高亮。它借在 CH-03，而 CH-03 正好在維修
    #     時段，逾期有說得出口的原因。以前刻意留三筆，紅色的「逾期未還 3」擺在畫面
    #     最上面，看起來不像系統抓得到，像沒人在追。
    #   • status=damaged/lost → 記錄 tab「損壞／遺失」sub-tab
    db.add_all(
        [
            # ── f1 (M.2 2280)：2 筆 active，點擊展開見兩筆 ──────────────
            FixtureLoan(
                fixture_id=f1.id,
                borrower_name="陳工",
                device_id="CH-01",
                project_name="PRJ-2025-087",
                quantity=1,
                loan_date=_dt(hours=2),
                due_date=_dt(hours=-10),
                status="loaned",
                schedule_id=sch1.id,
            ),
            FixtureLoan(
                fixture_id=f1.id,
                borrower_name="王工",
                device_id="CH-03",
                project_name="PRJ-2026-001",
                quantity=1,
                loan_date=_dt(days=3),
                due_date=_dt(days=-7),
                status="loaned",
            ),
            # ── f2 (PCIe x4)：1 筆 active ───────────────────────────────
            FixtureLoan(
                fixture_id=f2.id,
                borrower_name="林工",
                device_id="CH-02",
                project_name="PRJ-2025-091",
                quantity=1,
                loan_date=_dt(hours=3),
                due_date=_dt(hours=-8),
                status="loaned",
                schedule_id=sch2.id,
            ),
            # ── f3 (USB-A)：2 筆 active，其中 1 筆逾期 ──────────────────
            FixtureLoan(
                fixture_id=f3.id,
                borrower_name="張工",
                project_name="PRJ-2026-003",
                quantity=2,
                loan_date=_dt(days=10),
                due_date=_dt(days=-14),
                status="loaned",
            ),
            FixtureLoan(  # ← 逾期 5 天
                fixture_id=f3.id,
                borrower_name="黃工",
                device_id="CH-03",
                project_name="PRJ-2026-004",
                quantity=1,
                loan_date=_dt(days=20),
                due_date=_dt(days=5),
                status="loaned",
            ),
            # ── f4 (USB-C)：1 筆借出中，還沒到期 ────────────────────────
            FixtureLoan(
                fixture_id=f4.id,
                borrower_name="張工",
                project_name="維修備料",
                quantity=1,
                loan_date=_dt(days=30),
                due_date=_dt(days=-6),
                status="loaned",
            ),
            # ── f5 (RJ45)：1 筆 reserved（sch3 已確認預約）────────────
            FixtureLoan(
                fixture_id=f5.id,
                borrower_name="王工",
                device_id="CH-04",
                project_name="PRJ-2025-095",
                quantity=2,
                due_date=_dt(hours=-40),
                status="reserved",
                schedule_id=sch3.id,
            ),
            # ── f5 (RJ45)：已歸還（歷史紀錄）───────────────────────────
            FixtureLoan(
                fixture_id=f5.id,
                borrower_name="陳工",
                device_id="CH-04",
                project_name="PRJ-2025-072",
                quantity=2,
                loan_date=_dt(days=7),
                due_date=_dt(days=6),
                return_date=_dt(days=6),
                status="returned",
                return_condition="normal",
                schedule_id=sch5.id,
            ),
            # ── f6 (MXM)：1 筆借出中，還沒到期 ──────────────────────────
            FixtureLoan(
                fixture_id=f6.id,
                borrower_name="林工",
                quantity=1,
                loan_date=_dt(days=30),
                due_date=_dt(days=-11),
                status="loaned",
            ),
            # ── 損壞紀錄（記錄 tab → 損壞／遺失 sub-tab）────────────────
            FixtureLoan(
                fixture_id=f3.id,
                borrower_name="李工",
                device_id="CH-04",
                project_name="PRJ-2025-099",
                quantity=1,
                loan_date=_dt(days=60),
                due_date=_dt(days=30),
                return_date=_dt(days=2),
                status="damaged",
                keeper_note="接頭折損，無法使用，已通報汰除",
            ),
            # ── 遺失紀錄（記錄 tab → 損壞／遺失 sub-tab）────────────────
            FixtureLoan(
                fixture_id=f4.id,
                borrower_name="吳工",
                device_id="CH-05",
                project_name="PRJ-2025-088",
                quantity=1,
                loan_date=_dt(days=45),
                due_date=_dt(days=15),
                return_date=_dt(days=5),
                status="lost",
                keeper_note="季度盤點後確認遺失，已開具遺失報告",
            ),
        ]
    )

    # ── 10. Schedule Fixtures（排程↔治具預約中間表）──────────────────
    db.add_all([
        ScheduleFixture(schedule_id=sch1.id, fixture_id=f1.id, quantity=1),
        ScheduleFixture(schedule_id=sch2.id, fixture_id=f2.id, quantity=1),
        ScheduleFixture(schedule_id=sch3.id, fixture_id=f5.id, quantity=2),
        ScheduleFixture(schedule_id=sch5.id, fixture_id=f5.id, quantity=2),
    ])

    # ── 11. Fixture Inventory Logs（記錄 tab → 盤點紀錄 sub-tab）──
    db.add_all(
        [
            FixtureInventoryLog(
                fixture_id=f1.id,
                previous_quantity=4,
                counted_quantity=4,
                difference=0,
                counted_by="王管",
            ),
            FixtureInventoryLog(
                fixture_id=f2.id,
                previous_quantity=2,
                counted_quantity=1,
                difference=-1,
                counted_by="王管",
            ),
            FixtureInventoryLog(
                fixture_id=f3.id,
                previous_quantity=6,
                counted_quantity=5,
                difference=-1,
                counted_by="李管",
            ),
            FixtureInventoryLog(
                fixture_id=f5.id,
                previous_quantity=5,
                counted_quantity=5,
                difference=0,
                counted_by="李管",
            ),
        ]
    )

    # ── 12. Error Logs ─────────────────────────────────────────────
    db.add_all(
        [
            ErrorLog(
                device_id="CH-03",
                error_type="sensor_fault",
                sop_id="iec60068_db_25_55_6cycle",
                sop_name="濕熱循環 Test Db",
                temperature=42.3,
                humidity=91.2,
                note="PT100 溫度感測器斷路，測試中止，待廠商更換",
                completed_steps=3,
                total_steps=8,
                created_at=_dt(days=3),
            ),
            ErrorLog(
                device_id="CH-05",
                error_type="humidity_out_of_range",
                temperature=25.1,
                humidity=32.4,
                note="加濕器水位不足，濕度低於下限 40%RH，補水後恢復正常",
                created_at=_dt(days=8),
            ),
        ]
    )

    # ── 13. Purchase Orders（記錄 tab → 採購清單區塊）──────────────
    db.add_all(
        [
            PurchaseOrder(
                fixture_id=f4.id,
                quantity=3,
                vendor="Samtec Taiwan",
                unit_price=2200.0,
                total_price=6600.0,
                status="pending",
                note="補庫存，USB-C Gen2 治具因損耗造成缺貨",
            ),
            PurchaseOrder(
                fixture_id=f3.id,
                quantity=2,
                vendor="通用電子材料",
                unit_price=450.0,
                total_price=900.0,
                status="pending",
                note="USB-A 治具損壞後補充，已核准採購中，待到貨",
            ),
        ]
    )

    db.commit()

print("✅ Demo 資料寫入完成！")
