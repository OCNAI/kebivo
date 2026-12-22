import logging
import os
import sqlite3
import threading
import time
from io import StringIO
from pathlib import Path
from typing import Any, cast

import pytest
from fastapi.testclient import TestClient

from kebivo.app import create_app
from kebivo.models import Base
from kebivo.settings import PROXY_WARNING, Settings, SettingsError


def test_liveness_and_readiness(tmp_path: Path) -> None:
    app = create_app(Settings("Kebivo", "test", None, str(tmp_path / "app.db")))
    with TestClient(app) as client:
        live = client.get("/health/live")
        ready = client.get("/health/ready")

    assert live.status_code == 200
    assert live.json() == {"status": "ok"}
    assert ready.status_code == 200
    assert ready.json() == {
        "status": "ok",
        "database": "ok",
        "search": "ok",
        "worker": "disabled",
        "routing_backlog": {"pending_count": 0, "oldest_pending_age_seconds": None},
    }
    assert live.headers["x-request-id"]


def test_readiness_reports_database_failure_but_liveness_stays_up(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = create_app(Settings("Kebivo", "test", None, str(tmp_path / "db" / "file")))

    def locked(path_value: str) -> None:
        raise sqlite3.OperationalError("database is locked")

    with TestClient(app) as client:
        monkeypatch.setattr("kebivo.app._probe_sqlite", locked)
        assert client.get("/health/live").status_code == 200
        response = client.get("/health/ready")

    assert response.status_code == 503
    assert response.json() == {
        "status": "not_ready",
        "database": "unavailable",
        "worker": "disabled",
    }


@pytest.mark.parametrize("mode", [0o500, 0o000], ids=["read-only", "no-access"])
def test_readiness_fails_while_data_directory_is_not_writable(
    tmp_path: Path, caplog: pytest.LogCaptureFixture, mode: int
) -> None:
    if os.geteuid() == 0:
        pytest.skip("root ignores directory permissions")
    data = tmp_path / "data"
    app = create_app(Settings("Kebivo", "test", None, str(data / "app.db"), worker_enabled=False))
    Base.metadata.create_all(app.state.engine)
    with TestClient(app) as client:
        data.chmod(mode)
        try:
            with caplog.at_level(logging.ERROR, logger="kebivo.app"):
                first = client.get("/health/ready")
                second = client.get("/health/ready")
        finally:
            data.chmod(0o700)
        recovered = client.get("/health/ready")

    assert first.status_code == second.status_code == 503
    assert first.json() == {"status": "not_ready", "database": "not_writable", "worker": "disabled"}
    assert [r.getMessage() for r in caplog.records if r.name == "kebivo.app"] == [
        f"Cannot write to {data} as uid {os.getuid()}. Fix: sudo chown -R "
        f"{os.getuid()}:{os.getuid()} <host directory>, drop :ro from the volume, then restart"
    ]
    assert recovered.status_code == 200


def test_concurrent_readiness_probes_log_unwritable_data_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = create_app(Settings("Kebivo", "test", None, str(tmp_path / "app.db")))
    ready = next(r for r in app.routes if getattr(r, "path", None) == "/health/ready")
    both_checked = threading.Barrier(2, timeout=5)
    logged: list[str] = []

    def unwritable(database: Path) -> str:
        both_checked.wait()
        return "Cannot write to /data"

    def slow_error(message: str) -> None:
        time.sleep(0.05)  # widen the window between deciding to log and remembering it
        logged.append(message)

    monkeypatch.setattr("kebivo.app.unwritable_data_message", unwritable)
    monkeypatch.setattr(logging.getLogger("kebivo.app"), "error", slow_error)
    results: list[Any] = []
    threads = [
        threading.Thread(target=lambda: results.append(ready.endpoint()))  # type: ignore[attr-defined]
        for _ in range(2)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert [r.status_code for r in results] == [503, 503]
    assert logged == ["Cannot write to /data"]


def test_readiness_degrades_only_metrics_on_read_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = create_app(Settings("Kebivo", "test", None, str(tmp_path / "app.db")))
    Base.metadata.create_all(app.state.engine)
    connect = sqlite3.connect

    def fail_metrics(*args: Any, **kwargs: Any) -> sqlite3.Connection:
        if kwargs.get("uri"):
            raise sqlite3.OperationalError("database is locked")
        return cast(sqlite3.Connection, connect(*args, **kwargs))

    monkeypatch.setattr("kebivo.app.sqlite3.connect", fail_metrics)
    with TestClient(app) as client:
        response = client.get("/health/ready")
    assert response.status_code == 200
    assert response.json()["database"] == "ok"
    assert response.json()["routing_backlog"] == {
        "pending_count": None,
        "oldest_pending_age_seconds": None,
    }


def test_readiness_reports_corrupt_database(tmp_path: Path) -> None:
    database = tmp_path / "app.db"
    app = create_app(Settings("Kebivo", "test", None, str(database), worker_enabled=False))
    Base.metadata.create_all(app.state.engine)

    with TestClient(app) as client:
        app.state.engine.dispose()
        database.write_bytes(b"not a SQLite database")
        response = client.get("/health/ready")

    assert response.status_code == 503
    assert response.json()["database"] == "unavailable"


def test_readiness_reports_missing_secure_search(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("kebivo.app._probe_fts5", lambda: False)
    with TestClient(create_app(Settings("test", "test", None, ":memory:"))) as client:
        response = client.get("/health/ready")
    assert response.status_code == 503
    assert response.json()["search"] == "unavailable"


def test_request_id_propagates_and_authorization_is_not_logged() -> None:
    app = create_app(Settings("test", "test", None, ":memory:"))
    from kebivo.app import JsonFormatter, _configure_logging

    _configure_logging()
    logger = logging.getLogger("kebivo.request")
    stream = StringIO()
    handler = logging.StreamHandler(stream)
    handler.setFormatter(JsonFormatter())
    logger.addHandler(handler)
    with TestClient(app) as client:
        response = client.get(
            "/health/live?canary=private-query-string-123",
            headers={"X-Request-ID": "trace-123", "Authorization": "Bearer private-token"},
        )
    logger.removeHandler(handler)

    assert response.headers["x-request-id"] == "trace-123"
    rendered_logs = stream.getvalue()
    assert "trace-123" in rendered_logs
    assert "private-token" not in rendered_logs
    assert "authorization" not in rendered_logs.lower()
    assert "private-query-string-123" not in rendered_logs


@pytest.mark.parametrize("secret", [None, "tiny", "changeme"])
def test_production_requires_strong_non_placeholder_secret(secret: str | None) -> None:
    environ = {"APP_ENV": "production"}
    if secret is not None:
        environ["SECRET_KEY"] = secret

    with pytest.raises(SettingsError, match="SECRET_KEY"):
        Settings.from_env(environ)


def test_production_accepts_valid_secret_and_persistent_database() -> None:
    configured = Settings.from_env(
        {"APP_ENV": "production", "SECRET_KEY": "s" * 40, "ENCRYPTION_KEY": "12" * 32}
    )

    assert configured.environment == "production"
    assert configured.secret_key == "s" * 40


def test_production_rejects_non_loopback_http_origin() -> None:
    with pytest.raises(SettingsError, match="HTTPS") as refused:
        Settings.from_env(
            {
                "APP_ENV": "production",
                "SECRET_KEY": "s" * 40,
                "ENCRYPTION_KEY": "12" * 32,
                "ALLOWED_ORIGINS": "http://192.168.1.20:8000",
            }
        )
    message = str(refused.value)
    assert "HTTPS reverse proxy" in message and "SSH or VPN tunnel" in message
    assert "http://127.0.0.1" in message and "docs.kebivo.com/self-hosting" in message
    assert "APP_ENV" not in message


def test_allowed_origins_are_parsed_and_validated() -> None:
    configured = Settings.from_env(
        {
            "ALLOWED_ORIGINS": "https://console.example.invalid, http://localhost:5173,https://console.example.invalid/"
        }
    )
    assert configured.allowed_origins == (
        "https://console.example.invalid",
        "http://localhost:5173",
    )
    with pytest.raises(SettingsError, match="ALLOWED_ORIGINS"):
        Settings.from_env({"ALLOWED_ORIGINS": "https://example.invalid/path"})


def test_reserved_namespaces_have_no_business_routes() -> None:
    paths = {
        path
        for route in create_app(Settings("test", "test", None, ":memory:")).routes
        if (path := getattr(route, "path", None)) is not None
    }

    assert "/api/v1" not in paths
    assert "/mcp" in paths
    assert "/mcp" not in create_app(Settings("test", "test", None, ":memory:")).openapi()["paths"]
    assert "/api/v1/anything" not in paths


def test_api_routes_precede_catchall() -> None:
    routes = create_app(Settings("test", "test", None, ":memory:")).router.routes
    fallback = max(
        i for i, route in enumerate(routes) if getattr(route, "name", None) == "unknown_api"
    )
    assert all(
        (path := getattr(route, "path", None)) is not None and not path.startswith("/api")
        for route in routes[fallback + 1 :]
    )


def test_static_ui_and_dashboard_fallback_keep_api_404_json(tmp_path: Path) -> None:
    dist = Path(__file__).resolve().parents[2] / "frontend" / "dist"
    index = dist / "index.html"
    if not index.is_file():
        pytest.skip("build the frontend before testing static serving")

    with TestClient(create_app(Settings("test", "test", None, ":memory:"))) as client:
        root = client.get("/")
        dashboard = client.get("/dashboard/settings")
        missing_api = [
            client.request(method, path)
            for method, path in (
                ("GET", "/api/v1/not-implemented"),
                ("POST", "/api/v1/not-implemented"),
                ("DELETE", "/api/v1/not-implemented"),
                ("TRACE", "/api/v1/not-implemented"),
                ("POST", "/api"),
            )
        ]
        wrong_method = client.get("/api/v1/feedback")
        multi_method = client.delete("/api/v1/projects")

    assert root.status_code == dashboard.status_code == 200
    assert "text/html" in dashboard.headers["content-type"]
    assert dashboard.text == root.text
    for response in missing_api:
        assert response.status_code == 404
        assert response.json()["error"]["code"] == "not_found"
        assert response.json()["error"]["message"] == "Not Found"
    assert wrong_method.status_code == 405
    assert wrong_method.json()["error"]["code"] == "http_405"
    assert wrong_method.headers["allow"] == "POST"
    assert multi_method.status_code == 405
    assert set(multi_method.headers["allow"].split(", ")) == {"GET", "POST"}


@pytest.mark.parametrize("method", ["GET", "POST"])
def test_double_slash_api_path_is_json_404(method: str) -> None:
    with TestClient(create_app(Settings("test", "test", None, ":memory:"))) as client:
        # A full URL, because "//api" alone would be read as a host name.
        response = client.request(method, "http://testserver//api/v1/groups")
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "not_found"


def test_overlong_path_serves_app_shell_without_error(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    dist = Path(__file__).resolve().parents[2] / "frontend" / "dist"
    if not (dist / "index.html").is_file():
        pytest.skip("build the frontend before testing static serving")

    with TestClient(create_app(Settings("test", "test", None, ":memory:"))) as client:
        root = client.get("/")
        long = client.get("/" + "a" * 5_000)
    assert long.status_code == 200 and long.text == root.text
    assert "Traceback" not in caplog.text and "File name too long" not in caplog.text


@pytest.mark.parametrize(
    ("origins", "proxies", "warns"),
    [
        ("https://feedback.example.org", "", True),
        ("http://127.0.0.1:8000,https://feedback.example.org", "", True),
        ("https://feedback.example.org", "172.17.0.1", False),
        ("https://localhost:8443,https://127.0.0.1", "", False),
        ("http://127.0.0.1:8000", "", False),
        ("", "", False),
    ],
)
def test_proxy_warning(origins: str, proxies: str, warns: bool) -> None:
    configured = Settings.from_env({"ALLOWED_ORIGINS": origins, "TRUSTED_PROXY_IPS": proxies})
    assert configured.proxy_warning == (PROXY_WARNING if warns else None)


def test_proxy_warning_logged_once_at_startup(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    configured = Settings(
        "Kebivo",
        "test",
        None,
        str(tmp_path / "app.db"),
        allowed_origins=("https://feedback.example.org",),
    )
    with TestClient(create_app(configured)):
        pass
    assert caplog.text.count(PROXY_WARNING) == 1
    caplog.clear()
    with TestClient(create_app(Settings("Kebivo", "test", None, str(tmp_path / "b.db")))):
        pass
    assert PROXY_WARNING not in caplog.text


def test_trusted_proxy_ips_are_written_one_way() -> None:
    configured = Settings.from_env(
        {"TRUSTED_PROXY_IPS": " ::ffff:10.0.0.5, 10.0.0.5, 2001:0DB8:0:0:0:0:0:1 "}
    )
    assert configured.trusted_proxy_ips == ("10.0.0.5", "2001:db8::1")


def test_trusted_proxy_cidr_error_names_rejected_entry() -> None:
    with pytest.raises(SettingsError) as error:
        Settings.from_env({"TRUSTED_PROXY_IPS": "10.0.0.5, 10.0.0.0/8"})
    assert str(error.value) == (
        "TRUSTED_PROXY_IPS entry 2 is a CIDR range; "
        "use comma-separated single IP addresses, not CIDR ranges"
    )


@pytest.mark.parametrize(
    ("invalid", "problem"),
    [
        ("my-private-api-token", "invalid"),
        ("fe80::1%my-private-api-token/64", "a CIDR range"),
    ],
)
def test_invalid_proxy_entry_does_not_echo_arbitrary_value(invalid: str, problem: str) -> None:
    with pytest.raises(SettingsError) as error:
        Settings.from_env({"TRUSTED_PROXY_IPS": f"10.0.0.5, {invalid}"})
    assert invalid not in str(error.value)
    assert str(error.value) == (
        f"TRUSTED_PROXY_IPS entry 2 is {problem}; "
        "use comma-separated single IP addresses, not CIDR ranges"
    )
