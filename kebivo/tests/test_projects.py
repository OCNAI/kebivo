import sqlite3
import time
from pathlib import Path
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
from pytest import MonkeyPatch
from sqlalchemy import select

from kebivo.app import create_app
from kebivo.auth import COOKIE_NAME, create_admin
from kebivo.models import (
    AdminUser,
    AuditEvent,
    Base,
    FeedbackEvent,
    FeedbackEventTag,
    FeedbackGroupMember,
    ProcessingJob,
    Tag,
)
from kebivo.settings import Settings

ORIGIN = "https://admin.example.test"


def make_client(path: Path) -> tuple[TestClient, FastAPI]:
    settings = Settings(
        "Kebivo",
        "test",
        "project-tests-secret-key-000000000000",
        str(path),
        allowed_origins=(ORIGIN,),
    )
    app = create_app(settings)
    Base.metadata.create_all(app.state.engine)
    with app.state.session_factory() as db:
        if db.scalar(select(AdminUser).where(AdminUser.email == "admin@example.test")) is None:
            create_admin(db, "admin@example.test", "long-test-password")
    client = TestClient(app, base_url=ORIGIN)
    login = client.post(
        "/api/v1/auth/login",
        json={"email": "admin@example.test", "password": "long-test-password"},
        headers={"Origin": ORIGIN},
    )
    assert login.status_code == 200
    assert client.cookies.get(COOKIE_NAME)
    return client, app


def write_headers(client: TestClient) -> dict[str, str]:
    return {
        "Origin": ORIGIN,
        "X-CSRF-Token": client.get("/api/v1/auth/session").json()["csrf_token"],
    }


def test_admin_test_event_returns_retryable_busy_under_writer_lock(tmp_path: Path) -> None:
    path = tmp_path / "test-event-busy.db"
    client, app = make_client(path)
    headers = write_headers(client)
    project = client.post(
        "/api/v1/projects",
        json={"name": "Research", "slug": "research"},
        headers=headers,
    ).json()
    with sqlite3.connect(path) as writer:
        writer.execute("BEGIN IMMEDIATE")
        started = time.monotonic()
        response = client.post(f"/api/v1/projects/{project['id']}/test-event", headers=headers)
        assert time.monotonic() - started < 5
        assert response.status_code == 503
        assert response.headers["retry-after"] == "1"
        assert response.json()["error"]["code"] == "storage_busy"
    app.state.engine.dispose()


def test_project_settings_tags_lifecycle_and_restart_persistence(tmp_path: Path) -> None:
    db_path = tmp_path / "projects.db"
    client, app = make_client(db_path)
    create = client.post(
        "/api/v1/projects",
        json={"name": "Research", "slug": "research"},
        headers=write_headers(client),
    )
    assert create.status_code == 201
    project = create.json()
    assert project["settings"] == {
        "corrections": {"enabled": False},
        "deduplication": {"mode": "exact"},
    }
    assert project["tags"] == []

    changed = client.patch(
        f"/api/v1/projects/{project['id']}",
        json={"description": "Persisted", "settings": {"corrections": {"enabled": True}}},
        headers=write_headers(client),
    )
    assert changed.status_code == 200
    assert changed.json()["settings"] == {
        "corrections": {"enabled": True},
        "deduplication": {"mode": "exact"},
    }
    duplicate = client.post(
        "/api/v1/projects",
        json={"name": "Duplicate", "slug": "research"},
        headers=write_headers(client),
    )
    assert duplicate.status_code == 409
    assert duplicate.json()["error"]["code"] == "slug_conflict"

    disabled = client.patch(
        f"/api/v1/projects/{project['id']}",
        json={"is_active": False},
        headers=write_headers(client),
    )
    assert disabled.status_code == 200 and disabled.json()["is_active"] is False
    archived = client.post(
        f"/api/v1/projects/{project['id']}/archive", headers=write_headers(client)
    )
    assert archived.status_code == 200 and archived.json()["archived_at"]
    assert client.get("/api/v1/projects").json()["items"] == []
    assert len(client.get("/api/v1/projects?include_archived=true").json()["items"]) == 1

    app.state.engine.dispose()
    client2, app2 = make_client(db_path)
    persisted = client2.get(f"/api/v1/projects/{project['id']}")
    assert persisted.status_code == 200
    assert persisted.json()["description"] == "Persisted"
    assert persisted.json()["archived_at"]
    restored = client2.post(
        f"/api/v1/projects/{project['id']}/restore", headers=write_headers(client2)
    )
    assert restored.status_code == 200 and restored.json()["archived_at"] is None
    assert restored.json()["is_active"] is False
    app2.state.engine.dispose()


def test_projects_require_admin_and_csrf_for_writes(tmp_path: Path) -> None:
    client, app = make_client(tmp_path / "auth.db")
    payload = {"name": "Private", "slug": "private"}
    assert client.post("/api/v1/projects", json=payload).status_code == 403
    assert (
        client.post(
            "/api/v1/projects", json=payload, headers={"Origin": "https://evil.example.test"}
        ).status_code
        == 403
    )
    client.cookies.clear()
    assert client.get("/api/v1/projects").status_code == 401
    app.state.engine.dispose()


def test_admin_test_event_uses_ingest_and_limits_writes(
    tmp_path: Path, monkeypatch: MonkeyPatch
) -> None:
    monkeypatch.setattr("kebivo.feedback_limits.time", SimpleNamespace(monotonic=lambda: 120.0))
    client, app = make_client(tmp_path / "test-event.db")
    project = client.post(
        "/api/v1/projects",
        json={"name": "Research", "slug": "research"},
        headers=write_headers(client),
    ).json()
    path = f"/api/v1/projects/{project['id']}/test-event"
    assert client.post(path).status_code == 403
    assert (
        client.post(
            path, headers={**write_headers(client), "Authorization": "Bearer bad"}
        ).status_code
        == 401
    )
    headers = write_headers(client)
    first = client.post(path, headers=headers)
    second = client.post(path, headers=headers)
    assert first.status_code == second.status_code == 202
    assert first.json()["event_id"] != second.json()["event_id"]
    assert first.json()["group_id"] == second.json()["group_id"]
    with app.state.session_factory() as db:
        events = db.scalars(select(FeedbackEvent).order_by(FeedbackEvent.created_at)).all()
        assert len(events) == 2
        assert all(
            event.question == "Kebivo test event: Do you ship to Mexico?" for event in events
        )
        assert all(event.api_token_id is None and event.submitted_via == "rest" for event in events)
        assert len(db.scalars(select(ProcessingJob)).all()) == 2
        assert len(db.scalars(select(FeedbackGroupMember)).all()) == 2
        tags = db.scalars(select(Tag.slug).join(FeedbackEventTag)).all()
        assert sorted(tags) == ["kebivo-test", "kebivo-test", "shipping", "shipping"]
        audits = db.scalars(
            select(AuditEvent).where(AuditEvent.action == "project.test_event_sent")
        ).all()
        assert [audit.subject_id for audit in audits] == [project["id"], project["id"]]
    for _ in range(8):
        assert client.post(path, headers=headers).status_code == 202
    limited = client.post(path, headers=headers)
    assert limited.status_code == 429
    assert int(limited.headers["Retry-After"]) > 0
    client.post(f"/api/v1/projects/{project['id']}/archive", headers=headers)
    archived = client.post(path, headers=headers)
    assert archived.status_code == 409
    app.state.engine.dispose()


def test_first_report_counts_real_events_and_is_project_scoped(tmp_path: Path) -> None:
    client, app = make_client(tmp_path / "first-report.db")
    headers = write_headers(client)
    project = client.post(
        "/api/v1/projects", json={"name": "Store", "slug": "store"}, headers=headers
    ).json()
    other = client.post(
        "/api/v1/projects", json={"name": "Other", "slug": "other"}, headers=headers
    ).json()
    path = f"/api/v1/projects/{project['id']}/first-report"
    assert client.get(path).json() == {"count": 0, "latest": None}
    assert (
        client.post(f"/api/v1/projects/{project['id']}/test-event", headers=headers).status_code
        == 202
    )
    assert client.get(path).json() == {"count": 0, "latest": None}
    token = client.post(
        f"/api/v1/projects/{project['id']}/tokens", json={"name": "storefront"}, headers=headers
    ).json()["token"]
    submitted = client.post(
        "/api/v1/feedback",
        headers={"Authorization": f"Bearer {token}"},
        json={"event_type": "knowledge_gap", "question": "Do you ship internationally?"},
    )
    assert submitted.status_code == 202
    result = client.get(path).json()
    assert result["count"] == 1
    assert result["latest"]["token_name"] == "storefront"
    with app.state.session_factory() as db:
        member = db.get(FeedbackGroupMember, submitted.json()["event_id"])
        assert member is not None
        assert result["latest"]["group_id"] == member.group_id
    assert result["latest"]["received_at"].endswith("+00:00")
    assert client.get(f"/api/v1/projects/{other['id']}/first-report").json() == {
        "count": 0,
        "latest": None,
    }
    assert client.get("/api/v1/projects/missing/first-report").status_code == 404
    assert client.get(path, headers={"Authorization": f"Bearer {token}"}).status_code == 401
    client.cookies.clear()
    assert client.get(path).status_code == 401
    app.state.engine.dispose()


def test_admin_test_event_skips_ip_bucket_and_maps_ingest_limit(
    tmp_path: Path, monkeypatch: MonkeyPatch
) -> None:
    from kebivo.feedback.ingest import RateLimited

    client, app = make_client(tmp_path / "test-event-limits.db")
    headers = write_headers(client)
    project = client.post(
        "/api/v1/projects", json={"name": "Research", "slug": "research"}, headers=headers
    ).json()
    path = f"/api/v1/projects/{project['id']}/test-event"
    app.state.feedback_limiter.check("ip", "testclient", 1)
    assert client.post(path, headers=headers).status_code == 202

    async def limited(*args: object, **kwargs: object) -> None:
        raise RateLimited(17)

    monkeypatch.setattr("kebivo.projects.ingest", limited)
    response = client.post(path, headers=headers)
    assert response.status_code == 429
    assert response.headers["Retry-After"] == "17"
    app.state.engine.dispose()


def test_project_list_uses_cursor_pagination(tmp_path: Path) -> None:
    client, app = make_client(tmp_path / "pages.db")
    for slug in ("one", "two", "three"):
        response = client.post(
            "/api/v1/projects",
            json={"name": slug.title(), "slug": slug},
            headers=write_headers(client),
        )
        assert response.status_code == 201
    first = client.get("/api/v1/projects?limit=2").json()
    second = client.get(f"/api/v1/projects?limit=2&cursor={first['next_cursor']}").json()
    assert len(first["items"]) == 2
    assert len(second["items"]) == 1
    assert first["items"][-1]["id"] != second["items"][0]["id"]
    invalid = client.get("/api/v1/projects?cursor=invalid")
    assert invalid.status_code == 400
    assert invalid.json()["error"]["code"] == "invalid_cursor"
    app.state.engine.dispose()


def test_default_tags_replace_normalize_and_audit(tmp_path: Path) -> None:
    client, app = make_client(tmp_path / "defaults.db")
    project = client.post(
        "/api/v1/projects", json={"name": "P", "slug": "p"}, headers=write_headers(client)
    ).json()
    path = f"/api/v1/projects/{project['id']}/default-tags"
    assert client.put(path, json={"tags": ["IT"]}).status_code == 403
    assert (
        client.put(
            path, json={"tags": ["IT"]}, headers={"Origin": "https://evil.example.test"}
        ).status_code
        == 403
    )
    changed = client.put(
        path, json={"tags": [" Customer Service ", "IT", "it"]}, headers=write_headers(client)
    )
    assert changed.status_code == 200
    assert [(tag["slug"], tag["is_default"]) for tag in changed.json()["tags"]] == [
        ("customer-service", True),
        ("it", True),
    ]
    with app.state.session_factory() as db:
        audit = db.scalar(
            select(AuditEvent).where(AuditEvent.action == "project.default_tags_updated")
        )
        assert audit is not None
        assert audit.details_json == '{"slugs":["customer-service","it"]}'
    invalid = client.put(path, json={"tags": ["Valid", "bad!"]}, headers=write_headers(client))
    assert invalid.status_code == 422 and "tags[1]" in invalid.json()["error"]["message"]
    replaced = client.put(path, json={"tags": ["IT"]}, headers=write_headers(client))
    assert replaced.status_code == 200
    assert {tag["slug"]: tag["is_default"] for tag in replaced.json()["tags"]} == {
        "customer-service": False,
        "it": True,
    }
    with app.state.session_factory() as db:
        assert len(db.scalars(select(Tag)).all()) == 2
    client.post(f"/api/v1/projects/{project['id']}/archive", headers=write_headers(client))
    archived = client.put(path, json={"tags": []}, headers=write_headers(client))
    assert archived.status_code == 409
    app.state.engine.dispose()


def test_unknown_project_error_has_request_id_and_hint(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path / "projects.db")
    for project_id in ("00000000-0000-4000-8000-000000000000", "not-a-uuid"):
        response = client.get(f"/api/v1/projects/{project_id}")
        assert response.status_code == 404
        error = response.json()["error"]
        assert error["code"] == "project_not_found"
        assert error["message"] == "Project not found"
        assert error["request_id"] == response.headers["X-Request-ID"]
        assert "GET /api/v1/projects" in error["details"]["hint"]
        assert project_id not in response.text
