"""Allow imported reports and index each group's newest member."""

import re

import sqlalchemy as sa
from alembic import op

revision = "0020_import_reports"
down_revision = "0019_weekly_digest"
branch_labels = None
depends_on = None

OLD_CHECK = "CHECK (submitted_via IN ('rest','mcp'))"
NEW_CHECK = "CHECK (submitted_via IN ('rest','mcp','import'))"
MEMBER_INDEX = (
    "CREATE INDEX ix_feedback_group_members_group_added "
    "ON feedback_group_members (group_id, added_at, event_id)"
)


def _rebuild_events(old: str, new: str) -> None:
    bind = op.get_bind()
    table_sql = bind.exec_driver_sql(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='feedback_events'"
    ).scalar_one()
    header = re.compile(r'^CREATE TABLE ("?)feedback_events\1 \(')
    if table_sql.count(old) != 1 or not header.match(table_sql):
        raise RuntimeError("feedback_events has an unexpected submitted_via constraint")
    # Indexes and the search triggers go with the old table; recreate them as they were.
    extras = (
        bind.exec_driver_sql(
            "SELECT sql FROM sqlite_master WHERE tbl_name='feedback_events' "
            "AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type, name"
        )
        .scalars()
        .all()
    )
    # migrations/env.py runs every migration in one transaction with foreign keys off.
    bind.exec_driver_sql("DROP TABLE IF EXISTS _new_feedback_events")
    # Renaming the old table would rewrite other tables' foreign keys to it.
    bind.exec_driver_sql(
        header.sub("CREATE TABLE _new_feedback_events (", table_sql.replace(old, new), count=1)
    )
    bind.exec_driver_sql("INSERT INTO _new_feedback_events SELECT * FROM feedback_events")
    bind.exec_driver_sql("DROP TABLE feedback_events")
    bind.exec_driver_sql("ALTER TABLE _new_feedback_events RENAME TO feedback_events")
    for statement in extras:
        bind.exec_driver_sql(statement)
    broken = bind.exec_driver_sql("PRAGMA foreign_key_check").first()
    if broken:
        raise RuntimeError(
            f"Import migration found a {broken[0]} row (rowid {broken[1]}) "
            f"that points to a missing {broken[2]} row; fix or delete it, then retry"
        )


def upgrade() -> None:
    _rebuild_events(OLD_CHECK, NEW_CHECK)
    op.get_bind().exec_driver_sql(MEMBER_INDEX)


def downgrade() -> None:
    bind = op.get_bind()
    if bind.execute(
        sa.text("SELECT 1 FROM feedback_events WHERE submitted_via='import' LIMIT 1")
    ).first():
        raise RuntimeError("Delete imported reports before downgrading")
    bind.exec_driver_sql("DROP INDEX ix_feedback_group_members_group_added")
    _rebuild_events(NEW_CHECK, OLD_CHECK)
