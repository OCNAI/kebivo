"""A fixed question that comes back reworded is suggested, never reopened on its own."""

from pathlib import Path
from typing import Any

from alembic import command
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pytest import MonkeyPatch

from kebivo import admin_groups
from kebivo.dedup.semantic import returned_since_resolved
from kebivo.tests.test_db import _alembic_config
from kebivo.tests.test_feedback_submission import post
from kebivo.tests.test_feedback_submission import setup as _setup
from kebivo.tests.test_group_follow_up import _resolve
from kebivo.tests.test_projects import write_headers
from kebivo.tests.test_tokens import create_project, issue_token

# (resolved question, the same question reworded later)
PROBES = [
    (
        "How do I rotate an API key?",
        "Where can I generate a new API key and revoke the old one?",
    ),
    (
        "How do I verify a domain?",
        "My domain verification keeps failing, what DNS record do I need?",
    ),
    (
        "How do I pause a subscription?",
        "Can I put my plan on hold for a month?",
    ),
]
# Earlier traffic that shares words with the probes, as on a real inbox.
BEFORE = [
    "How do I add an SSH key?",
    "Where do I find my API key?",
    "How do I reduce my storage quota?",
    "How do I delete audit logs?",
    "Can I cancel my subscription?",
]
AFTER = ["Do you have an API for invoices?", "How do I export my data?"]


def setup(tmp_path: Path) -> tuple[TestClient, FastAPI, dict[str, Any], str]:
    # The bm25 search table comes from a migration, not the model metadata.
    command.upgrade(_alembic_config(tmp_path / "feedback.db"), "head")
    return _setup(tmp_path)


def _gap(client: TestClient, token: str, question: str) -> str:
    response = post(client, token, {"event_type": "knowledge_gap", "question": question})
    event = client.get(f"/api/v1/admin/feedback/{response.json()['event_id']}").json()
    return str(event["group"]["id"])


def _similar(client: TestClient, group_id: str, **params: Any) -> list[dict[str, Any]]:
    response = client.get(f"/api/v1/admin/groups/{group_id}/similar", params=params)
    assert response.status_code == 200
    items: list[dict[str, Any]] = response.json()["items"]
    return items


def _inbox(client: TestClient, project_id: str, token: str) -> dict[str, str]:
    client.patch(
        f"/api/v1/projects/{project_id}",
        json={"settings": {"deduplication": {"mode": "exact"}}},
        headers=write_headers(client),
    )
    groups = {question: _gap(client, token, question) for question in BEFORE}
    for resolved, _ in PROBES:
        groups[resolved] = _gap(client, token, resolved)
        _resolve(client, groups[resolved])
    for question in [reworded for _, reworded in PROBES] + AFTER:
        groups[question] = _gap(client, token, question)
    return groups


def test_reworded_returns_rank_first_both_ways(tmp_path: Path) -> None:
    client, app, project, token = setup(tmp_path)
    groups = _inbox(client, project["id"], token)
    for resolved, reworded in PROBES[:2]:
        forward = _similar(client, groups[resolved], since_resolved="true")
        assert forward[0]["group_id"] == groups[reworded]
        assert forward[0]["status"] == "open" and forward[0]["resolved_at"] is None
        assert len(forward) <= 3
        # Only open groups first seen after the resolve: never older traffic.
        assert {item["group_id"] for item in forward} <= {groups[q] for _, q in PROBES} | {
            groups[q] for q in AFTER
        }
        back = _similar(client, groups[reworded], since_resolved="true")
        assert back[0]["group_id"] == groups[resolved]
        assert back[0]["status"] == "resolved" and back[0]["resolved_at"]
        assert all(item["status"] == "resolved" for item in back)
    # Shares no word with "pause a subscription": that rewording needs the LLM judge.
    resolved, reworded = PROBES[2]
    forward = _similar(client, groups[resolved], since_resolved="true")
    assert groups[reworded] not in {item["group_id"] for item in forward}
    # Suggesting changes nothing: the resolved groups stay resolved.
    for resolved, _ in PROBES:
        assert client.get(f"/api/v1/admin/groups/{groups[resolved]}").json()["status"] == (
            "resolved"
        )
    app.state.engine.dispose()


def test_inbox_counts_reworded_returns_in_the_list(tmp_path: Path) -> None:
    client, app, project, token = setup(tmp_path)
    groups = _inbox(client, project["id"], token)
    rows = {
        item["id"]: item
        for item in client.get("/api/v1/admin/groups", params={"limit": 100}).json()["items"]
    }
    # The list count is the length of the group page's list, for every resolved group.
    for resolved, _ in PROBES:
        listed = _similar(client, groups[resolved], since_resolved="true")
        assert rows[groups[resolved]]["similar_since_resolved"] == len(listed)
    assert rows[groups[PROBES[0][0]]]["similar_since_resolved"] >= 1
    assert all(
        "similar_since_resolved" not in row for row in rows.values() if row["status"] != "resolved"
    )
    # No open group first seen after the resolve: nothing to search, the count is 0.
    latest = _gap(client, token, "How do I rotate a webhook secret?")
    _resolve(client, latest)
    row = next(
        item
        for item in client.get("/api/v1/admin/groups", params={"limit": 100}).json()["items"]
        if item["id"] == latest
    )
    assert row["similar_since_resolved"] == 0
    app.state.engine.dispose()


def test_reworded_count_stays_in_project_and_event_type(
    tmp_path: Path, monkeypatch: MonkeyPatch
) -> None:
    client, app, project, token = setup(tmp_path)
    resolved, reworded = PROBES[0]
    group_id = _gap(client, token, resolved)
    _resolve(client, group_id)
    searched: list[tuple[str, int | None]] = []
    original_search = returned_since_resolved

    def track_search(*args: Any, **kwargs: Any) -> Any:
        searched.append((args[1].id, kwargs.get("unscoped_hits")))
        return original_search(*args, **kwargs)

    monkeypatch.setattr(admin_groups, "returned_since_resolved", track_search)

    def assert_count(expected: int) -> None:
        searched.clear()
        response = client.get("/api/v1/admin/groups", params={"project_id": project["id"]})
        assert response.status_code == 200
        row = next(item for item in response.json()["items"] if item["id"] == group_id)
        assert row["similar_since_resolved"] == expected
        # The list searches the whole index and narrows afterwards; the scoped search costs
        # about 0.4 s a row on a large project.
        assert searched == ([(group_id, admin_groups.LIST_SEARCH_HITS)] if expected else [])
        assert len(_similar(client, group_id, since_resolved="true")) == expected

    other = create_project(client, "beta")
    other_token = issue_token(client, other["id"], "agent").json()["token"]
    _gap(client, other_token, reworded)
    assert_count(0)

    correction = post(
        client,
        token,
        {
            "event_type": "knowledge_correction",
            "question": reworded,
            "correction": "Use the API keys page to rotate it.",
        },
    )
    assert correction.status_code == 202
    assert_count(0)

    _gap(client, token, reworded)
    assert_count(1)
    app.state.engine.dispose()


def test_since_resolved_is_empty_for_other_statuses(tmp_path: Path) -> None:
    client, app, project, token = setup(tmp_path)
    groups = _inbox(client, project["id"], token)
    reworded = groups[PROBES[0][1]]
    path = f"/api/v1/admin/groups/{reworded}"
    assert client.patch(path, json={"status": "in_progress"}, headers=write_headers(client))
    assert _similar(client, reworded, since_resolved="true") == []
    assert _similar(client, reworded)
    app.state.engine.dispose()


def test_find_similar_skips_groups_that_share_only_common_words(tmp_path: Path) -> None:
    client, app, project, token = setup(tmp_path)
    groups = _inbox(client, project["id"], token)
    found = {
        item["group_id"] for item in _similar(client, groups["How do I pause a subscription?"])
    }
    assert groups["Can I cancel my subscription?"] in found
    for unrelated in (
        "How do I reduce my storage quota?",
        "How do I verify a domain?",
        "How do I delete audit logs?",
        "How do I export my data?",
    ):
        assert groups[unrelated] not in found
    # Nothing but common words: no filler, the UI says "No similar groups found".
    assert _similar(client, _gap(client, token, "How do I do it?")) == []
    app.state.engine.dispose()
