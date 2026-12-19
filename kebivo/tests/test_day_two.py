"""Day two: features that read history still work after retention has removed old rows."""

from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from fastapi import FastAPI
from sqlalchemy import ColumnClause, DateTime, func, literal_column, select

from kebivo import digest, retention
from kebivo.models import (
    AuditEvent,
    Base,
    Delivery,
    DeliveryAttempt,
    Destination,
    FeedbackEvent,
    FeedbackEventTag,
    FeedbackGroup,
    FeedbackGroupHistory,
    FeedbackGroupMember,
    FeedbackGroupNote,
    ProcessingJob,
    RoutingMatch,
    RoutingRule,
    RoutingRuleDestination,
)
from kebivo.tests.test_feedback_submission import post, setup
from kebivo.tests.test_group_follow_up import QUESTION, _group, _resolve
from kebivo.tests.test_projects import write_headers
from kebivo.tests.test_reworded_return import setup as migrated_setup
from kebivo.worker.runner import Worker

OTHER = {"event_type": "knowledge_gap", "question": "Is there a student discount?"}
HISTORY = (
    AuditEvent,
    Delivery,
    DeliveryAttempt,
    FeedbackEvent,
    FeedbackEventTag,
    FeedbackGroup,
    FeedbackGroupHistory,
    FeedbackGroupMember,
    FeedbackGroupNote,
    ProcessingJob,
    RoutingMatch,
)


def _age(app: FastAPI, days: int) -> None:
    """Move every timestamp in the install's history back, as if it was written days ago."""
    with app.state.session_factory() as db:
        for model in HISTORY:
            table = Base.metadata.tables[model.__tablename__]
            columns = [column for column in table.columns if isinstance(column.type, DateTime)]
            rowid: ColumnClause[int] = literal_column("rowid")
            for row in db.execute(select(rowid, *columns).select_from(table)).all():
                values = {
                    column.name: value - timedelta(days=days)
                    for column, value in zip(columns, row[1:], strict=True)
                    if value is not None
                }
                if values:
                    db.execute(table.update().where(rowid == row[0]).values(**values))
        db.commit()


def _route(app: FastAPI) -> None:
    worker = Worker(app.state.session_factory, app.state.settings)
    while jobs := worker._claim("job", 10):
        for job in jobs:
            worker._process_sync(job)


def _queue(app: FastAPI, now: datetime) -> list[Delivery]:
    with app.state.session_factory() as db:
        db.connection().exec_driver_sql("BEGIN IMMEDIATE")
        digest.queue_due(db, now)
        db.commit()
        return list(db.scalars(select(Delivery).where(Delivery.event_id.is_(None))))


def test_history_features_work_after_a_retention_run(tmp_path: Path) -> None:
    client, app, project, token = migrated_setup(tmp_path)
    now = datetime.now(UTC)
    # A slot three days back keeps the next one days away, whenever the test runs.
    anchor = (now - timedelta(days=3)).astimezone()
    slot = digest.latest_slot(now, anchor.weekday(), anchor.hour)
    with app.state.session_factory() as db:
        destination = Destination(
            name="Digest",
            type="inbox",
            config_json='{"timeout_seconds":2}',
            delivery_mode="weekly_digest",
            digest_weekday=anchor.weekday(),
            digest_hour=anchor.hour,
            digest_checked_through=slot,
        )
        rule = RoutingRule(
            project_id=project["id"],
            name="All",
            priority=1,
            enabled=True,
            event_types_json='["knowledge_gap"]',
            match_mode="any",
            match_behavior="continue",
        )
        db.add_all([destination, rule])
        db.flush()
        db.add(RoutingRuleDestination(rule_id=rule.id, destination_id=destination.id))
        db.commit()
        destination_id = destination.id

    # Months ago: a group with two reports, another with one, and two weekly digests.
    group_id = _group(client, project["id"], token)
    post(client, token, QUESTION)
    post(client, token, OTHER)
    _route(app)
    with app.state.session_factory() as db:
        old_digests = [
            Delivery(
                project_id=project["id"],
                destination_id=destination_id,
                status="delivered",
                digest_period_start=slot - timedelta(weeks=weeks + 1),
                digest_period_end=slot - timedelta(weeks=weeks),
            )
            for weeks in (1, 0)
        ]
        db.add_all(old_digests)
        db.commit()
        older, latest = (row.id for row in old_digests)
    _age(app, 200)

    # This week: one more report, then the group is resolved, then the project keeps reporting.
    post(client, token, QUESTION)
    _resolve(client, group_id, "Added Canada to the shipping page")
    post(client, token, OTHER)
    _route(app)

    counts = retention.run(app.state.session_factory, app.state.settings, now)
    assert counts["feedback"] == 3
    with app.state.session_factory() as db:
        group = db.get(FeedbackGroup, group_id)
        assert group is not None and (group.status, group.occurrence_count) == ("resolved", 1)
        # Old digests go, except the latest one.
        assert db.get(Delivery, older) is None and db.get(Delivery, latest) is not None

    # Reports since resolved count only what came after the resolve.
    path = f"/api/v1/admin/groups/{group_id}"
    assert client.get(path).json()["reports_since_resolved"] == 1
    rows = client.get("/api/v1/admin/groups", params={"status": "resolved"}).json()["items"]
    assert [(row["id"], row["reports_since_resolved"]) for row in rows] == [(group_id, 1)]

    # A returning report finds the group through the report retention kept, and reopens it.
    returning = post(client, token, QUESTION).json()["event_id"]
    detail = client.get(path).json()
    assert (detail["status"], detail["occurrence_count"]) == ("open", 2)
    assert detail["reopened"]["report"]["event_id"] == returning
    assert detail["resolution_note"]["body"] == "Added Canada to the shipping page"
    _route(app)

    # The next digest slot is sent once, for the week since the last one, not a catch-up.
    queued = _queue(app, now + timedelta(days=7))
    assert len(queued) == 2
    [new_digest] = [row for row in queued if row.id != latest]
    assert (new_digest.destination_id, new_digest.project_id) == (destination_id, project["id"])
    assert new_digest.digest_period_start == slot
    next_slot = digest.latest_slot(now + timedelta(days=7), anchor.weekday(), anchor.hour)
    assert new_digest.digest_period_end == next_slot
    with app.state.session_factory() as db:
        message: dict[str, Any] = digest.payload(db, new_digest, None)
    assert [group["question"] for group in message["top_groups"]] == [
        QUESTION["question"],
        OTHER["question"],
    ]
    assert (message["resolved_count"], message["reopened_count"]) == (1, 1)
    assert len(_queue(app, now + timedelta(days=7))) == 2
    app.state.engine.dispose()


def test_merging_a_reworded_return_into_a_resolved_group_says_so(tmp_path: Path) -> None:
    client, app, project, token = setup(tmp_path)
    with app.state.session_factory() as db:
        destination = Destination(name="Inbox", type="inbox", config_json="{}")
        rule = RoutingRule(
            project_id=project["id"],
            name="All",
            priority=1,
            enabled=True,
            event_types_json='["knowledge_gap"]',
            match_mode="any",
            match_behavior="continue",
        )
        db.add_all([destination, rule])
        db.flush()
        db.add(RoutingRuleDestination(rule_id=rule.id, destination_id=destination.id))
        db.commit()
    group_id = _group(client, project["id"], token)
    _resolve(client, group_id, "Added Canada to the shipping page")
    path = f"/api/v1/admin/groups/{group_id}"
    assert client.get(path).json()["merged_since_resolved"] == 0
    reworded = {"event_type": "knowledge_gap", "question": "Can you deliver to Canada?"}
    event_id = post(client, token, reworded).json()["event_id"]
    source = client.get(f"/api/v1/admin/feedback/{event_id}").json()["group"]["id"]
    _route(app)
    with app.state.session_factory() as db:
        deliveries = db.scalar(select(func.count()).select_from(Delivery))

    merged = client.post(
        f"{path}/merge", json={"source_group_ids": [source]}, headers=write_headers(client)
    )
    assert merged.is_success
    _route(app)
    detail = client.get(path).json()
    # Merging is an admin correction: it neither reopens the group nor fires a delivery.
    assert (detail["status"], detail["reopened"], detail["occurrence_count"]) == (
        "resolved",
        None,
        2,
    )
    assert detail["merged_since_resolved"] == 1
    [row] = client.get("/api/v1/admin/groups", params={"status": "resolved"}).json()["items"]
    assert row["merged_since_resolved"] == 1
    with app.state.session_factory() as db:
        assert db.scalar(select(func.count()).select_from(Delivery)) == deliveries
    app.state.engine.dispose()


def test_a_test_event_in_a_resolved_group_is_not_counted_as_merged_in(tmp_path: Path) -> None:
    client, app, project, _token = setup(tmp_path)
    headers = write_headers(client)
    settings = {"settings": {"deduplication": {"mode": "exact"}}}
    client.patch(f"/api/v1/projects/{project['id']}", json=settings, headers=headers)
    send = f"/api/v1/projects/{project['id']}/test-event"
    first = client.post(send, headers=headers).json()
    _resolve(client, first["group_id"])
    assert client.post(send, headers=headers).json()["group_id"] == first["group_id"]
    detail = client.get(f"/api/v1/admin/groups/{first['group_id']}").json()
    assert (detail["status"], detail["merged_since_resolved"]) == ("resolved", 0)
    app.state.engine.dispose()
