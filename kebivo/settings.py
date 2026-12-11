"""Validated environment-backed settings for the foundation phase."""

import ipaddress
import json
import logging
import os
import re
import secrets
import stat
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

from sqlalchemy.engine import make_url
from sqlalchemy.exc import ArgumentError

_DEVELOPMENT_ENCRYPTION_KEY = secrets.token_hex(32)

PROJECT_CONFIG = Path(__file__).resolve().parents[1] / "config" / "project.json"


def _same_database(url_path: str, database_path: str) -> bool:
    if ":memory:" in (url_path, database_path):
        return url_path == database_path
    return Path(url_path).resolve() == Path(database_path).resolve()


def _is_loopback_host(hostname: str | None) -> bool:
    try:
        return ipaddress.ip_address(hostname or "").is_loopback
    except ValueError:
        return hostname in {"localhost", "localhost.localdomain"}


def canonical_ip(value: str) -> str:
    """Write an IP address one way, so a proxy matches however its address is written.

    IPv4-mapped IPv6 (``::ffff:10.0.0.5``) becomes plain IPv4; IPv6 is compressed.
    Raises ValueError when ``value`` is not an IP address.
    """
    address = ipaddress.ip_address(value.strip())
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
        return str(address.ipv4_mapped)
    return str(address)


PROXY_WARNING = (
    "Login limits and rate limits see one address for every client. "
    "List every proxy hop in TRUSTED_PROXY_IPS; appending proxies are supported."
)


class SettingsError(ValueError):
    """Raised when application configuration is missing or invalid."""


@dataclass(frozen=True)
class Settings:
    display_name: str
    environment: str
    secret_key: str | None
    database_path: str
    database_url: str | None = None
    allowed_origins: tuple[str, ...] = ()
    public_url: str | None = None
    trusted_proxy_ips: tuple[str, ...] = ()
    feedback_rate_limit_per_token: int = 120
    feedback_rate_limit_per_ip: int = 300
    gaps_read_rate_limit_per_token: int = 30
    idempotency_window_hours: int = 24
    mcp_enabled: bool = True
    mcp_allowed_hosts: tuple[str, ...] = ()
    encryption_key: str = _DEVELOPMENT_ENCRYPTION_KEY
    encryption_key_previous: str | None = None
    webhook_user_agent: str = "Kebivo-webhook/1"
    worker_enabled: bool = True
    worker_concurrency: int = 4
    llm_max_concurrency: int = 2
    worker_poll_interval_seconds: int = 1
    worker_shutdown_grace_seconds: int = 20
    delivery_retry_schedule_seconds: tuple[int, ...] = (30, 120, 600, 1800, 7200)
    delivery_retry_after_max_seconds: int = 7200
    feedback_retention_days: int = 180
    delivery_log_retention_days: int = 30
    audit_retention_days: int = 90
    file_backed_keys_with_public_access: bool = False

    @property
    def proxy_warning(self) -> str | None:
        """Warn when a public HTTPS origin implies a proxy that is not trusted."""
        if self.trusted_proxy_ips:
            return None
        for origin in self.allowed_origins:
            parsed = urlsplit(origin)
            if parsed.scheme == "https" and not _is_loopback_host(parsed.hostname):
                return PROXY_WARNING
        return None

    @classmethod
    def from_env(cls, environ: Mapping[str, str] | None = None) -> "Settings":
        """Load and validate settings. Secrets are never included in errors."""
        values = dict(os.environ if environ is None else environ)
        secrets_file = values.get("KEBIVO_SECRETS_FILE")
        file_keys_used = False
        if secrets_file and Path(secrets_file).exists():
            path = Path(secrets_file)
            if stat.S_IMODE(path.stat().st_mode) & 0o077:
                logging.getLogger(__name__).warning("Secrets file permissions are wider than 0600")
            try:
                for line in path.read_text(encoding="utf-8").splitlines():
                    name, separator, value = line.partition("=")
                    if separator and name in {"SECRET_KEY", "ENCRYPTION_KEY"}:
                        if not values.get(name, "").strip():
                            file_keys_used = True
                            values[name] = value
                        elif values[name] != value:
                            raise SettingsError(
                                f"{name} differs from the key in KEBIVO_SECRETS_FILE; to change "
                                f"it on purpose, delete the {name} line from {secrets_file}"
                            )
            except OSError:
                raise SettingsError("Could not read KEBIVO_SECRETS_FILE") from None
        try:
            with PROJECT_CONFIG.open(encoding="utf-8") as config_file:
                config = json.load(config_file)
            configured_name = config["display_name"]
        except (OSError, json.JSONDecodeError, KeyError, TypeError) as exc:
            raise SettingsError("config/project.json must define a display_name") from exc

        display_name = values.get("DISPLAY_NAME", configured_name)
        if not isinstance(display_name, str) or not display_name.strip():
            raise SettingsError("DISPLAY_NAME must be a non-empty string")

        environment = values.get("APP_ENV", "development").lower()
        if environment not in {"development", "test", "production"}:
            raise SettingsError("APP_ENV must be development, test, or production")

        secret_key = values.get("SECRET_KEY")
        if environment == "production":
            if not secret_key or len(secret_key) < 32:
                raise SettingsError("SECRET_KEY must contain at least 32 characters in production")
            if secret_key.lower() in {"changeme", "change-me", "secret", "development"}:
                raise SettingsError("SECRET_KEY must not be a known placeholder in production")

        def encryption_key(name: str, required: bool = False) -> str | None:
            value = values.get(name)
            if not value:
                if required:
                    raise SettingsError(f"{name} is required in production")
                return None
            if not re.fullmatch(r"[0-9a-fA-F]{64}", value):
                raise SettingsError(f"{name} must be 64 hex characters")
            if value.lower() in {"0" * 64, "f" * 64, "a" * 64, "1" * 64} or value == secret_key:
                raise SettingsError(f"{name} must not be a placeholder or SECRET_KEY")
            return value.lower()

        current_key = encryption_key("ENCRYPTION_KEY", environment == "production")
        previous_key = encryption_key("ENCRYPTION_KEY_PREVIOUS")
        if current_key is None:
            current_key = _DEVELOPMENT_ENCRYPTION_KEY
            logging.getLogger(__name__).warning("Using an ephemeral development encryption key")
        if previous_key == current_key:
            raise SettingsError("ENCRYPTION_KEY_PREVIOUS must differ from ENCRYPTION_KEY")

        database_url = values.get("DATABASE_URL", "sqlite:///./data/app.sqlite3")
        if not database_url.startswith("sqlite:///"):
            raise SettingsError("DATABASE_URL must use SQLite for this application phase")
        try:
            parsed_url = make_url(database_url)
        except ArgumentError:
            raise SettingsError("DATABASE_URL must be a valid SQLite URL") from None
        if any(key.lower() == "uri" for key in parsed_url.query):
            raise SettingsError("DATABASE_URL SQLite URI mode is not supported")
        url_path = parsed_url.database or ""
        database_path = values.get("DATABASE_PATH", url_path)
        if not database_path.strip():
            raise SettingsError("DATABASE_PATH must be non-empty")
        # SQLAlchemy reads "?" as the start of the query string; "#" is kept.
        if "DATABASE_URL" not in values and "?" in database_path:
            raise SettingsError("DATABASE_PATH must not contain ?")
        if environment == "production" and database_path == ":memory:":
            raise SettingsError("DATABASE_PATH must be persistent in production")
        # Startup, migrations, backups and the app must all use one file.
        if "DATABASE_URL" not in values:
            database_url = (
                "sqlite://" if database_path == ":memory:" else f"sqlite:///{database_path}"
            )
        elif "DATABASE_PATH" in values and not _same_database(url_path, database_path):
            raise SettingsError(
                "DATABASE_PATH and DATABASE_URL name different files; set only DATABASE_URL"
            )

        origins_raw = values.get("ALLOWED_ORIGINS", "")
        allowed_origins = tuple(
            dict.fromkeys(
                origin.strip().rstrip("/") for origin in origins_raw.split(",") if origin.strip()
            )
        )
        for origin in allowed_origins:
            parsed = urlsplit(origin)
            if (
                parsed.scheme not in {"http", "https"}
                or not parsed.netloc
                or parsed.username is not None
                or parsed.password is not None
                or parsed.path
                or parsed.query
                or parsed.fragment
            ):
                raise SettingsError("ALLOWED_ORIGINS must contain comma-separated HTTP(S) origins")
            if environment == "production" and parsed.scheme == "http":
                if not _is_loopback_host(parsed.hostname):
                    raise SettingsError(
                        "Production ALLOWED_ORIGINS must use HTTPS except loopback. Put an "
                        "HTTPS reverse proxy in front of Kebivo and list its https:// origin, "
                        "or reach Kebivo through an SSH or VPN tunnel to http://127.0.0.1. "
                        "See https://docs.kebivo.com/self-hosting/#reverse-proxy-and-tls"
                    )

        public_url = values.get("PUBLIC_URL", "").rstrip("/") or None
        if public_url:
            try:
                parsed = urlsplit(public_url)
                _ = parsed.port
            except ValueError:
                raise SettingsError("PUBLIC_URL must be an HTTPS origin") from None
            if (
                parsed.scheme != "https"
                or not parsed.hostname
                or parsed.username is not None
                or parsed.password is not None
                or parsed.path
                or parsed.query
                or parsed.fragment
                or any(ord(char) < 32 or ord(char) == 127 for char in public_url)
            ):
                raise SettingsError("PUBLIC_URL must be an HTTPS origin")

        proxy_raw = values.get("TRUSTED_PROXY_IPS", "")
        proxy_ips = []
        for position, value in enumerate(proxy_raw.split(","), 1):
            if not value.strip():
                continue
            try:
                proxy_ips.append(canonical_ip(value))
            except ValueError:
                try:
                    ipaddress.ip_network(value.strip(), strict=False)
                except ValueError:
                    entry = str(position)
                else:
                    entry = f"{position} ({value.strip()!r})"
                raise SettingsError(
                    f"TRUSTED_PROXY_IPS entry {entry} is invalid; "
                    "use comma-separated single IP addresses, not CIDR ranges"
                ) from None
        trusted_proxy_ips = tuple(dict.fromkeys(proxy_ips))

        def positive_limit(name: str, default: int) -> int:
            try:
                value = int(values.get(name, str(default)))
            except ValueError as exc:
                raise SettingsError(f"{name} must be a positive integer") from exc
            if value < 1:
                raise SettingsError(f"{name} must be a positive integer")
            return value

        window_hours = positive_limit("IDEMPOTENCY_WINDOW_HOURS", 24)
        if window_hours > 720:
            raise SettingsError("IDEMPOTENCY_WINDOW_HOURS must be at most 720")

        enabled_raw = values.get("MCP_ENABLED", "true").lower()
        if enabled_raw not in {"true", "false"}:
            raise SettingsError("MCP_ENABLED must be true or false")
        hosts = tuple(
            dict.fromkeys(
                h.strip() for h in values.get("MCP_ALLOWED_HOSTS", "").split(",") if h.strip()
            )
        )
        for host in hosts:
            if not re.fullmatch(
                r"(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)(?::(?:[1-9][0-9]{0,4}|\*))?", host
            ):
                raise SettingsError("MCP_ALLOWED_HOSTS must contain valid host[:port] entries")
            port = host.rsplit(":", 1)[-1]
            if port.isdecimal() and int(port) > 65535:
                raise SettingsError("MCP_ALLOWED_HOSTS contains an invalid port")

        def bounded(name: str, default: int, maximum: int) -> int:
            result = positive_limit(name, default)
            if result > maximum:
                raise SettingsError(f"{name} must be between 1 and {maximum}")
            return result

        def retention_days(name: str, default: int) -> int:
            raw = values.get(name, str(default))
            if not re.fullmatch(r"(?:0|[1-9][0-9]*)", raw):
                raise SettingsError(f"{name} must be between 0 and 36500")
            result = int(raw)
            if result > 36500:
                raise SettingsError(f"{name} must be between 0 and 36500")
            return result

        worker_raw = values.get("WORKER_ENABLED", "true").lower()
        if worker_raw not in {"true", "false"}:
            raise SettingsError("WORKER_ENABLED must be true or false")
        schedule_raw = values.get("DELIVERY_RETRY_SCHEDULE_SECONDS", "30,120,600,1800,7200")
        if not re.fullmatch(r"[0-9]+(?:,[0-9]+){0,4}", schedule_raw):
            raise SettingsError(
                "DELIVERY_RETRY_SCHEDULE_SECONDS must contain 1-5 positive integers"
            )
        schedule = tuple(int(part) for part in schedule_raw.split(","))
        if any(part < 1 for part in schedule):
            raise SettingsError(
                "DELIVERY_RETRY_SCHEDULE_SECONDS must contain 1-5 positive integers"
            )

        return cls(
            display_name=display_name,
            environment=environment,
            secret_key=secret_key,
            database_path=database_path,
            database_url=database_url,
            allowed_origins=allowed_origins,
            public_url=public_url,
            trusted_proxy_ips=trusted_proxy_ips,
            feedback_rate_limit_per_token=positive_limit("FEEDBACK_RATE_LIMIT_PER_TOKEN", 120),
            feedback_rate_limit_per_ip=positive_limit("FEEDBACK_RATE_LIMIT_PER_IP", 300),
            gaps_read_rate_limit_per_token=positive_limit("GAPS_READ_RATE_LIMIT_PER_TOKEN", 30),
            idempotency_window_hours=window_hours,
            mcp_enabled=enabled_raw == "true",
            mcp_allowed_hosts=hosts,
            encryption_key=current_key,
            encryption_key_previous=previous_key,
            worker_enabled=worker_raw == "true",
            worker_concurrency=bounded("WORKER_CONCURRENCY", 4, 32),
            llm_max_concurrency=bounded("LLM_MAX_CONCURRENCY", 2, 8),
            worker_poll_interval_seconds=bounded("WORKER_POLL_INTERVAL_SECONDS", 1, 60),
            worker_shutdown_grace_seconds=bounded("WORKER_SHUTDOWN_GRACE_SECONDS", 20, 120),
            delivery_retry_schedule_seconds=schedule,
            delivery_retry_after_max_seconds=positive_limit(
                "DELIVERY_RETRY_AFTER_MAX_SECONDS", 7200
            ),
            feedback_retention_days=retention_days("FEEDBACK_RETENTION_DAYS", 180),
            delivery_log_retention_days=retention_days("DELIVERY_LOG_RETENTION_DAYS", 30),
            audit_retention_days=retention_days("AUDIT_RETENTION_DAYS", 90),
            file_backed_keys_with_public_access=bool(
                file_keys_used and (allowed_origins or public_url)
            ),
        )


if __name__ == "__main__":
    try:
        Settings.from_env()
    except SettingsError as exc:
        raise SystemExit(f"SettingsError: {exc}") from None
