"""Container start: lock the data directory, back up before an upgrade, migrate, run the app.

The lock is an exclusive ``flock`` on ``<data dir>/.kebivo.lock``. Its descriptor is
inherited by the app process through ``exec``, so it is held until the app exits.
"""

import errno
import fcntl
import os
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import quote

from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from alembic.util.exc import CommandError
from sqlalchemy.exc import OperationalError

from kebivo.settings import Settings, SettingsError

LOCK_NAME = ".kebivo.lock"
BACKUP_PREFIX = "pre-upgrade-"
BACKUP_SUFFIX = ".sqlite3"
DATABASE_FILE_SUFFIXES = ("", "-wal", "-shm")
# The trailing "*" also matches SQLite -wal, -shm and -journal sidecars.
TEMPORARY_BACKUP_PATTERNS = (".pre-upgrade-*.tmp", ".app-sqlite-*.tmp*")


class StartupError(RuntimeError):
    pass


def acquire_instance_lock(directory: Path) -> int:
    """Return a descriptor holding the data-directory lock, or fail if another holds it."""
    directory.mkdir(parents=True, exist_ok=True)
    descriptor = os.open(directory / LOCK_NAME, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(descriptor)
        raise StartupError(f"Another Kebivo is already using {directory}; stop it first") from None
    except BaseException:
        os.close(descriptor)
        raise
    return descriptor


def restrict_database_files(database: Path) -> None:
    """Make database files created before umask 077 private to the app user."""
    for suffix in DATABASE_FILE_SUFFIXES:
        path = database.with_name(database.name + suffix)
        try:
            if path.is_file() and path.stat().st_mode & 0o077:
                path.chmod(0o600)
        except OSError:
            # Not ours to change (for example a bind mount owned by another user).
            pass


def current_revision(database: Path) -> str | None:
    """Return the database's Alembic revision, or None for a missing or empty database."""
    if not database.is_file():
        return None
    uri = f"file:{quote(str(database.resolve()))}?mode=ro"
    with sqlite3.connect(uri, uri=True) as db:
        try:
            row = db.execute("SELECT version_num FROM alembic_version LIMIT 1").fetchone()
        except sqlite3.OperationalError as exc:
            if "no such table" in str(exc):
                return None
            raise
    return None if row is None else str(row[0])


def _pinned_environment(database: Path) -> dict[str, str]:
    """The environment with both database settings naming ``database``."""
    return {**os.environ, "DATABASE_URL": f"sqlite:///{database}", "DATABASE_PATH": str(database)}


def _fsync_directory(directory: Path) -> None:
    descriptor = os.open(directory, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def remove_interrupted_backups(directory: Path) -> None:
    """Remove temporary backup files left by an interrupted previous start."""
    for pattern in TEMPORARY_BACKUP_PATTERNS:
        for path in directory.glob(pattern):
            path.unlink(missing_ok=True)


def backup_before_upgrade(database: Path, revision: str, known: set[str]) -> Path:
    """Write a checked backup next to the database and remove older pre-upgrade backups."""
    target = database.with_name(f"{BACKUP_PREFIX}{revision}{BACKUP_SUFFIX}")
    descriptor, name = tempfile.mkstemp(prefix=".pre-upgrade-", suffix=".tmp", dir=database.parent)
    temporary = Path(name)
    try:
        with os.fdopen(descriptor, "wb") as output:
            result = subprocess.run(
                [sys.executable, "-m", "scripts.sqlite_maintenance", "backup"],
                env=_pinned_environment(database),
                stdout=output,
                stderr=subprocess.PIPE,
                text=False,
                check=False,
            )
            output.flush()
            os.fsync(output.fileno())
        if result.returncode != 0:
            detail = result.stderr.decode(errors="replace").strip() or f"exit {result.returncode}"
            if result.returncode == errno.ENOSPC:
                raise StartupError(_backup_disk_full_message(database))
            raise StartupError(f"Pre-upgrade backup failed, not migrating: {detail}")
        os.replace(temporary, target)
        _fsync_directory(database.parent)
    finally:
        temporary.unlink(missing_ok=True)
    known_backups = {f"{BACKUP_PREFIX}{item}{BACKUP_SUFFIX}" for item in known}
    for old in database.parent.glob(f"{BACKUP_PREFIX}*{BACKUP_SUFFIX}"):
        if old != target and old.name in known_backups:
            old.unlink(missing_ok=True)
    _fsync_directory(database.parent)
    return target


def prepare_database(database: Path, config: Config) -> Path | None:
    """Back up a database that is behind head, then migrate. Return the backup path."""
    revision = current_revision(database)
    scripts = ScriptDirectory.from_config(config)
    head = scripts.get_current_head()
    known = {script.revision for script in scripts.walk_revisions()}
    # Migrate the file that was checked and backed up, whatever DATABASE_URL says.
    config.attributes["database_url"] = f"sqlite:///{database}"
    if revision is not None and revision not in known:
        # From a newer release. Stop before Alembic, and before a backup that would prune
        # the copy taken before that upgrade.
        copies = sorted(
            path.name
            for path in database.parent.glob(f"{BACKUP_PREFIX}*{BACKUP_SUFFIX}")
            if path.name[len(BACKUP_PREFIX) : -len(BACKUP_SUFFIX)] in known
        )
        restore = (
            f"restore {database.parent / copies[-1]} (this loses anything written since then)"
            if copies
            else "restore a backup"
        )
        raise StartupError(
            f"This database was written by a newer Kebivo (revision {revision}). "
            f"Start that version again, or {restore}. Nothing was changed."
        )
    backup = None
    if revision is not None and revision != head:
        try:
            backup = backup_before_upgrade(database, revision, known)
        except (OSError, sqlite3.Error) as exc:
            if not _disk_full(exc):
                raise
            raise StartupError(_backup_disk_full_message(database)) from None
        print(f"Kebivo: backed up the database before upgrading to {backup}", flush=True)
    try:
        command.upgrade(config, "head")
    except OperationalError as exc:
        if not _disk_full(exc):
            raise
        # Migrations run in one transaction, so SQLite rolled all of it back.
        raise StartupError(
            f"Not enough free space in {database.parent} to update the database. "
            "Free space or enlarge the volume, then start again. The database was not changed."
        ) from None
    return backup


def _backup_disk_full_message(database: Path) -> str:
    return (
        f"Not enough free space in {database.parent} to back up the database before updating it. "
        "Free space or enlarge the volume, then start again. The database was not changed."
    )


def _disk_full(exc: BaseException) -> bool:
    if isinstance(exc, OperationalError):
        return isinstance(exc.orig, BaseException) and _disk_full(exc.orig)
    if isinstance(exc, OSError):
        return exc.errno == errno.ENOSPC
    if not isinstance(exc, sqlite3.Error):
        return False
    code = getattr(exc, "sqlite_errorcode", None)
    if code is not None:
        return bool(code & 0xFF == sqlite3.SQLITE_FULL)
    return str(exc).lower() == "database or disk is full"


def main(argv: list[str]) -> None:
    if not argv:
        raise SystemExit("Usage: python -m kebivo.startup <command> [args...]")
    try:
        database = Path(Settings.from_env().database_path).resolve()
        lock = acquire_instance_lock(database.parent)
        remove_interrupted_backups(database.parent)
        restrict_database_files(database)
        prepare_database(database, Config("alembic.ini"))
    except (StartupError, SettingsError, CommandError, PermissionError) as exc:
        raise SystemExit(str(exc)) from None
    os.set_inheritable(lock, True)
    os.execvp(argv[0], argv)


if __name__ == "__main__":
    main(sys.argv[1:])
