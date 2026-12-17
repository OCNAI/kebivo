"""A fix that held reads differently from reporting that stopped, and real data comes first."""

from datetime import datetime
from pathlib import Path
from typing import Any

from sqlalchemy import event

from kebivo.tests.test_feedback_submission import post, setup
from kebivo.tests.test_group_follow_up import QUESTION, _group, _resolve
from kebivo.tests.test_projects import write_headers
from kebivo.tests.test_reworded_return import setup as migrated_setup

OTHER = {"event_type": "knowledge_gap", "question": "Is there a student discount?"}


def test_reopening_report_is_returned_even_past_the_first_page(tmp_path: Path) -> None:
    client, app, project, token = setup(tmp_path)
    group_id = _group(client, project["id"], token)
    for _ in range(24):
        assert post(client, token, QUESTION).status_code == 202
    _resolve(client, group_id, "Added Canada to the shipping page")
    reopening = post(client, token, QUESTION).json()["event_id"]
    post(client, token, QUESTION)  # a later report on the open group does not replace it
    detail = client.get(f"/api/v1/admin/groups/{group_id}").json()
    assert detail["occurrence_count"] == 27
    report = detail["reopened"]["report"]
    assert report["event_id"] == reopening
    assert report["question_excerpt"] == QUESTION["question"]
    assert report["received_at"]
    first_page = client.get(f"/api/v1/admin/groups/{group_id}/events").json()
    assert first_page["next_cursor"] and reopening not in {e["id"] for e in first_page["items"]}
    # The inbox list keeps its lighter follow-up shape.
    row = client.get("/api/v1/admin/groups", params={"reopened": "true"}).json()["items"][0]
    assert "report" not in row["reopened"]
    app.state.engine.dispose()


def test_merge_keeps_target_reopening_report(tmp_path: Path) -> None:
    client, app, project, token = setup(tmp_path)
    target = _group(client, project["id"], token)
    _resolve(client, target)
    canada_event = post(client, token, QUESTION).json()["event_id"]

    source_event = post(client, token, OTHER).json()["event_id"]
    source = client.get(f"/api/v1/admin/feedback/{source_event}").json()["group"]["id"]
    _resolve(client, source)
    student_event = post(client, token, OTHER).json()["event_id"]

    path = f"/api/v1/admin/groups/{target}"
    assert client.get(path).json()["reopened"]["report"]["event_id"] == canada_event
    merged = client.post(
        f"{path}/merge",
        json={"source_group_ids": [source]},
        headers=write_headers(client),
    )
    assert merged.status_code == 200, merged.text
    report = client.get(path).json()["reopened"]["report"]
    assert report["event_id"] == canada_event != student_event
    assert report["question_excerpt"] == QUESTION["question"]
    app.state.engine.dispose()


def test_merge_newer_source_report_into_resolved_target(tmp_path: Path) -> None:
    client, app, project, token = setup(tmp_path)
    target = _group(client, project["id"], token)
    source_event = post(client, token, OTHER).json()["event_id"]
    source = client.get(f"/api/v1/admin/feedback/{source_event}").json()["group"]["id"]
    _resolve(client, target, "Added Canada to the shipping page")
    newer_event = post(client, token, OTHER).json()["event_id"]
    path = f"/api/v1/admin/groups/{target}"
    assert (
        client.post(
            f"{path}/merge", json={"source_group_ids": [source]}, headers=write_headers(client)
        ).status_code
        == 200
    )

    row = next(
        item
        for item in client.get("/api/v1/admin/groups", params={"status": "resolved"}).json()[
            "items"
        ]
        if item["id"] == target
    )
    detail = client.get(path).json()
    for item in (row, detail):
        assert item["status"] == "resolved"
        assert item["reports_since_resolved"] == 1
        assert datetime.fromisoformat(item["last_seen_at"]) > datetime.fromisoformat(
            item["resolved_at"]
        )
        assert item["occurrence_count"] == 3
    assert newer_event in {item["id"] for item in client.get(f"{path}/events").json()["items"]}
    app.state.engine.dispose()


def test_split_target_opener_removes_reopening_report(tmp_path: Path) -> None:
    client, app, project, token = setup(tmp_path)
    target = _group(client, project["id"], token)
    _resolve(client, target)
    opener = post(client, token, QUESTION).json()["event_id"]
    path = f"/api/v1/admin/groups/{target}"
    assert client.get(path).json()["reopened"]["report"]["event_id"] == opener
    split = client.post(
        f"{path}/split", json={"event_ids": [opener]}, headers=write_headers(client)
    )
    assert split.status_code == 201, split.text
    assert client.get(path).json()["reopened"]["report"] is None
    app.state.engine.dispose()


def test_resolved_group_reports_project_traffic_since_the_resolve(tmp_path: Path) -> None:
    client, app, project, token = migrated_setup(tmp_path)
    group_id = _group(client, project["id"], token)
    _resolve(client, group_id)
    path = f"/api/v1/admin/groups/{group_id}"
    assert client.get(path).json()["reports_since_resolved"] == 0
    rows = client.get(
        "/api/v1/admin/groups", params={"project_id": project["id"], "status": "resolved"}
    ).json()["items"]
    assert len(rows) == 1
    assert rows[0]["project"]["id"] == project["id"]
    assert rows[0]["reports_since_resolved"] == 0
    # "Send test event" proves the admin path, not the bot, so it does not count.
    sent = client.post(
        f"/api/v1/projects/{project['id']}/test-event", headers=write_headers(client)
    )
    assert sent.status_code == 202
    assert client.get(path).json()["reports_since_resolved"] == 0
    post(client, token, OTHER)
    rows = client.get(
        "/api/v1/admin/groups", params={"project_id": project["id"], "status": "resolved"}
    ).json()["items"]
    assert len(rows) == 1
    assert rows[0]["reports_since_resolved"] == 1
    post(client, token, OTHER)
    detail = client.get(path).json()
    assert (detail["status"], detail["reports_since_resolved"]) == ("resolved", 2)
    # Open groups do not carry the line.
    other = client.get("/api/v1/admin/groups", params={"status": "open"}).json()["items"][0]
    assert "reports_since_resolved" not in client.get(f"/api/v1/admin/groups/{other['id']}").json()
    app.state.engine.dispose()


def test_inbox_counts_reports_since_resolved_per_project_not_per_row(tmp_path: Path) -> None:
    client, app, project, token = migrated_setup(tmp_path)
    assert client.post("/api/v1/admin/sample-data", headers=write_headers(client)).is_success
    _group(client, project["id"], token)  # exact matching, so each question is its own group

    def resolve_new(question: str) -> str:
        event_id = post(client, token, {**QUESTION, "question": question}).json()["event_id"]
        group_id = str(client.get(f"/api/v1/admin/feedback/{event_id}").json()["group"]["id"])
        _resolve(client, group_id)
        return group_id

    def resolved_rows() -> tuple[dict[str, Any], int]:
        statements: list[str] = []

        def record(*args: Any) -> None:
            statements.append(args[2])

        event.listen(app.state.engine, "before_cursor_execute", record)
        try:
            response = client.get("/api/v1/admin/groups", params={"status": "resolved"})
        finally:
            event.remove(app.state.engine, "before_cursor_execute", record)
        items = response.json()["items"]
        return {item["id"]: item for item in items}, len(statements)

    first = resolve_new("First fix?")
    post(client, token, OTHER)
    second = resolve_new("Second fix?")
    post(client, token, OTHER)
    post(client, token, OTHER)
    third = resolve_new("Third fix?")
    client.post(f"/api/v1/projects/{project['id']}/test-event", headers=write_headers(client))
    rows, few = resolved_rows()
    # Each count covers every later report, including the next resolve's own report.
    assert [rows[group]["reports_since_resolved"] for group in (first, second, third)] == [5, 3, 0]
    sample = [row for row in rows.values() if row["project"]["id"] != project["id"]]
    assert sample and all(row["reports_since_resolved"] is None for row in sample)
    for n in range(6):
        resolve_new(f"Later fix {n}?")
    rows, many = resolved_rows()
    assert len(rows) == len(sample) + 9
    assert rows[first]["reports_since_resolved"] == 11
    assert many == few
    app.state.engine.dispose()


def test_projects_show_their_last_real_report(tmp_path: Path) -> None:
    client, app, project, token = setup(tmp_path)
    assert client.post("/api/v1/admin/sample-data", headers=write_headers(client)).is_success
    items = client.get("/api/v1/projects").json()["items"]
    assert all(item["last_real_report_at"] is None for item in items)
    client.post(f"/api/v1/projects/{project['id']}/test-event", headers=write_headers(client))
    assert client.get(f"/api/v1/projects/{project['id']}").json()["last_real_report_at"] is None
    event_id = post(client, token, OTHER).json()["event_id"]
    received = client.get(f"/api/v1/admin/feedback/{event_id}").json()["system"]["received_at"]
    items = client.get("/api/v1/projects").json()["items"]
    latest = {item["id"]: item["last_real_report_at"] for item in items}
    assert latest[project["id"]][:19] == received[:19]
    assert all(value is None for key, value in latest.items() if key != project["id"])
    app.state.engine.dispose()


def test_summary_leaves_sample_data_out_once_a_real_report_exists(tmp_path: Path) -> None:
    client, app, project, token = setup(tmp_path)
    assert client.post("/api/v1/admin/sample-data", headers=write_headers(client)).is_success
    path = "/api/v1/admin/groups/summary"
    full = client.get(path).json()
    before = client.get(path, params={"sample": "auto"}).json()
    assert before["sample_excluded"] is False
    assert before["total_events"] == full["total_events"] > 0
    assert full["failed_deliveries_last_24h"] > 0  # the sample webhook's red tile
    assert client.get(path, params={"sample": "bogus"}).status_code == 422
    post(client, token, QUESTION)
    after = client.get(path, params={"sample": "auto"}).json()
    assert after["sample_excluded"] is True
    assert (after["total_groups"], after["total_events"]) == (1, 1)
    assert after["failed_deliveries_last_24h"] == 0
    assert after["groups_by_status"]["open"] == 1
    assert [gap["project"]["id"] for gap in after["top_open_gaps"]] == [project["id"]]
    # Without the flag (the inbox) sample groups are still counted.
    still = client.get(path).json()
    assert still["sample_excluded"] is False and still["total_events"] == full["total_events"] + 1
    app.state.engine.dispose()
