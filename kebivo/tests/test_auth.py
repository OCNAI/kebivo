import socket
import threading
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
import uvicorn
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import insert, select, update
from starlette.requests import Request

from kebivo import retention
from kebivo.app import create_app
from kebivo.auth import (
    COOKIE_NAME,
    LOGIN_LIMIT,
    LOGIN_SOURCE_LIMIT,
    _digest,
    _peer_ip,
    _private_digest,
    create_admin,
)
from kebivo.models import AdminSession, AdminUser, AuditEvent, Base, LoginAttempt
from kebivo.settings import Settings

ORIGIN = "https://admin.example.test"


def make_client(tmp_path: Path) -> tuple[TestClient, FastAPI]:
    settings = Settings(
        "Kebivo",
        "test",
        "test-secret-key-for-auth-tests-000000",
        str(tmp_path / "auth.db"),
        allowed_origins=(ORIGIN,),
    )
    app = create_app(settings)
    Base.metadata.create_all(app.state.engine)
    with app.state.session_factory() as db:
        create_admin(db, "Admin@Example.test", "long-test-password")
    return TestClient(app, base_url=ORIGIN), app


def test_login_session_cookie_csrf_logout_and_session_revocation(tmp_path: Path) -> None:
    client, app = make_client(tmp_path)
    headers = {"Origin": ORIGIN}
    login = client.post(
        "/api/v1/auth/login",
        json={"email": "admin@example.test", "password": "long-test-password"},
        headers=headers,
    )
    assert login.status_code == 200
    cookie = login.cookies[COOKIE_NAME]
    assert cookie
    assert login.headers["cache-control"] == "no-store"
    set_cookie = login.headers["set-cookie"].lower()
    assert "httponly" in set_cookie and "secure" in set_cookie and "samesite=lax" in set_cookie
    assert "path=/" in set_cookie and "domain=" not in set_cookie
    assert "max-age=28800" in set_cookie
    with app.state.session_factory() as db:
        row = db.scalar(select(AdminSession))
        assert row is not None and row.token_hash == _digest(cookie)
        assert row.token_hash != cookie

    current = client.get("/api/v1/auth/session")
    assert current.status_code == 200
    csrf = current.json()["csrf_token"]
    rejected = client.post("/api/v1/auth/logout", headers=headers)
    assert rejected.status_code == 403
    logout = client.post("/api/v1/auth/logout", headers={**headers, "X-CSRF-Token": csrf})
    assert logout.status_code == 200
    assert "max-age=0" in logout.headers["set-cookie"].lower()
    assert client.get("/api/v1/auth/session").status_code == 401
    with app.state.session_factory() as db:
        row = db.scalar(select(AdminSession))
        assert row is not None and row.revoked_at is not None
        actions = set(db.scalars(select(AuditEvent.action)).all())
        assert {"admin.bootstrap", "admin.login_succeeded", "admin.logout"} <= actions
    app.state.engine.dispose()


def test_origin_is_required_and_no_signup_endpoint_exists(tmp_path: Path) -> None:
    client, app = make_client(tmp_path)
    missing = client.post("/api/v1/auth/login", json={"email": "x@y.test", "password": "anything"})
    assert missing.status_code == 403
    assert ORIGIN in missing.json()["error"]["message"]
    assert client.post("/api/v1/auth/signup", headers={"Origin": ORIGIN}).status_code >= 400
    wrong = client.post(
        "/api/v1/auth/login",
        json={"email": "x@y.test", "password": "anything"},
        headers={"Origin": "https://evil.example.test"},
    )
    assert wrong.status_code == 403
    assert ORIGIN in wrong.json()["error"]["message"]
    assert "evil.example.test" not in wrong.text
    app.state.engine.dispose()


def test_expired_session_and_wrong_origin_are_rejected(tmp_path: Path) -> None:
    client, app = make_client(tmp_path)
    login = client.post(
        "/api/v1/auth/login",
        json={"email": "admin@example.test", "password": "long-test-password"},
        headers={"Origin": ORIGIN},
    )
    assert login.status_code == 200
    with app.state.session_factory.begin() as db:
        row = db.scalar(select(AdminSession))
        assert row is not None
        row.expires_at = datetime.now(UTC) - timedelta(seconds=1)
    assert client.get("/api/v1/auth/session").status_code == 401
    login = client.post(
        "/api/v1/auth/login",
        json={"email": "admin@example.test", "password": "long-test-password"},
        headers={"Origin": ORIGIN},
    )
    assert login.status_code == 200
    wrong = client.post(
        "/api/v1/auth/logout",
        headers={
            "Origin": "https://evil.example.test",
            "X-CSRF-Token": login.json()["csrf_token"],
        },
    )
    assert wrong.status_code == 403
    assert ORIGIN in wrong.json()["error"]["message"]
    assert "evil.example.test" not in wrong.text
    login = client.post(
        "/api/v1/auth/login",
        json={"email": "admin@example.test", "password": "long-test-password"},
        headers={"Origin": ORIGIN},
    )
    assert login.status_code == 200
    active_token_hash = _digest(login.cookies[COOKIE_NAME])
    with app.state.session_factory.begin() as db:
        row = db.scalar(select(AdminSession).where(AdminSession.token_hash == active_token_hash))
        assert row is not None
        row.last_seen_at = datetime.now(UTC) - timedelta(minutes=31)
    assert client.get("/api/v1/auth/session").status_code == 401
    app.state.engine.dispose()


def add_failures(app: FastAPI, email: str, count: int) -> None:
    """Record failures for one email from many addresses, all at the current time."""
    settings = app.state.settings
    now = datetime.now(UTC)
    with app.state.session_factory.begin() as db:
        db.add_all(
            LoginAttempt(
                email=_private_digest(settings, f"email:{email}"),
                ip_address=_private_digest(settings, f"ip:198.51.100.{index}")[:40],
                succeeded=False,
                attempted_at=now,
            )
            for index in range(count)
        )


def login_from(app: FastAPI, address: str, email: str, password: str) -> Any:
    client = TestClient(app, base_url=ORIGIN, client=(address, 50000))
    return client.post(
        "/api/v1/auth/login",
        json={"email": email, "password": password},
        headers={"Origin": ORIGIN},
    )


def test_login_lock_holds_one_address_without_locking_the_account(tmp_path: Path) -> None:
    _, app = make_client(tmp_path)
    for _ in range(5):
        assert login_from(app, "192.0.2.10", "admin@example.test", "wrong").status_code == 401
    limited = login_from(app, "192.0.2.10", "admin@example.test", "wrong")
    assert limited.status_code == 429
    assert 890 <= int(limited.headers["retry-after"]) <= 901
    assert limited.headers["retry-after"] in limited.json()["error"]["message"]
    right = login_from(app, "192.0.2.10", "admin@example.test", "long-test-password")
    assert right.status_code == 429
    elsewhere = login_from(app, "192.0.2.20", "admin@example.test", "long-test-password")
    assert elsewhere.status_code == 200
    app.state.engine.dispose()


def test_one_address_trying_many_emails_is_capped(tmp_path: Path) -> None:
    _, app = make_client(tmp_path)
    for index in range(20):
        response = login_from(app, "192.0.2.10", f"user{index}@example.test", "wrong")
        assert response.status_code == 401
    limited = login_from(app, "192.0.2.10", "admin@example.test", "long-test-password")
    assert limited.status_code == 429 and "retry-after" in limited.headers
    elsewhere = login_from(app, "192.0.2.20", "admin@example.test", "long-test-password")
    assert elsewhere.status_code == 200
    app.state.engine.dispose()


def test_ipv6_login_limit_groups_addresses_in_one_64(tmp_path: Path) -> None:
    _, app = make_client(tmp_path)
    for index in range(LOGIN_SOURCE_LIMIT):
        response = login_from(
            app, f"2001:db8:1:2::{index + 1}", f"user{index}@example.test", "wrong"
        )
        assert response.status_code == 401
    assert login_from(app, "2001:db8:1:2::ff", "other@example.test", "wrong").status_code == 429
    assert login_from(app, "2001:db8:1:3::1", "other@example.test", "wrong").status_code == 401
    app.state.engine.dispose()


def test_ipv4_mapped_login_sources_are_not_grouped(tmp_path: Path) -> None:
    _, app = make_client(tmp_path)
    for index in range(LOGIN_SOURCE_LIMIT):
        response = login_from(app, "::ffff:192.0.2.1", f"user{index}@example.test", "wrong")
        assert response.status_code == 401
    assert login_from(app, "192.0.2.1", "other@example.test", "wrong").status_code == 429
    assert login_from(app, "::ffff:192.0.2.2", "other@example.test", "wrong").status_code == 401
    app.state.engine.dispose()


def test_appending_proxy_spoof_cannot_change_login_bucket(tmp_path: Path) -> None:
    settings = Settings(
        "Kebivo",
        "test",
        "test-secret-key-for-auth-tests-000000",
        str(tmp_path / "proxy-login.db"),
        allowed_origins=(ORIGIN,),
        trusted_proxy_ips=("10.0.0.5",),
    )
    app = create_app(settings)
    Base.metadata.create_all(app.state.engine)
    proxy = TestClient(app, base_url=ORIGIN, client=("10.0.0.5", 50000))

    def attempt(client_ip: str, spoof_ip: str, email: str) -> int:
        return proxy.post(
            "/api/v1/auth/login",
            json={"email": email, "password": "wrong"},
            headers={"Origin": ORIGIN, "X-Forwarded-For": f"{spoof_ip}, {client_ip}"},
        ).status_code

    for index in range(LOGIN_SOURCE_LIMIT):
        assert attempt("203.0.113.9", f"198.51.100.{index + 1}", f"user{index}@example.test") == 401
    assert attempt("203.0.113.9", "203.0.113.10", "other@example.test") == 429
    assert attempt("203.0.113.10", "198.51.100.1", "other@example.test") == 401
    app.state.engine.dispose()


def test_guessing_one_email_from_many_addresses_is_slowed(tmp_path: Path) -> None:
    _, app = make_client(tmp_path)
    for index in range(10):
        response = login_from(app, f"198.51.100.{index}", "admin@example.test", "wrong")
        assert response.status_code == 401
    slowed = login_from(app, "198.51.100.200", "admin@example.test", "wrong")
    assert slowed.status_code == 429 and slowed.headers["retry-after"] == "1"

    settings = app.state.settings
    identity = _private_digest(settings, "email:admin@example.test")
    now = datetime.now(UTC)
    with app.state.session_factory.begin() as db:
        db.add_all(
            LoginAttempt(
                email=identity,
                ip_address=_private_digest(settings, f"ip:203.0.113.{index}")[:40],
                succeeded=False,
                attempted_at=now - timedelta(seconds=30 - index),
            )
            for index in range(20)
        )
    capped = login_from(app, "198.51.100.201", "admin@example.test", "long-test-password")
    assert capped.status_code == 429
    assert 50 <= int(capped.headers["retry-after"]) <= 60

    with app.state.session_factory.begin() as db:
        db.execute(update(LoginAttempt).values(attempted_at=now - timedelta(seconds=61)))
    allowed = login_from(app, "198.51.100.201", "admin@example.test", "long-test-password")
    assert allowed.status_code == 200
    app.state.engine.dispose()


def test_throttled_login_does_not_take_the_write_lock(tmp_path: Path) -> None:
    from sqlalchemy import event

    _, app = make_client(tmp_path)
    for _ in range(5):
        assert login_from(app, "192.0.2.10", "admin@example.test", "wrong").status_code == 401
    statements: list[str] = []

    def record(_conn: Any, _cursor: Any, statement: str, *_args: Any) -> None:
        statements.append(statement)

    event.listen(app.state.engine, "before_cursor_execute", record)
    limited = login_from(app, "192.0.2.10", "admin@example.test", "long-test-password")
    event.remove(app.state.engine, "before_cursor_execute", record)
    assert limited.status_code == 429
    assert statements and not any("BEGIN IMMEDIATE" in sql for sql in statements)
    app.state.engine.dispose()


def test_known_address_skips_the_many_address_delay(tmp_path: Path) -> None:
    _, app = make_client(tmp_path)
    home = "192.0.2.50"
    assert login_from(app, home, "admin@example.test", "long-test-password").status_code == 200
    for index in range(30):
        login_from(app, f"198.51.100.{index}", "admin@example.test", "wrong")
    stranger = login_from(app, "198.51.100.200", "admin@example.test", "long-test-password")
    assert stranger.status_code == 429
    assert login_from(app, home, "admin@example.test", "long-test-password").status_code == 200
    for _ in range(5):
        assert login_from(app, home, "admin@example.test", "wrong").status_code == 401
    assert login_from(app, home, "admin@example.test", "long-test-password").status_code == 429
    app.state.engine.dispose()


def test_known_address_survives_retention(tmp_path: Path) -> None:
    _, app = make_client(tmp_path)
    home = "192.0.2.50"
    assert login_from(app, home, "admin@example.test", "long-test-password").status_code == 200
    with app.state.session_factory.begin() as db:
        db.execute(update(LoginAttempt).values(attempted_at=datetime.now(UTC) - timedelta(days=1)))
    retention.run(app.state.session_factory, app.state.settings)
    add_failures(app, "admin@example.test", 30)
    stranger = login_from(app, "198.51.100.200", "admin@example.test", "long-test-password")
    assert stranger.status_code == 429
    assert login_from(app, home, "admin@example.test", "long-test-password").status_code == 200
    app.state.engine.dispose()


def test_stored_sign_ins_do_not_switch_off_the_lockout(tmp_path: Path) -> None:
    _, app = make_client(tmp_path)
    settings = app.state.settings
    day_ago = datetime.now(UTC) - timedelta(days=1)
    with app.state.session_factory.begin() as db:
        db.execute(
            insert(LoginAttempt),
            [
                {
                    "id": f"signed-in-{index}",
                    "email": _private_digest(settings, f"email:user{index}@example.test"),
                    "ip_address": _private_digest(settings, f"ip:10.0.{index // 250}.1")[:40],
                    "succeeded": True,
                    "attempted_at": day_ago,
                }
                for index in range(20_000)
            ],
        )
    codes = [
        login_from(app, "192.0.2.10", "admin@example.test", "wrong").status_code
        for _ in range(LOGIN_LIMIT + 3)
    ]
    assert codes == [401] * LOGIN_LIMIT + [429] * 3
    app.state.engine.dispose()


def test_failure_cap_never_deletes_stored_sign_ins(tmp_path: Path) -> None:
    _, app = make_client(tmp_path)
    settings = app.state.settings
    now = datetime.now(UTC)
    with app.state.session_factory.begin() as db:
        # The sign-in is the oldest row, so an unfiltered prune would take it first.
        db.execute(
            insert(LoginAttempt),
            [
                {
                    "id": "signed-in",
                    "email": _private_digest(settings, "email:admin@example.test"),
                    "ip_address": _private_digest(settings, "ip:192.0.2.50")[:40],
                    "succeeded": True,
                    "attempted_at": now - timedelta(days=2),
                },
                *(
                    {
                        "id": f"failed-{index}",
                        "email": _private_digest(settings, f"email:user{index}@example.test"),
                        "ip_address": _private_digest(settings, f"ip:10.0.{index // 250}.1")[:40],
                        "succeeded": False,
                        "attempted_at": now - timedelta(days=1),
                    }
                    for index in range(20_000)
                ),
            ],
        )
    assert login_from(app, "192.0.2.10", "admin@example.test", "wrong").status_code == 401
    with app.state.session_factory() as db:
        assert db.get(LoginAttempt, "signed-in") is not None
        failures = db.scalars(select(LoginAttempt.id).where(LoginAttempt.succeeded.is_(False)))
        assert len(failures.all()) == 20_000 - 1_000 + 1
    app.state.engine.dispose()


def test_wrong_origin_without_allowed_origins_points_to_https_or_a_tunnel(
    tmp_path: Path,
) -> None:
    settings = Settings(
        "Kebivo", "test", "test-secret-key-for-auth-tests-000000", str(tmp_path / "lan.db")
    )
    app = create_app(settings)
    Base.metadata.create_all(app.state.engine)
    lan = "http://192.168.1.20:8000"
    client = TestClient(app, base_url=lan)
    for path, body in (
        ("/api/v1/auth/login", {"email": "a@example.test", "password": "long-test-password"}),
        ("/api/v1/auth/setup", {"token": "x", "email": "a@example.test", "password": "x" * 12}),
    ):
        response = client.post(path, json=body, headers={"Origin": lan})
        assert response.status_code == 403
        message = response.json()["error"]["message"]
        assert "HTTPS reverse proxy" in message and "SSH or VPN tunnel" in message
        assert "127.0.0.1" in message and "docs.kebivo.com/self-hosting" in message
        assert "http:// origin" not in message and "APP_ENV" not in message
    app.state.engine.dispose()


def test_password_reset_revokes_existing_sessions(tmp_path: Path) -> None:
    client, app = make_client(tmp_path)
    login = client.post(
        "/api/v1/auth/login",
        json={"email": "admin@example.test", "password": "long-test-password"},
        headers={"Origin": ORIGIN},
    )
    assert login.status_code == 200
    with app.state.session_factory() as db:
        admin = db.scalar(select(AdminUser))
        assert admin is not None
        create_admin(db, admin.email, "replacement-password", reset=True)
        session = db.scalar(select(AdminSession))
        assert session is not None and session.revoked_at is not None
    assert client.get("/api/v1/auth/session").status_code == 401
    app.state.engine.dispose()


def test_password_reset_clears_login_throttle(tmp_path: Path) -> None:
    client, app = make_client(tmp_path)
    for _ in range(5):
        client.post(
            "/api/v1/auth/login",
            json={"email": "admin@example.test", "password": "wrong"},
            headers={"Origin": ORIGIN},
        )
    good = {"email": "admin@example.test", "password": "replacement-password"}
    with app.state.session_factory() as db:
        create_admin(db, "admin@example.test", "replacement-password", reset=True)
    response = client.post("/api/v1/auth/login", json=good, headers={"Origin": ORIGIN})
    assert response.status_code == 200
    app.state.engine.dispose()


def test_forwarded_ip_is_used_only_from_configured_proxy(tmp_path: Path) -> None:
    settings = Settings(
        "Kebivo",
        "test",
        "test-secret-key-for-auth-tests-000000",
        str(tmp_path / "proxy.db"),
        trusted_proxy_ips=("10.0.0.5",),
    )
    app = create_app(settings)
    trusted = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/",
            "headers": [(b"x-forwarded-for", b"203.0.113.9")],
            "client": ("10.0.0.5", 443),
            "app": app,
        }
    )
    untrusted = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/",
            "headers": [(b"x-forwarded-for", b"203.0.113.9")],
            "client": ("10.0.0.6", 443),
            "app": app,
        }
    )
    assert _peer_ip(trusted) == "203.0.113.9"
    assert _peer_ip(untrusted) == "10.0.0.6"
    app.state.engine.dispose()


def test_parallel_wrong_logins_cannot_pass_the_lock_together(tmp_path: Path) -> None:
    from concurrent.futures import ThreadPoolExecutor

    _, app = make_client(tmp_path)
    with ThreadPoolExecutor(max_workers=12) as pool:
        codes = list(
            pool.map(
                lambda _: login_from(app, "192.0.2.10", "admin@example.test", "wrong").status_code,
                range(12),
            )
        )
    assert codes.count(401) == 5 and codes.count(429) == 7
    assert (
        login_from(app, "192.0.2.20", "admin@example.test", "long-test-password").status_code == 200
    )
    with app.state.session_factory() as db:
        outcomes = db.scalars(select(LoginAttempt.succeeded)).all()
        assert sorted(outcomes) == [False] * 5 + [True]
    app.state.engine.dispose()


@pytest.mark.parametrize(
    ("headers", "trusted_proxies", "peer", "expected"),
    [
        ([(b"x-forwarded-for", b"203.0.113.9")], ("10.0.0.5",), "10.0.0.5", "203.0.113.9"),
        (
            [(b"x-forwarded-for", b"198.51.100.4, 203.0.113.9")],
            ("10.0.0.5",),
            "10.0.0.5",
            "203.0.113.9",
        ),
        (
            [(b"x-forwarded-for", b"198.51.100.4"), (b"x-forwarded-for", b"203.0.113.9")],
            ("10.0.0.5",),
            "10.0.0.5",
            "203.0.113.9",
        ),
        (
            [(b"x-forwarded-for", b"198.51.100.4, 203.0.113.9")],
            ("10.0.0.5",),
            "10.0.0.6",
            "10.0.0.6",
        ),
        (
            [(b"x-forwarded-for", b"198.51.100.4, 203.0.113.9, 10.0.0.4")],
            ("10.0.0.5",),
            "10.0.0.5",
            "10.0.0.4",
        ),
        (
            [(b"x-forwarded-for", b"198.51.100.4, 203.0.113.9, 10.0.0.4")],
            ("10.0.0.5", "10.0.0.4"),
            "10.0.0.5",
            "203.0.113.9",
        ),
        (
            [(b"x-forwarded-for", b"198.51.100.4, ::ffff:203.0.113.9, ::FFFF:10.0.0.4")],
            ("10.0.0.5", "10.0.0.4"),
            "::ffff:10.0.0.5",
            "203.0.113.9",
        ),
    ],
)
def test_forwarded_ip_trust_boundary(
    tmp_path: Path,
    headers: list[tuple[bytes, bytes]],
    trusted_proxies: tuple[str, ...],
    peer: str,
    expected: str,
) -> None:
    settings = Settings(
        "Kebivo",
        "test",
        "test-secret-key-for-auth-tests-000000",
        str(tmp_path / "proxy.db"),
        trusted_proxy_ips=trusted_proxies,
    )
    app = create_app(settings)
    request = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/",
            "headers": headers,
            "client": (peer, 443),
            "app": app,
        }
    )
    assert _peer_ip(request) == expected
    app.state.engine.dispose()


@pytest.mark.parametrize(
    ("trusted_proxies", "forwarded"),
    [
        ((), "198.51.100.{number}"),
        (("127.0.0.1",), "198.51.100.{number}, garbage"),
    ],
)
def test_uvicorn_preserves_socket_peer_for_login_limits(
    tmp_path: Path, trusted_proxies: tuple[str, ...], forwarded: str
) -> None:
    settings = Settings(
        "Kebivo",
        "test",
        "test-secret-key-for-auth-tests-000000",
        str(tmp_path / "uvicorn-proxy.db"),
        trusted_proxy_ips=trusted_proxies,
        worker_enabled=False,
    )
    app = create_app(settings)
    Base.metadata.create_all(app.state.engine)
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, log_level="critical", proxy_headers=False))
    thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
    thread.start()
    try:
        for _ in range(100):
            if server.started:
                break
            time.sleep(0.03)
        assert server.started
        with httpx.Client(base_url=f"http://127.0.0.1:{port}") as client:
            codes = [
                client.post(
                    "/api/v1/auth/login",
                    headers={
                        "Origin": f"http://127.0.0.1:{port}",
                        "X-Forwarded-For": forwarded.format(number=number),
                    },
                    json={"email": f"unknown{number}@example.test", "password": "wrong"},
                ).status_code
                for number in range(LOGIN_SOURCE_LIMIT + 1)
            ]
        assert codes == [401] * LOGIN_SOURCE_LIMIT + [429]
    finally:
        server.should_exit = True
        thread.join(timeout=5)
        app.state.engine.dispose()


@pytest.mark.parametrize("surface", ["login", "rest", "mcp"])
@pytest.mark.parametrize(
    ("peer", "trusted_proxy"),
    [("::ffff:10.0.0.5", "10.0.0.5"), ("2001:0db8:0:0:0:0:0:1", "2001:db8::1")],
)
def test_trusted_proxy_matches_however_its_address_is_written(
    tmp_path: Path, surface: str, peer: str, trusted_proxy: str
) -> None:
    settings = Settings.from_env(
        {
            "ENVIRONMENT": "test",
            "SECRET_KEY": "test-secret-key-for-auth-tests-000000",
            "DATABASE_PATH": str(tmp_path / "proxy-forms.db"),
            "ALLOWED_ORIGINS": ORIGIN,
            "TRUSTED_PROXY_IPS": trusted_proxy,
            "FEEDBACK_RATE_LIMIT_PER_IP": "1",
            "WORKER_ENABLED": "false",
        }
    )
    app = create_app(settings)
    Base.metadata.create_all(app.state.engine)
    limit = LOGIN_SOURCE_LIMIT if surface == "login" else 1

    def send(proxy: TestClient, client_ip: str, number: int) -> int:
        headers = {"Origin": ORIGIN, "X-Forwarded-For": f"198.51.100.1, {client_ip}"}
        if surface == "login":
            body = {"email": f"user{number}@example.test", "password": "wrong"}
            return proxy.post("/api/v1/auth/login", json=body, headers=headers).status_code
        if surface == "rest":
            return proxy.post("/api/v1/feedback", json={}, headers=headers).status_code
        headers["Accept"] = "application/json, text/event-stream"
        return proxy.post("/mcp", json={}, headers=headers).status_code

    with TestClient(app, base_url=ORIGIN, client=(peer, 50000)) as proxy:
        codes = [send(proxy, "203.0.113.9", number) for number in range(limit)]
        assert 429 not in codes
        assert send(proxy, "203.0.113.9", limit) == 429
        assert send(proxy, "203.0.113.10", limit + 1) != 429
    app.state.engine.dispose()
