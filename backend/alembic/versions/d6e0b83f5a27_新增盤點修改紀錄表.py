"""新增盤點修改紀錄表

Revision ID: d6e0b83f5a27
Revises: 9e3b6d1c4a75
Create Date: 2026-12-26

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = "d6e0b83f5a27"
down_revision: Union[str, Sequence[str], None] = "9e3b6d1c4a75"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "fixture_inventory_log_edits",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("log_id", sa.Integer(), nullable=False),
        sa.Column("old_quantity", sa.Integer(), nullable=False),
        sa.Column("new_quantity", sa.Integer(), nullable=False),
        sa.Column("reason", sa.Text(), nullable=False),
        sa.Column("edited_by", sa.String(), nullable=True),
        sa.Column("edited_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["log_id"], ["fixture_inventory_logs.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "ix_fixture_inventory_log_edits_id", "fixture_inventory_log_edits", ["id"], unique=False
    )
    op.create_index(
        "ix_fixture_inventory_log_edits_log_id",
        "fixture_inventory_log_edits",
        ["log_id"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index("ix_fixture_inventory_log_edits_log_id", table_name="fixture_inventory_log_edits")
    op.drop_index("ix_fixture_inventory_log_edits_id", table_name="fixture_inventory_log_edits")
    op.drop_table("fixture_inventory_log_edits")
