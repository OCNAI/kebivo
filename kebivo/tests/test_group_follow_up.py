"""Builders can see whether a resolved group stayed quiet or came back."""

from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from kebivo.tests.test_feedback_submission import post, setup
from kebivo.tests.test_projects import write_headers

QUESTION = {"event_type": "knowledge_gap", "question": "Do you ship to Canada?"}


def _group(client: TestClient, project_id: str, token: str) -> str:
    client.patch(
        f"/api/v1/projects/{project_id}",
        json={"settings": {"deduplication": {"mode": "exact"}}},
        headers=write_headers(client),
    )
    event_id = post(client, token, QUESTION).json()["event_id"]
    group = client.get(f"/api/v1/admin/feedback/{event_id}").json()["group"]
    return str(group["id"])


def _row(client: TestClient, group_id: str, **params: Any) -> dict[str, Any] | None:
    items = client.get("/api/v1/admin/groups", params=params).json()["items"]
    return next((item for item in items if item["id"] == group_id), None)


def _resolve(client: TestClient, group_id: str, note: str | None = None) -> None:
    path = f"/api/v1/admin/groups/{group_id}"
    assert client.patch(path, json={"status": "resolved"}, headers=write_headers(client)).is_success
    if note is not None:
        response = client.post(
            f"{path}/notes", json={"body": note, "resolution": True}, headers=write_headers(client)
        )
        assert response.status_code == 201


def test_resolved_group_stays_quiet_with_its_note(tmp_path: Path) -> None:
    client, app, project, token = setup(tmp_path)
    group_id = _group(client, project["id"], token)
    _resolve(client, group_id, "Added shipping countries to the FAQ")
    row = _row(client, group_id, status="resolved")
    assert row is not None and row["resolved_at"] and row["reopened"] is None
    assert row["resolution_note"]["body"] == "Added shipping countries to the FAQ"
    detail = client.get(f"/api/v1/admin/groups/{group_id}").json()
    assert detail["resolution_note"]["id"] == row["resolution_note"]["id"]
    assert _row(client, group_id, reopened="true") is None
    summary = client.get("/api/v1/admin/groups/summary").json()
    assert (summary["resolved_last_7d"], summary["reopened_last_7d"], summary["reopened"]) == (
        1,
        0,
        0,
    )
    assert _row(client, group_id, status="resolved", status_changed_from=summary["last_7d_from"])
    app.state.engine.dispose()


def test_resolved_then_reopened_by_recurrence(tmp_path: Path) -> None:
    client, app, project, token = setup(tmp_path)
    group_id = _group(client, project["id"], token)
    _resolve(client, group_id, "Linked the shipping page")
    resolved_at = client.get(f"/api/v1/admin/groups/{group_id}").json()["resolved_at"]
    post(client, token, QUESTION)
    post(client, token, QUESTION)
    row = _row(client, group_id, reopened="true")
    assert row is not None and row["status"] == "open" and row["resolved_at"] is None
    assert row["reopened"]["new_occurrences"] == 2
    assert row["reopened"]["resolved_at"] <= row["reopened"]["reopened_at"]
    assert row["reopened"]["resolved_at"][:19] == resolved_at[:19]
    assert row["resolution_note"]["body"] == "Linked the shipping page"
    summary = client.get("/api/v1/admin/groups/summary").json()
    assert (summary["reopened"], summary["reopened_last_7d"], summary["resolved_last_7d"]) == (
        1,
        1,
        0,
    )
    assert summary["groups_by_status"]["open"] == 1
    # Once an administrator triages it again it is ordinary work, not a reopen.
    assert client.patch(
        f"/api/v1/admin/groups/{group_id}",
        json={"status": "in_progress"},
        headers=write_headers(client),
    ).is_success
    assert _row(client, group_id, reopened="true") is None
    assert _row(client, group_id)["reopened"] is None  # type: ignore[index]
    app.state.engine.dispose()


def test_reopening_report_includes_previous_answer_excerpt_or_null(tmp_path: Path) -> None:
    client, app, project, token = setup(tmp_path)
    with_answer = _group(client, project["id"], token)
    without_answer_event = post(client, token, {**QUESTION, "question": "Do you ship to Europe?"})
    without_answer = str(
        client.get(f"/api/v1/admin/feedback/{without_answer_event.json()['event_id']}").json()[
            "group"
        ]["id"]
    )
    for group_id, question in (
        (with_answer, QUESTION),
        (without_answer, {**QUESTION, "question": "Do you ship to Europe?"}),
    ):
        _resolve(client, group_id)
        payload = (
            {**question, "previous_answer": "A" * 300} if group_id == with_answer else question
        )
        post(client, token, payload)
    first = client.get(f"/api/v1/admin/groups/{with_answer}").json()
    second = client.get(f"/api/v1/admin/groups/{without_answer}").json()
    assert first["reopened"]["report"]["previous_answer_excerpt"] == "A" * 279 + "…"
    assert second["reopened"]["report"]["previous_answer_excerpt"] is None
    app.state.engine.dispose()


@pytest.mark.parametrize(
    ("before", "after", "changed"),
    [
        ("Yes, we ship to Canada.", "  yes,  WE ship to canada. ", False),
        ("It\u2019s \u201cfree\u201d over $50.", 'It\'s "free" over $50.', False),
        ("Yes, we ship to Canada.", "No, only to the US.", True),
        (None, "No, only to the US.", None),
        ("Yes, we ship to Canada.", None, None),
    ],
)
def test_reopened_says_whether_the_answer_changed(
    tmp_path: Path, before: str | None, after: str | None, changed: bool | None
) -> None:
    client, app, project, token = setup(tmp_path)
    group_id = _group(client, project["id"], token)
    if before is not None:
        post(client, token, {**QUESTION, "previous_answer": before})
    _resolve(client, group_id)
    post(client, token, {**QUESTION, "previous_answer": after} if after else QUESTION)
    row = _row(client, group_id, reopened="true")
    detail = client.get(f"/api/v1/admin/groups/{group_id}").json()
    assert row is not None
    assert row["reopened"]["answer_changed"] is changed
    assert detail["reopened"]["answer_changed"] is changed
    app.state.engine.dispose()


def test_note_on_resolve_is_optional_and_needs_a_resolved_group(tmp_path: Path) -> None:
    client, app, project, token = setup(tmp_path)
    group_id = _group(client, project["id"], token)
    notes = f"/api/v1/admin/groups/{group_id}/notes"
    early = client.post(
        notes, json={"body": "too early", "resolution": True}, headers=write_headers(client)
    )
    assert (early.status_code, early.json()["error"]["code"]) == (409, "not_resolved")
    _resolve(client, group_id)
    row = _row(client, group_id)
    assert row is not None and row["status"] == "resolved" and row["resolution_note"] is None
    # An ordinary note is not shown as the resolution note.
    client.post(notes, json={"body": "plain note"}, headers=write_headers(client))
    assert _row(client, group_id)["resolution_note"] is None  # type: ignore[index]
    note = client.post(
        notes, json={"body": "Rewrote the FAQ", "resolution": True}, headers=write_headers(client)
    ).json()
    assert _row(client, group_id)["resolution_note"]["id"] == note["id"]  # type: ignore[index]
    client.delete(f"{notes}/{note['id']}", headers=write_headers(client))
    assert _row(client, group_id)["resolution_note"] is None  # type: ignore[index]
    app.state.engine.dispose()


def test_merging_a_reopened_group_does_not_mark_the_target_reopened(tmp_path: Path) -> None:
    client, app, project, token = setup(tmp_path)
    other = post(client, token, {"event_type": "knowledge_gap", "question": "Is there a VPN?"})
    target = client.get(f"/api/v1/admin/feedback/{other.json()['event_id']}").json()["group"]["id"]
    source = _group(client, project["id"], token)
    _resolve(client, source)
    post(client, token, QUESTION)
    assert _row(client, source, reopened="true") is not None
    merged = client.post(
        f"/api/v1/admin/groups/{target}/merge",
        json={"source_group_ids": [source]},
        headers=write_headers(client),
    )
    assert merged.is_success
    assert _row(client, target, reopened="true") is None
    assert _row(client, target)["reopened"] is None  # type: ignore[index]
    app.state.engine.dispose()


# An older "kebivo-test" tag row can carry another display name, e.g. one a client sent before
# ingest dropped the tag. The test event reuses that row and must still count as a test.
@pytest.mark.parametrize("legacy_name", [None, "Kebivo Test"])
def test_send_test_event_again_does_not_reopen_or_alert_as_reopened(
    tmp_path: Path, legacy_name: str | None
) -> None:
    from sqlalchemy import select

    from kebivo.models import (
        Delivery,
        Destination,
        FeedbackEvent,
        RoutingRule,
        RoutingRuleDestination,
        Tag,
    )
    from kebivo.star_prompt import is_test_event
    from kebivo.worker.runner import Worker

    client, app, project, _token = setup(tmp_path)
    factory = app.state.session_factory
    headers = write_headers(client)
    client.patch(
        f"/api/v1/projects/{project['id']}",
        json={"settings": {"deduplication": {"mode": "exact"}}},
        headers=headers,
    )
    with factory() as db:
        # The default mode, which suppresses a group it has already delivered.
        destination = Destination(name="Inbox", type="inbox", config_json="{}")
        rule = RoutingRule(
            project_id=project["id"],
            name="Gaps",
            priority=1,
            enabled=True,
            event_types_json='["knowledge_gap"]',
            match_mode="any",
            match_behavior="continue",
        )
        db.add_all([destination, rule])
        db.flush()
        db.add(RoutingRuleDestination(rule_id=rule.id, destination_id=destination.id))
        if legacy_name is not None:
            db.add(Tag(project_id=project["id"], name=legacy_name, slug="kebivo-test"))
        db.commit()
    worker = Worker(factory, app.state.settings)

    def send_test_event() -> dict[str, str]:
        sent: dict[str, str] = client.post(
            f"/api/v1/projects/{project['id']}/test-event", headers=headers
        ).json()
        (job,) = worker._claim("job", 1)
        worker._process_sync(job)
        return sent

    first = send_test_event()
    _resolve(client, first["group_id"])
    again = send_test_event()
    assert again["group_id"] == first["group_id"]
    assert client.get(f"/api/v1/admin/groups/{first['group_id']}").json()["status"] == "resolved"
    summary = client.get("/api/v1/admin/groups/summary").json()
    assert (summary["reopened"], summary["reopened_last_7d"]) == (0, 0)
    with factory() as db:
        delivered = db.scalars(select(Delivery.event_id).order_by(Delivery.created_at)).all()
        assert delivered == [first["event_id"], again["event_id"]]
        event = db.get(FeedbackEvent, again["event_id"])
        assert event is not None
        payload = worker._event_message(db, "delivery", event)
        tests = db.scalars(select(FeedbackEvent.id).where(is_test_event())).all()
    assert payload["test"] is True and payload["reopened"] is False
    assert sorted(tests) == sorted([first["event_id"], again["event_id"]])
    app.state.engine.dispose()


def assert_real_report(app: Any, event_id: str, tags: list[str]) -> None:
    """A client's "kebivo-test" tag is dropped, so the report is not a test."""
    from sqlalchemy import select

    from kebivo.models import FeedbackEvent, FeedbackEventTag, Tag
    from kebivo.worker.runner import Worker

    factory = app.state.session_factory
    with factory() as db:
        stored = db.scalars(
            select(Tag.slug)
            .join(FeedbackEventTag, FeedbackEventTag.tag_id == Tag.id)
            .where(FeedbackEventTag.event_id == event_id)
            .order_by(Tag.slug)
        ).all()
        assert stored == tags
        event = db.get(FeedbackEvent, event_id)
        assert event is not None
        payload = Worker(factory, app.state.settings)._event_message(db, "delivery", event)
    assert payload["test"] is False


def test_client_test_tag_is_ignored_on_rest_reports(tmp_path: Path) -> None:
    client, app, project, token = setup(tmp_path)
    group_id = _group(client, project["id"], token)
    _resolve(client, group_id)
    path = f"/api/v1/admin/groups/{group_id}"
    other = {"event_type": "knowledge_gap", "question": "Is there a student discount?"}
    sent = post(client, token, {**other, "tags": ["Kebivo Test", "shipping"]})
    assert sent.status_code == 202
    assert_real_report(app, sent.json()["event_id"], ["shipping"])
    detail = client.get(path).json()
    assert (detail["status"], detail["reports_since_resolved"]) == ("resolved", 1)

    sent = post(client, token, {**QUESTION, "tags": ["kebivo-test"]})
    assert sent.status_code == 202
    assert_real_report(app, sent.json()["event_id"], [])
    assert client.get(path).json()["status"] == "open"
    row = _row(client, group_id, reopened="true")
    assert row is not None and row["reopened"]
    app.state.engine.dispose()


def test_group_detail_looks_up_the_reopening_report_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from kebivo import admin_groups

    client, app, project, token = setup(tmp_path)
    group_id = _group(client, project["id"], token)
    post(client, token, {**QUESTION, "previous_answer": "Yes."})
    _resolve(client, group_id)
    opener = post(client, token, {**QUESTION, "previous_answer": "No."}).json()["event_id"]
    calls: list[str] = []
    lookup = admin_groups._reopening_event

    def counted(*args: Any) -> Any:
        calls.append(args[1])
        return lookup(*args)

    monkeypatch.setattr(admin_groups, "_reopening_event", counted)
    detail = client.get(f"/api/v1/admin/groups/{group_id}").json()
    assert calls == [group_id]
    assert detail["reopened"]["answer_changed"] is True
    assert detail["reopened"]["report"]["event_id"] == opener
    app.state.engine.dispose()
