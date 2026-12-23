"""Alembic 是 schema 的唯一權威——這裡驗證它真的蓋得住 model。

`init_db()` 只 `create_all`，那條路只服務全新的資料庫；既有資料庫補欄一律
`alembic upgrade head`。所以「migration 全跑完的資料庫」必須和 model 定義一致：
少一張表或少一欄，本地舊 DB 升級後一查就是 no such column，整個後端起不來。

這裡是真的把 migration 跑起來再對照，不是掃 migration 檔的字串——掃字串分不出
`upgrade()` 的 add_column 和 `downgrade()` 的 drop_column，也驗不到 migration 本身跑不跑得動。

外鍵的刪除行為（父列被刪時子列 SET NULL／CASCADE／擋下來）也一起比對：這個行為只寫在
建表語句裡，改了 model 卻沒寫 migration 的話，既有資料庫會安靜地維持舊行為。
"""

import json
import pathlib
import tempfile
from typing import NamedTuple
from unittest.mock import patch

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, inspect, text

from app.models import Base
from app.standards import STANDARDS_AND_SOPS


class MigratedSchema(NamedTuple):
    columns: dict[str, set[str]]
    # (表, 欄位) -> (指向的表, 刪除行為)
    foreign_keys: dict[tuple[str, str], tuple[str, str]]

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]


def _run_alembic(db_path: pathlib.Path, action, revision: str) -> str:
    """對暫存 SQLite 跑 migration（action 是 command.upgrade 或 downgrade），回傳它的網址。

    這裡是全套測試裡唯一用檔案型 SQLite 的地方：Alembic 要對一個真的能反覆連線的
    資料庫跑 DDL，conftest 那顆 in-memory 引擎進不去。指定 DB 位置也不能用 conftest
    的 `patched_session`——alembic/env.py 是自己 `from app.models import
    SQLALCHEMY_DATABASE_URL` 再塞進 `sqlalchemy.url`，所以要蓋的是那個常數。
    兩個保險一起下，任一條路被改掉都不會讓 migration 跑進開發用的 aicm.db。

    刻意不讀 alembic.ini：env.py 只要看到 config 有 ini 檔就會呼叫 `fileConfig()`，
    那會停用先前建立的 logger，害後面用 caplog 斷言的測試莫名其妙變紅。
    這裡需要的設定只有 script_location，直接給就好。
    """
    url = f"sqlite:///{db_path}"
    config = Config()
    config.set_main_option("script_location", str(BACKEND_DIR / "alembic"))
    with patch("app.models.SQLALCHEMY_DATABASE_URL", url), patch.dict(
        "os.environ", {"DATABASE_URL": url}
    ):
        action(config, revision)
    return url


def _schema_after_upgrade(db_path: pathlib.Path) -> MigratedSchema:
    """在全新的暫存 SQLite 上跑完整條 migration chain，回傳實際建出的表與欄位。"""
    engine = create_engine(_run_alembic(db_path, command.upgrade, "head"))
    try:
        inspector = inspect(engine)
        tables = inspector.get_table_names()
        columns = {
            table: {column["name"] for column in inspector.get_columns(table)}
            for table in tables
        }
        foreign_keys = {
            (table, ",".join(fk["constrained_columns"])): (
                fk["referred_table"],
                (fk.get("options") or {}).get("ondelete") or "NO ACTION",
            )
            for table in tables
            for fk in inspector.get_foreign_keys(table)
        }
        return MigratedSchema(columns=columns, foreign_keys=foreign_keys)
    finally:
        engine.dispose()


def _model_foreign_keys() -> dict[tuple[str, str], tuple[str, str]]:
    """model 宣告的外鍵與刪除行為，格式與 migration 跑出來的那份對齊。"""
    return {
        (name, ",".join(column.name for column in constraint.columns)): (
            constraint.referred_table.name,
            constraint.ondelete or "NO ACTION",
        )
        for name, table in Base.metadata.tables.items()
        for constraint in table.foreign_key_constraints
    }


@pytest.fixture(scope="module")
def migrated_schema() -> MigratedSchema:
    """整條 migration chain 跑完的樣子，一個模組只跑一次。"""
    with tempfile.TemporaryDirectory() as tmp_dir:
        return _schema_after_upgrade(pathlib.Path(tmp_dir) / "migrated.db")


def test_migrations_cover_every_model_table_and_column(migrated_schema):
    migrated = migrated_schema.columns

    missing_tables = sorted(set(Base.metadata.tables) - set(migrated))
    assert missing_tables == [], f"model 有表但 migration 沒建：{missing_tables}"

    missing_columns = {}
    for name, table in Base.metadata.tables.items():
        missing = {column.name for column in table.columns} - migrated.get(name, set())
        if missing:
            missing_columns[name] = sorted(missing)
    assert missing_columns == {}, f"model 有欄位但 migration 沒補：{missing_columns}"


def test_calibration_certificate_number_is_removed(migrated_schema):
    assert "certificate_number" not in migrated_schema.columns["device_calibrations"]


def test_migrations_match_model_foreign_key_delete_behaviour(migrated_schema):
    """外鍵指到哪張表、父列被刪時怎麼辦，migration 要和 model 說的一樣。"""
    assert migrated_schema.foreign_keys == _model_foreign_keys()


COLD = "iec60068_ab_-40_16h"  # 單溫，五步全自動
CYCLE = "iec60068_nb_-40_+85_5cycle"  # 雙溫五循環，六步全自動
BY_HAND = "iec60068_ad_-25_48h"  # 五步全部人工勾


@pytest.mark.parametrize("status, sop_id, phase, cycle, half, expected", [
    ("RUNNING", COLD, "ramp_to_low", 0, False, [1]),
    ("PAUSED", COLD, "dwell_high", 0, True, [1, 2, 3]),
    ("RUNNING", COLD, "stabilize", 0, False, [1, 2, 3, 4, 5]),
    ("RUNNING", CYCLE, "dwell_low", 0, False, [1, 2, 3]),
    ("RUNNING", CYCLE, "ramp_to_high", 3, False, [1, 2, 3, 4]),
    ("RUNNING", BY_HAND, "dwell_high", 0, True, []),
    ("FINISHING", COLD, "ramp_to_ambient", 0, False, None),
    ("IDLE", None, "idle", 0, False, None),
])
def test_step_ids_are_filled_in_for_tests_already_running(
    tmp_path, status, sop_id, phase, cycle, half, expected,
):
    """升級當下正在跑的測試，要接著目前的進度，不能變成一步都沒做。"""
    db_path = tmp_path / "running.db"
    engine = create_engine(_run_alembic(db_path, command.upgrade, "c4a9e21d7f63"))
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO device_states (device_id, status, temperature, humidity, "
                    "updated_at, completed_steps, active_sop_json, sim_phase, sim_cycle, "
                    "dwell_half_fired) VALUES ('CH-01', :status, 25, 55, '2026-12-24', 0, "
                    ":sop, :phase, :cycle, :half)"
                ),
                {
                    "status": status, "phase": phase, "cycle": cycle, "half": half,
                    "sop": json.dumps(STANDARDS_AND_SOPS[sop_id]) if sop_id else None,
                },
            )
        _run_alembic(db_path, command.upgrade, "head")
        with engine.connect() as connection:
            ids, count, manual = connection.execute(text(
                "SELECT completed_step_ids, completed_steps, manual_mode FROM device_states"
            )).one()
    finally:
        engine.dispose()

    assert (json.loads(ids) if ids else None) == expected
    assert count == len(expected or [])
    assert not manual


def test_step_columns_can_be_rolled_back(tmp_path):
    db_path = tmp_path / "rollback.db"
    _run_alembic(db_path, command.upgrade, "head")
    engine = create_engine(_run_alembic(db_path, command.downgrade, "c4a9e21d7f63"))
    try:
        columns = {c["name"] for c in inspect(engine).get_columns("device_states")}
    finally:
        engine.dispose()
    assert not {"completed_step_ids", "manual_mode"} & columns
    assert "completed_steps" in columns
