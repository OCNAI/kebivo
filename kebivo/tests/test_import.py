"""Importing existing reports keeps their dates and never notifies anyone."""

import hashlib
import json
from collections import Counter
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest
from alembic import command
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import func, select, text
from sqlalchemy.exc import IntegrityError

from kebivo.cli import main
from kebivo.feedback.groups import check_integrity
from kebivo.importer import ImportFailed, run_import
from kebivo.models import (
    AuditEvent,
    Base,
    Delivery,
    FeedbackEvent,
    FeedbackGroup,
    FeedbackGroupHistory,
    FeedbackGroupMember,
    ProcessingJob,
    RoutingMatch,
    Tag,
)
from kebivo.tests.test_db import _alembic_config
from kebivo.tests.test_feedback_submission import post
from kebivo.tests.test_feedback_submission import setup as _setup
from kebivo.tests.test_group_follow_up import _resolve
from kebivo.tests.test_projects import write_headers
from kebivo.tests.test_tokens import create_project

NOW = datetime.now(UTC)


def setup(tmp_path: Path) -> tuple[TestClient, FastAPI, dict[str, Any], str]:
    command.upgrade(_alembic_config(tmp_path / "feedback.db"), "head")
    client, app, project, token = _setup(tmp_path)
    _exact(client, project["id"])
    return client, app, project, token


def _exact(client: TestClient, project_id: str) -> None:
    response = client.patch(
        f"/api/v1/projects/{project_id}",
        json={"settings": {"deduplication": {"mode": "exact"}}},
        headers=write_headers(client),
    )
    assert response.is_success


def _lines(*rows: dict[str, Any]) -> list[bytes]:
    return [json.dumps(row).encode() for row in rows]


def _import(app: FastAPI, project: str, lines: list[bytes], **kwargs: Any) -> Any:
    cutoff = kwargs.pop("cutoff", NOW - timedelta(days=180))
    with app.state.session_factory() as db:
        return run_import(db, project, lines, cutoff, dry_run=kwargs.pop("dry_run", False))


def _table_counts(app: FastAPI) -> dict[str, int]:
    with app.state.session_factory() as db:
        return {
            table.name: int(db.scalar(select(func.count()).select_from(table)) or 0)
            for table in Base.metadata.sorted_tables
        }


def _groups(app: FastAPI, project_id: str) -> Counter[tuple[str, int]]:
    with app.state.session_factory() as db:
        rows = db.execute(
            select(FeedbackEvent.question, FeedbackGroup.occurrence_count)
            .join(FeedbackGroup, FeedbackGroup.representative_event_id == FeedbackEvent.id)
            .where(FeedbackGroup.project_id == project_id)
        ).all()
    return Counter((question, count) for question, count in rows)


def _aware(value: datetime) -> datetime:
    return value if value.tzinfo else value.replace(tzinfo=UTC)


def test_export_then_import_reproduces_groups_counts_and_dates(tmp_path: Path) -> None:
    client, app, source, token = setup(tmp_path)
    for question in ["Where is my refund?"] * 3 + ["Do you ship to Norway?"] * 2 + ["Hi?"]:
        assert post(
            client, token, {"event_type": "knowledge_gap", "question": question, "tags": ["web"]}
        ).is_success
    with app.state.session_factory() as db:
        # A merged group is not an exact group: the export's group id keeps it together.
        merged = db.scalars(
            select(FeedbackGroupMember)
            .join(FeedbackEvent, FeedbackEvent.id == FeedbackGroupMember.event_id)
            .where(FeedbackEvent.question == "Hi?")
        ).one()
        refunds = db.scalar(
            select(FeedbackGroup.id)
            .join(FeedbackEvent, FeedbackEvent.id == FeedbackGroup.representative_event_id)
            .where(FeedbackEvent.question == "Where is my refund?")
        )
        assert refunds is not None
        old_group = db.get(FeedbackGroup, merged.group_id)
        assert old_group is not None
        merged.group_id, merged.match_method = refunds, "manual_merge"
        db.flush()
        db.delete(old_group)
        group = db.get(FeedbackGroup, refunds)
        assert group is not None
        group.occurrence_count = 4
        hello = db.get(FeedbackEvent, merged.event_id)
        assert hello is not None
        group.last_seen_at = hello.created_at
        db.commit()
    with app.state.session_factory() as db:
        norway = db.scalar(
            select(FeedbackGroup.id)
            .join(FeedbackEvent, FeedbackEvent.id == FeedbackGroup.representative_event_id)
            .where(FeedbackEvent.question == "Do you ship to Norway?")
        )
    assert norway is not None
    merged_preview = _import(
        app,
        source["id"],
        _lines({"question": "Hi?"}, {"question": "Where is my refund?"}),
        dry_run=True,
    )
    assert (merged_preview.reports, merged_preview.groups, merged_preview.new_groups) == (2, 1, 0)
    _resolve(client, norway)
    export = client.get(f"/api/v1/admin/projects/{source['id']}/export")
    assert export.status_code == 200
    target = create_project(client, "beta")
    before = _table_counts(app)

    summary = _import(app, "beta", export.content.splitlines())

    assert (summary.reports, summary.groups, summary.new_groups, summary.invalid) == (6, 2, 2, [])
    assert _groups(app, target["id"]) == _groups(app, source["id"])
    after = _table_counts(app)
    for table in ("processing_jobs", "routing_matches", "deliveries", "delivery_attempts"):
        assert after[table] == before[table]
    with app.state.session_factory() as db:
        assert check_integrity(db) == []
        source_times = sorted(
            _aware(row)
            for row in db.scalars(
                select(FeedbackEvent.created_at).where(FeedbackEvent.project_id == source["id"])
            )
        )
        imported = db.scalars(
            select(FeedbackEvent).where(FeedbackEvent.project_id == target["id"])
        ).all()
        assert sorted(_aware(event.created_at) for event in imported) == source_times
        assert {event.submitted_via for event in imported} == {"import"}
        assert {event.processing_status for event in imported} == {"completed"}
        members = db.scalars(
            select(FeedbackGroupMember).where(
                FeedbackGroupMember.event_id.in_([event.id for event in imported])
            )
        ).all()
        created = {event.id: _aware(event.created_at) for event in imported}
        assert all(_aware(member.added_at) == created[member.event_id] for member in members)
        audit = db.scalars(select(AuditEvent).where(AuditEvent.action == "project.imported")).one()
        assert audit.subject_id == target["id"]
        assert json.loads(audit.details_json)["reports"] == 6
    with app.state.session_factory() as db:
        resolved = db.scalars(
            select(FeedbackGroup).where(
                FeedbackGroup.project_id == target["id"], FeedbackGroup.status == "resolved"
            )
        ).one()
        assert resolved.occurrence_count == 2 and resolved.resolved_at is not None
        assert (
            db.scalar(
                select(FeedbackGroupHistory.from_status).where(
                    FeedbackGroupHistory.group_id == resolved.id,
                    FeedbackGroupHistory.to_status == "resolved",
                )
            )
            == "open"
        )
    # Imports are not the app reporting.
    assert client.get(f"/api/v1/projects/{target['id']}").json()["last_real_report_at"] is None
    assert client.get(f"/api/v1/projects/{target['id']}/first-report").json()["count"] == 0
    page = client.get("/api/v1/admin/groups", params={"project_id": target["id"]}).json()
    assert len(page["items"]) == 2
    assert {item["occurrence_count"] for item in page["items"]} == {4, 2}
    app.state.engine.dispose()


def test_import_keeps_occurred_at_and_skips_old_rows(tmp_path: Path) -> None:
    _, app, project, _ = setup(tmp_path)
    week = (NOW - timedelta(days=7)).replace(microsecond=0)
    lines = _lines(
        {"question": "Can I pay by invoice?", "occurred_at": week.isoformat()},
        {"question": "can I pay  by invoice?", "occurred_at": "2026-12-20T09:30:00+01:00"},
        {"question": "Can I pay by invoice?"},
        {"question": "Ancient", "occurred_at": (NOW - timedelta(days=400)).isoformat()},
    )

    summary = _import(app, project["id"], lines)

    assert (summary.reports, summary.groups, summary.skipped_retention) == (3, 1, 1)
    with app.state.session_factory() as db:
        group = db.scalars(select(FeedbackGroup)).one()
        assert group.occurrence_count == 3
        assert _aware(group.first_seen_at) == week
        assert NOW - timedelta(minutes=1) < _aware(group.last_seen_at) <= datetime.now(UTC)
        assert _aware(group.created_at) == week
        assert db.scalar(select(func.count()).select_from(ProcessingJob)) == 0
        assert db.scalar(select(func.count()).where(FeedbackEvent.question == "Ancient")) == 0
        assert check_integrity(db) == []


def test_import_never_reopens_a_group_resolved_after_the_report(tmp_path: Path) -> None:
    client, app, project, token = setup(tmp_path)
    response = post(client, token, {"event_type": "knowledge_gap", "question": "Reset 2FA?"})
    event_id = response.json()["event_id"]
    group_id = client.get(f"/api/v1/admin/feedback/{event_id}").json()["group"]["id"]
    _resolve(client, group_id)
    earlier = (NOW - timedelta(days=3)).isoformat()

    summary = _import(
        app, project["id"], _lines({"question": "Reset 2FA?", "occurred_at": earlier})
    )

    assert (summary.new_groups, summary.reopened) == (0, 0)
    with app.state.session_factory() as db:
        group = db.get(FeedbackGroup, group_id)
        assert group is not None
        assert (group.status, group.occurrence_count) == ("resolved", 2)
        assert group.resolved_at is not None
        # Resolved ten days ago: a report from three days ago is a real repeat.
        group.resolved_at = group.status_changed_at = NOW - timedelta(days=10)
        db.commit()

    # The same line again would be skipped as already imported; this is a later report.
    later = (NOW - timedelta(days=2)).isoformat()

    summary = _import(app, project["id"], _lines({"question": "Reset 2FA?", "occurred_at": later}))

    assert summary.reopened == 1
    with app.state.session_factory() as db:
        group = db.get(FeedbackGroup, group_id)
        assert group is not None
        assert (group.status, group.resolved_at, group.occurrence_count) == ("open", None, 3)
        reopen = db.scalars(
            select(FeedbackGroupHistory).where(
                FeedbackGroupHistory.group_id == group_id,
                FeedbackGroupHistory.to_status == "open",
            )
        ).one()
        # Dated to the report, so this week's digest does not count it as reopened.
        assert _aware(reopen.created_at) == datetime.fromisoformat(later)
        assert db.scalar(select(func.count()).select_from(Delivery)) == 0
        assert db.scalar(select(func.count()).select_from(RoutingMatch)) == 0
        assert check_integrity(db) == []


def test_imports_are_not_the_app_reporting(tmp_path: Path) -> None:
    client, app, project, token = setup(tmp_path)
    earlier = (NOW - timedelta(days=3)).isoformat()
    _import(app, project["id"], _lines({"question": "Reset 2FA?", "occurred_at": earlier}))
    group_id = client.get("/api/v1/admin/groups", params={"project_id": project["id"]}).json()[
        "items"
    ][0]["id"]
    _resolve(client, group_id)
    path = f"/api/v1/admin/groups/{group_id}"
    resolved = {"project_id": project["id"], "status": "resolved"}

    def since_resolved() -> tuple[int, int]:
        rows = client.get("/api/v1/admin/groups", params=resolved).json()["items"]
        return (
            client.get(path).json()["reports_since_resolved"],
            {row["id"]: row["reports_since_resolved"] for row in rows}[group_id],
        )

    # Undated, so it is stamped now: after the resolve.
    assert _import(app, project["id"], _lines({"question": "Change my email?"})).reports == 1
    assert since_resolved() == (0, 0)
    assert client.get("/api/v1/admin/star-prompt").json() == {"show": False}
    # Still the admin's own data, so sample data can step aside.
    assert client.get("/api/v1/admin/sample-data").json()["has_real_events"] is True

    assert post(
        client, token, {"event_type": "knowledge_gap", "question": "Delete my account?"}
    ).is_success
    assert since_resolved() == (1, 1)
    assert client.get("/api/v1/admin/star-prompt").json() == {"show": True}


def test_dry_run_writes_nothing(tmp_path: Path) -> None:
    client, app, project, token = setup(tmp_path)
    assert post(client, token, {"event_type": "knowledge_gap", "question": "Old one"}).is_success
    before = _table_counts(app)
    lines = _lines(
        *[{"question": "Where is my parcel?", "tags": ["new-tag"]}] * 3,
        {"question": "Old one"},
        {"question": "Old one"},
        {"question": "Single"},
    )

    summary = _import(app, project["id"], lines, dry_run=True)

    assert (summary.reports, summary.groups, summary.new_groups) == (6, 3, 2)
    assert summary.top == [(3, "Where is my parcel?"), (2, "Old one")]
    assert _table_counts(app) == before


def test_invalid_lines_are_reported_and_valid_lines_kept(tmp_path: Path) -> None:
    _, app, project, _ = setup(tmp_path)
    with app.state.session_factory() as db:
        db.add(
            Tag(project_id=project["id"], name="kebivo-test", slug="kebivo-test", is_default=True)
        )
        db.commit()
    tomorrow = (NOW + timedelta(days=1)).isoformat()
    lines = [
        b'{"question": "Fine", "tags": ["kebivo-test", "web"]}',
        b"not json",
        b"",
        b'{"previous_answer": "no question"}',
        b'{"question": "Typo", "questoin": "x"}',
        json.dumps({"question": "Later", "occurred_at": tomorrow}).encode(),
        b'{"question": "Too early", "occurred_at": "0001-01-01T00:00:00+05:00"}',
        b'{"question": "Too late", "occurred_at": "9999-12-31T23:59:59-05:00"}',
        b'{"question": "Fix", "event_type": "knowledge_correction", "correction": "Do X"}',
        b'{"question": "Also fine", "source_reference": "https://docs.example.test/a"}',
    ]

    summary = _import(app, "alpha", lines)

    assert summary.reports == 3
    assert [line for line, _ in summary.invalid] == [2, 4, 5, 6, 7, 8]
    assert "question" in dict(summary.invalid)[4]
    assert "future" in dict(summary.invalid)[6]
    assert dict(summary.invalid)[7] == dict(summary.invalid)[8] == "occurred_at out of range"
    with app.state.session_factory() as db:
        assert check_integrity(db) == []
        tags = db.execute(
            text(
                "SELECT t.slug FROM feedback_event_tags et JOIN tags t ON t.id = et.tag_id "
                "JOIN feedback_events e ON e.id = et.event_id WHERE e.question = 'Fine'"
            )
        ).scalars()
        assert set(tags) == {"web"}
    with pytest.raises(ImportFailed, match="No project"):
        _import(app, "missing", lines)


def test_historical_corrections_import_when_live_intake_is_disabled(tmp_path: Path) -> None:
    client, app, _, _ = setup(tmp_path)
    create_project(client, "closed")
    line = b'{"question": "Fix", "event_type": "knowledge_correction", "correction": "Do X"}'

    summary = _import(app, "closed", [line])

    assert (summary.reports, summary.invalid) == (1, [])
    with app.state.session_factory() as db:
        event = db.scalars(select(FeedbackEvent)).one()
        assert (event.event_type, event.correction, event.submitted_via) == (
            "knowledge_correction",
            "Do X",
            "import",
        )


def test_cli_import_prints_top_questions_and_dry_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _, app, project, _ = setup(tmp_path)
    url = str(app.state.engine.url)
    app.state.engine.dispose()
    path = tmp_path / "misses.jsonl"
    questions = ["How do I cancel?"] * 3 + ["Refund?"] * 2 + ["Hours?"]
    path.write_text("\n".join([json.dumps({"question": q}) for q in questions] + ["{bad"]))
    monkeypatch.setenv("DATABASE_URL", url)
    monkeypatch.setattr(
        "sys.argv", ["kebivo-admin", "import", "--project", "alpha", "--dry-run", str(path)]
    )

    main()

    out, err = capsys.readouterr()
    assert [row for row in err.splitlines() if row.startswith("line ")] == [
        "line 7: not valid JSON"
    ]
    assert "Would import 6 reports → 3 groups (3 new, 0 existing)." in out
    assert "     3  How do I cancel?\n     2  Refund?\n" in out
    assert out.endswith("Dry run: nothing was written.\n")
    monkeypatch.setattr("sys.argv", ["kebivo-admin", "import", "--project", "alpha", str(path)])

    main()

    assert "Imported 6 reports → 3 groups" in capsys.readouterr().out
    with app.state.session_factory() as db:
        assert db.scalar(select(func.count()).select_from(FeedbackEvent)) == 6
        assert db.scalar(select(func.count()).select_from(FeedbackGroup)) == 3
    del project


def test_migration_allows_import_and_keeps_search_triggers(tmp_path: Path) -> None:
    _, app, project, _ = setup(tmp_path)
    with app.state.engine.connect() as connection:
        names = set(
            connection.execute(
                text("SELECT name FROM sqlite_master WHERE type IN ('trigger','index')")
            ).scalars()
        )
    assert {"feedback_search_insert", "feedback_search_delete"} <= names
    assert "ix_feedback_group_members_group_added" in names
    _import(app, project["id"], _lines({"question": "Searchable import"}))
    with app.state.engine.connect() as connection:
        hits = connection.execute(
            text("SELECT count(*) FROM feedback_search WHERE feedback_search MATCH 'searchable'")
        ).scalar()
        assert hits == 1
    app.state.engine.dispose()
    with pytest.raises(Exception, match="Delete imported reports"):
        command.downgrade(_alembic_config(tmp_path / "feedback.db"), "0019_weekly_digest")
    with app.state.session_factory() as db:
        db.execute(text("UPDATE feedback_events SET submitted_via='rest'"))
        db.commit()
    app.state.engine.dispose()
    command.downgrade(_alembic_config(tmp_path / "feedback.db"), "0019_weekly_digest")
    with app.state.session_factory() as db, pytest.raises(IntegrityError):
        db.execute(text("UPDATE feedback_events SET submitted_via='import'"))
    app.state.engine.dispose()


def _cli(monkeypatch: pytest.MonkeyPatch, path: Path, *flags: str) -> None:
    monkeypatch.setattr(
        "sys.argv", ["kebivo-admin", "import", "--project", "alpha", *flags, str(path)]
    )
    main()


def test_importing_the_same_file_again_writes_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    client, app, _, _ = setup(tmp_path)
    url = str(app.state.engine.url)
    app.state.engine.dispose()
    monkeypatch.setenv("DATABASE_URL", url)
    path = tmp_path / "misses.jsonl"
    # Undated lines can't be matched one by one, so only the file hash stops a re-run.
    path.write_text('{"question": "Hours?"}\n{"question": "Refund?"}\n')
    _cli(monkeypatch, path)
    assert "Imported 2 reports" in capsys.readouterr().out
    before = _table_counts(app)
    today = f"{datetime.now(UTC):%Y-%m-%d}"
    message = f"This file was already imported into alpha on {today}; nothing written.\n"

    for flags in [("--dry-run",), ()]:
        _cli(monkeypatch, path, *flags)
        assert capsys.readouterr().out == message
        assert _table_counts(app) == before

    with app.state.session_factory() as db:
        details = json.loads(
            db.scalars(
                select(AuditEvent.details_json).where(AuditEvent.action == "project.imported")
            ).one()
        )
    assert details["sha256"] == hashlib.sha256(path.read_bytes()).hexdigest()
    # Another project has its own imports.
    create_project(client, "beta")
    assert _import(app, "beta", path.read_bytes().splitlines(keepends=True)).reports == 2


def test_overlapping_file_imports_only_new_dated_lines(tmp_path: Path) -> None:
    _, app, project, _ = setup(tmp_path)
    day = (NOW - timedelta(days=5)).replace(microsecond=0)
    first = _lines(
        {"question": "Hours?", "occurred_at": day.isoformat(), "conversation_id": "c-1"},
        {"question": "Hours?", "occurred_at": (day + timedelta(hours=1)).isoformat()},
        {"question": "Refund?", "occurred_at": day.isoformat(), "conversation_id": "c-2"},
    )
    assert _import(app, project["id"], first).reports == 3
    second = [
        *first,
        # Same question and time, but another conversation: a different report.
        *_lines({"question": "hours", "occurred_at": day.isoformat(), "conversation_id": "c-3"}),
        *_lines({"question": "Shipping?", "occurred_at": (day + timedelta(days=1)).isoformat()}),
        *_lines({"question": "Hours?"}),
    ]

    preview = _import(app, project["id"], second, dry_run=True)
    summary = _import(app, project["id"], second)

    for result in (preview, summary):
        assert (result.reports, result.already_imported, result.undated) == (3, 3, 1)
        assert (result.earliest, result.latest) == (day, day + timedelta(days=1))
    assert _groups(app, project["id"]) == Counter(
        {("Hours?", 4): 1, ("Refund?", 1): 1, ("Shipping?", 1): 1}
    )
    # Nothing new: a successful no-op, not a failure.
    again = _import(
        app, project["id"], [*second[:-1], b'{"question": "Refund?", "occurred_at": "x"}']
    )
    assert (again.reports, again.already_imported, again.invalid_count) == (0, 5, 1)
    with app.state.session_factory() as db:
        assert check_integrity(db) == []


def test_longer_file_keeps_extra_copies_of_an_imported_line(tmp_path: Path) -> None:
    # Two people can ask the same thing at the same second with no conversation id.
    _, app, project, _ = setup(tmp_path)
    line = {"question": "Hours?", "occurred_at": (NOW - timedelta(days=5)).isoformat()}
    assert _import(app, project["id"], _lines(line, line)).reports == 2

    longer = _lines(line, line, line)
    preview = _import(app, project["id"], longer, dry_run=True)
    summary = _import(app, project["id"], longer)

    for result in (preview, summary):
        assert (result.reports, result.already_imported) == (1, 2)
    assert _groups(app, project["id"]) == Counter({("Hours?", 3): 1})


def test_dry_run_predicts_reopens(tmp_path: Path) -> None:
    client, app, project, token = setup(tmp_path)
    groups = []
    for question in ["Reset 2FA?", "Export?", "Untouched?"]:
        event_id = post(client, token, {"event_type": "knowledge_gap", "question": question})
        groups.append(
            client.get(f"/api/v1/admin/feedback/{event_id.json()['event_id']}").json()["group"][
                "id"
            ]
        )
        _resolve(client, groups[-1])
    with app.state.session_factory() as db:
        for group_id in groups:
            group = db.get(FeedbackGroup, group_id)
            assert group is not None
            group.resolved_at = group.status_changed_at = NOW - timedelta(days=10)
        db.commit()
    lines = _lines(
        {"question": "Reset 2FA?", "occurred_at": (NOW - timedelta(days=12)).isoformat()},
        {"question": "Reset 2FA?", "occurred_at": (NOW - timedelta(days=3)).isoformat()},
        {"question": "Reset 2FA?", "occurred_at": (NOW - timedelta(days=2)).isoformat()},
        {"question": "Export?"},
        {"question": "Untouched?", "occurred_at": (NOW - timedelta(days=11)).isoformat()},
    )

    preview = _import(app, project["id"], lines, dry_run=True)
    summary = _import(app, project["id"], lines)

    assert preview.reopened == summary.reopened == 2
    with app.state.session_factory() as db:
        statuses = [db.get(FeedbackGroup, group_id).status for group_id in groups]
    assert statuses == ["open", "open", "resolved"]


def test_cli_prints_undated_lines_date_range_and_invalid_count(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _, app, _, _ = setup(tmp_path)
    url = str(app.state.engine.url)
    app.state.engine.dispose()
    monkeypatch.setenv("DATABASE_URL", url)
    path = tmp_path / "misses.jsonl"
    first = (NOW - timedelta(days=40)).replace(hour=10)
    # Late evening west of UTC is already the next day in UTC.
    last = (NOW - timedelta(days=10)).replace(
        hour=23, minute=30, tzinfo=timezone(-timedelta(hours=2))
    )
    rows = [
        {"question": "Hours?", "occurred_at": first.isoformat()},
        {"question": "Hours?", "occurred_at": last.isoformat()},
        {"question": "Refund?"},
        {"question": "Refund?"},
    ]
    path.write_text("\n".join([json.dumps(row) for row in rows] + ["{bad"] * 25) + "\n")

    _cli(monkeypatch, path, "--dry-run")

    out, err = capsys.readouterr()
    assert len([row for row in err.splitlines() if row.startswith("line ")]) == 20
    assert "... and 5 more invalid lines" in err
    assert "2 lines had no occurred_at and would be dated now." in out
    span = f"{first:%Y-%m-%d} to {last.astimezone(UTC):%Y-%m-%d}"
    assert last.astimezone(UTC).date() > last.date()
    assert f"Dated reports range from {span}." in out
    assert "Skipped 25 invalid lines" in out
    with app.state.session_factory() as db:
        summary = run_import(db, "alpha", path.open("rb"), None, dry_run=True)
    assert (summary.invalid_count, len(summary.invalid), summary.undated) == (25, 20, 2)

    _cli(monkeypatch, path)

    assert "2 lines had no occurred_at and were dated now." in capsys.readouterr().out
