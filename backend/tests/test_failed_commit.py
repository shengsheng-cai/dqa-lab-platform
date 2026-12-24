"""
存檔送出失敗，那筆資料就不能進資料庫，也不能擋到下一筆（原因寫在 models._discard_unsent_writes）。

用真的檔案資料庫，另開一條連線讀著不放，讓送出真的失敗。
"""
import datetime
import sqlite3
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine, event, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import sessionmaker

from app import models, schedules
from app.models import Base, DeviceBlockedPeriod, configure_engine

START = datetime.datetime(2027, 1, 1, tzinfo=datetime.UTC)


@pytest.fixture()
def file_db(tmp_path, monkeypatch):
    """回傳 (資料庫路徑, Session)；連線池裡先放兩條連線，跟平常幾個人同時用一樣。"""
    path = tmp_path / "test.db"
    engine = create_engine(f"sqlite:///{path}", connect_args={"check_same_thread": False, "timeout": 0.1})
    configure_engine(engine)
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine)
    with Session() as first, Session() as second:
        first.execute(text("SELECT 1"))
        second.execute(text("SELECT 1"))
    monkeypatch.setattr(schedules, "SessionLocal", Session)
    yield path, Session
    engine.dispose()


def _add_blocked_period(reason: str) -> None:
    body = schedules.BlockedPeriodCreate(
        device_id="CH-01", start_time=START, end_time=START + datetime.timedelta(days=1), reason=reason,
    )
    schedules.create_blocked_period(body, actor=SimpleNamespace(user_id=None, role="admin"))


def test_failed_save_is_discarded_and_does_not_block_the_next(file_db):
    path, Session = file_db
    reader = sqlite3.connect(path)
    reader.execute("BEGIN")
    reader.execute("SELECT * FROM users").fetchall()
    with pytest.raises(OperationalError, match="database is locked"):
        _add_blocked_period("占住時新增")
    reader.close()

    for reason in ("放開後第一筆", "放開後第二筆"):
        _add_blocked_period(reason)

    with Session() as db:
        reasons = [row.reason for row in db.query(DeviceBlockedPeriod).order_by(DeviceBlockedPeriod.id)]
    assert reasons == ["放開後第一筆", "放開後第二筆"]


def test_app_engine_discards_unsent_writes():
    """上面那條測的是自己建的引擎，這裡確認正式用的那個也有掛上。"""
    assert event.contains(models.engine, "reset", models._discard_unsent_writes)
