"""device_states 加已完成的步驟編號與手動模式

Revision ID: 9e3b6d1c4a75
Revises: c4a9e21d7f63
Create Date: 2026-12-24

"""
import json
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = "9e3b6d1c4a75"
down_revision: Union[str, Sequence[str], None] = "c4a9e21d7f63"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _steps_done_so_far(
    sop_json: str | None, phase: str | None, cycle: int | None, dwell_half_fired: bool,
) -> list[int]:
    """升級當下正在跑的測試，從目前走到哪回推哪些自動步驟已經做過。

    以前這份紀錄只在瀏覽器裡，資料庫沒有，只能回推；升級之後由後端邊跑邊記，不再需要這段。
    規則與升級前的畫面相同：做完一圈以上，高低溫停留都算做過。
    """
    if not sop_json or not phase or phase == "idle":
        return []
    try:
        sop = json.loads(sop_json)
        steps = sop.get("steps") or []
        total_cycles = sop.get("cycles") or 1
    except (ValueError, AttributeError):
        return []

    cycle = cycle or 0
    curve_finished = phase in ("ramp_to_ambient", "stabilize")
    high_dwell_done = curve_finished or cycle >= 1 or phase in ("ramp_to_low2", "dwell_low")

    reached = {"first_ramp"}
    if high_dwell_done or phase == "dwell_high":
        reached.add("first_dwell")
    if cycle >= 1 or phase == "dwell_low":
        reached.add("second_dwell")
    if high_dwell_done or dwell_half_fired:
        reached.add("dwell_half")
    if cycle * 2 >= total_cycles:
        reached.add("cycle_half")
    if curve_finished:
        reached.add("complete")
    return [step["step_id"] for step in steps if step.get("auto_trigger") in reached]


def upgrade() -> None:
    op.add_column(
        "device_states", sa.Column("completed_step_ids", sa.Text(), nullable=True)
    )
    op.add_column(
        "device_states",
        sa.Column("manual_mode", sa.Boolean(), server_default=sa.false(), nullable=False),
    )

    connection = op.get_bind()
    running = connection.execute(sa.text(
        "SELECT device_id, active_sop_json, sim_phase, sim_cycle, dwell_half_fired "
        "FROM device_states WHERE status IN ('RUNNING', 'PAUSED')"
    )).all()
    for row in running:
        done = _steps_done_so_far(
            row.active_sop_json, row.sim_phase, row.sim_cycle, bool(row.dwell_half_fired),
        )
        connection.execute(
            sa.text(
                "UPDATE device_states SET completed_step_ids = :ids, completed_steps = :count "
                "WHERE device_id = :device_id"
            ),
            {"ids": json.dumps(done), "count": len(done), "device_id": row.device_id},
        )


def downgrade() -> None:
    with op.batch_alter_table("device_states") as batch_op:
        batch_op.drop_column("manual_mode")
        batch_op.drop_column("completed_step_ids")
