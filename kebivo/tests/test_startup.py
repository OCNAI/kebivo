import logging
import os
import shutil
import sqlite3
import stat
import subprocess
import sys
from pathlib import Path
from typing import BinaryIO

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import event
from sqlalchemy.engine import Engine
from sqlalchemy.exc import OperationalError

from kebivo.settings import Settings, SettingsError
from kebivo.startup import (
    StartupError,
    acquire_instance_lock,
    current_revision,
    main,
    prepare_database,
    remove_interrupted_backups,
    restrict_database_files,
)

BEFORE_HEAD = "0018_star_prompt_dismissal"
HEAD = "0020_import_reports"

BAD_MIGRATION = """
import sqlalchemy as sa
from alembic import op

revision = "0021_broken"
down_revision = "0020_import_reports"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table("broken_table", sa.Column("id", sa.Integer, primary_key=True))
    op.add_column("projects", sa.Column("broken_column", sa.Integer))
    raise RuntimeError("broken migration")


def downgrade() -> None:
    pass
"""


@pytest.fixture
def migrations(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Path, Config]:
    database = tmp_path / "data" / "app.sqlite3"
    database.parent.mkdir()
    # The backup subprocess and migrations/env.py both read DATABASE_URL.
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{database}")
    scripts = tmp_path / "migrations"
    shutil.copytree("migrations", scripts, ignore=shutil.ignore_patterns("__pycache__"))
    config = Config("alembic.ini")
    config.set_main_option("script_location", str(scripts))
    return database, config


def _schema(database: Path) -> list[tuple[str, str, str | None]]:
    with sqlite3.connect(database) as db:
        return db.execute(
            "SELECT type, name, sql FROM sqlite_master ORDER BY type, name"
        ).fetchall()


def test_failed_migration_rolls_back_the_whole_run(
    migrations: tuple[Path, Config],
) -> None:
    database, config = migrations
    command.upgrade(config, BEFORE_HEAD)
    before = _schema(database)
    bad = Path(config.get_main_option("script_location") or "") / "versions" / "0021_broken.py"
    bad.write_text(BAD_MIGRATION)

    with pytest.raises(RuntimeError, match="broken migration"):
        prepare_database(database, config)

    # 0019, 0020 and the broken migration ran in one transaction: nothing stuck.
    assert current_revision(database) == BEFORE_HEAD
    assert _schema(database) == before
    with sqlite3.connect(database) as db:
        assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)

    bad.unlink()
    prepare_database(database, config)
    assert current_revision(database) == HEAD
    with sqlite3.connect(database) as db:
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []


def test_foreign_key_check_reports_an_existing_orphan_as_found(
    migrations: tuple[Path, Config],
) -> None:
    database, config = migrations
    command.upgrade(config, "0017_sample_data")
    with sqlite3.connect(database) as db:
        db.execute("CREATE TABLE orphan_child (parent_id INTEGER REFERENCES projects(id))")
        db.execute("INSERT INTO orphan_child VALUES (999999)")
    with pytest.raises(RuntimeError, match=r"^Migration found a orphan_child row"):
        command.upgrade(config, BEFORE_HEAD)
    assert current_revision(database) == "0017_sample_data"


def test_upgrade_keeps_only_the_latest_checked_backup(
    migrations: tuple[Path, Config],
) -> None:
    database, config = migrations
    command.upgrade(config, BEFORE_HEAD)
    stale = database.with_name("pre-upgrade-0017_sample_data.sqlite3")
    stale.write_bytes(b"old backup")
    personal = database.with_name("pre-upgrade-my-notes.sqlite3")
    personal.write_bytes(b"personal backup")
    # The app runs in WAL mode, so the backup copy gets -wal and -shm files.
    with sqlite3.connect(database) as db:
        db.execute("PRAGMA journal_mode=WAL")

    backup = prepare_database(database, config)

    assert backup == database.with_name(f"pre-upgrade-{BEFORE_HEAD}.sqlite3")
    assert sorted(database.parent.glob("pre-upgrade-*.sqlite3")) == sorted([backup, personal])
    # The backup's temporary copy and its SQLite sidecar files are gone.
    assert list(database.parent.glob(".*")) == []
    assert personal.read_bytes() == b"personal backup"
    with sqlite3.connect(backup) as db:
        assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
    assert current_revision(backup) == BEFORE_HEAD
    assert current_revision(database) == HEAD
    # Already at head: no new backup, the existing one stays.
    assert prepare_database(database, config) is None
    assert sorted(database.parent.glob("pre-upgrade-*.sqlite3")) == sorted([backup, personal])


def test_fresh_database_is_not_backed_up(migrations: tuple[Path, Config]) -> None:
    database, config = migrations
    assert prepare_database(database, config) is None
    assert current_revision(database) == HEAD
    assert list(database.parent.glob("pre-upgrade-*")) == []


def test_newer_database_keeps_the_existing_backup(migrations: tuple[Path, Config]) -> None:
    database, config = migrations
    command.upgrade(config, HEAD)
    with sqlite3.connect(database) as db:
        db.execute("UPDATE alembic_version SET version_num = '0099_from_a_newer_release'")
    for name in (".pre-upgrade-interrupted.tmp", ".app-sqlite-interrupted.tmp"):
        (database.parent / name).write_bytes(b"old temporary backup")
    kept = database.with_name(f"pre-upgrade-{BEFORE_HEAD}.sqlite3")
    kept.write_bytes(b"backup taken before the newer release")

    with pytest.raises(StartupError, match="0099_from_a_newer_release") as caught:
        prepare_database(database, config)

    assert (
        f"or restore {kept} (this loses anything written since then). Nothing was changed."
    ) in str(caught.value)

    assert sorted(database.parent.glob("pre-upgrade-*.sqlite3")) == [kept]


def test_newer_database_stops_startup_without_traceback(
    migrations: tuple[Path, Config],
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    database, config = migrations
    command.upgrade(config, HEAD)
    with sqlite3.connect(database) as db:
        db.execute("UPDATE alembic_version SET version_num = '0099_from_a_newer_release'")
    for name in (".pre-upgrade-interrupted.tmp", ".app-sqlite-interrupted.tmp"):
        (database.parent / name).write_bytes(b"old temporary backup")
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{database}")
    monkeypatch.delenv("DATABASE_PATH", raising=False)
    capsys.readouterr()
    with pytest.raises(SystemExit) as caught:
        main(["true"])
    assert str(caught.value) == (
        "This database was written by a newer Kebivo (revision 0099_from_a_newer_release). "
        "Start that version again, or restore a backup. Nothing was changed."
    )
    assert "Traceback" not in capsys.readouterr().err
    assert not list(database.parent.glob(".*-interrupted.tmp"))


def test_full_disk_during_migration_stops_startup_with_one_line(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    database = tmp_path / "app.sqlite3"
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{database}")
    monkeypatch.delenv("DATABASE_PATH", raising=False)
    full = sqlite3.OperationalError("database or disk is full")
    full.sqlite_errorcode = sqlite3.SQLITE_FULL

    def upgrade(*_args: object) -> None:
        raise OperationalError("CREATE TABLE projects", {}, full)

    monkeypatch.setattr("kebivo.startup.command.upgrade", upgrade)
    # Handlers left by earlier tests may hold a closed capture stream; their
    # "Logging error" traceback is not what this test checks.
    monkeypatch.setattr(logging, "raiseExceptions", False)
    with pytest.raises(SystemExit) as caught:
        main(["true"])
    assert str(caught.value) == (
        f"Not enough free space in {tmp_path} to update the database. "
        "Free space or enlarge the volume, then start again. The database was not changed."
    )
    output = capsys.readouterr()
    assert "Traceback" not in output.err + output.out
    assert "\n" not in str(caught.value)


def test_other_migration_operational_errors_are_not_reported_as_full(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{tmp_path / 'app.sqlite3'}")
    monkeypatch.delenv("DATABASE_PATH", raising=False)
    busy = sqlite3.OperationalError("database is locked")
    busy.sqlite_errorcode = sqlite3.SQLITE_BUSY

    def upgrade(*_args: object) -> None:
        raise OperationalError("CREATE TABLE projects", {}, busy)

    monkeypatch.setattr("kebivo.startup.command.upgrade", upgrade)
    with pytest.raises(OperationalError):
        main(["true"])


@pytest.mark.parametrize("start", [None, BEFORE_HEAD])
def test_full_disk_during_migration_changes_nothing(
    migrations: tuple[Path, Config], start: str | None
) -> None:
    database, config = migrations
    if start is not None:
        command.upgrade(config, start)
    before = _schema(database) if database.exists() else []

    # A real SQLITE_FULL: cap the migration connection at the pages the file has now.
    def cap(dbapi_connection: sqlite3.Connection, _record: object) -> None:
        pages = dbapi_connection.execute("PRAGMA page_count").fetchone()[0]
        dbapi_connection.execute(f"PRAGMA max_page_count = {max(pages, 1)}")

    event.listen(Engine, "connect", cap)
    try:
        with pytest.raises(StartupError, match="The database was not changed"):
            prepare_database(database, config)
    finally:
        event.remove(Engine, "connect", cap)

    assert current_revision(database) == start
    assert (_schema(database) if database.exists() else []) == before
    with sqlite3.connect(database) as db:
        assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
    prepare_database(database, config)
    assert current_revision(database) == HEAD


def test_lock_permission_error_stops_startup_without_traceback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{tmp_path / 'app.sqlite3'}")
    monkeypatch.delenv("DATABASE_PATH", raising=False)

    def deny_lock(*_args: object, **_kwargs: object) -> int:
        raise PermissionError(13, "Permission denied", str(tmp_path / ".kebivo.lock"))

    monkeypatch.setattr("kebivo.startup.os.open", deny_lock)
    with pytest.raises(SystemExit) as caught:
        main(["true"])
    assert "Permission denied" in str(caught.value)
    assert ".kebivo.lock" in str(caught.value)


def test_interrupted_backup_files_are_removed_at_start(tmp_path: Path) -> None:
    for name in (
        ".pre-upgrade-old.tmp",
        ".app-sqlite-old.tmp",
        ".app-sqlite-old.tmp-wal",
        ".app-sqlite-old.tmp-shm",
    ):
        (tmp_path / name).write_bytes(b"large interrupted backup")
    kept = tmp_path / "pre-upgrade-my-notes.sqlite3"
    kept.write_bytes(b"mine")
    remove_interrupted_backups(tmp_path)
    assert sorted(path.name for path in tmp_path.iterdir()) == [kept.name]


def test_failed_backup_stops_before_migrating(
    migrations: tuple[Path, Config], monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    database, config = migrations
    command.upgrade(config, BEFORE_HEAD)
    # The backup subprocess runs sys.executable; make it exit 1.
    monkeypatch.setattr(sys, "executable", shutil.which("false"))

    with pytest.raises(StartupError, match="Pre-upgrade backup failed, not migrating"):
        prepare_database(database, config)

    assert current_revision(database) == BEFORE_HEAD
    assert sorted(path.name for path in database.parent.iterdir()) == ["app.sqlite3"]


def test_full_disk_during_backup_stops_startup_and_removes_partial_copy(
    migrations: tuple[Path, Config],
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    database, config = migrations
    command.upgrade(config, BEFORE_HEAD)
    before = _schema(database)

    def full_backup(
        *_args: object, stdout: BinaryIO, **_kwargs: object
    ) -> subprocess.CompletedProcess[bytes]:
        stdout.write(b"partial backup")
        return subprocess.CompletedProcess(
            [], 28, b"", b"SQLite backup failed: database or disk is full\n"
        )

    monkeypatch.setattr("kebivo.startup.subprocess.run", full_backup)
    capsys.readouterr()
    with pytest.raises(SystemExit) as caught:
        main(["true"])

    assert str(caught.value) == (
        f"Not enough free space in {database.parent} to back up the database before updating it. "
        "Free space or enlarge the volume, then start again. The database was not changed."
    )
    assert "\n" not in str(caught.value)
    output = capsys.readouterr()
    assert "Traceback" not in output.out + output.err
    assert current_revision(database) == BEFORE_HEAD
    assert _schema(database) == before
    assert not list(database.parent.glob(".*.tmp*"))
    assert not list(database.parent.glob("pre-upgrade-*.sqlite3"))


def test_full_disk_in_backup_output_cleanup_keeps_database(
    migrations: tuple[Path, Config], monkeypatch: pytest.MonkeyPatch
) -> None:
    database, config = migrations
    command.upgrade(config, BEFORE_HEAD)

    def no_space(_descriptor: int) -> None:
        raise OSError(28, "No space left on device")

    monkeypatch.setattr("kebivo.startup.os.fsync", no_space)
    with pytest.raises(StartupError, match="Not enough free space"):
        prepare_database(database, config)
    assert current_revision(database) == BEFORE_HEAD
    assert not list(database.parent.glob(".*.tmp*"))


def test_database_path_override_is_the_file_backed_up_and_migrated(
    migrations: tuple[Path, Config], monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    database, config = migrations
    command.upgrade(config, BEFORE_HEAD)
    other = tmp_path / "other.sqlite3"
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{other}")
    monkeypatch.setenv("DATABASE_PATH", str(database))
    with pytest.raises(SettingsError, match="name different files"):
        Settings.from_env()

    # DATABASE_PATH alone: every part of startup and the app uses that file.
    monkeypatch.delenv("DATABASE_URL")
    settings = Settings.from_env()
    assert settings.database_url == f"sqlite:///{database}"
    # Even a caller that passes a different DATABASE_URL gets the checked file migrated.
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{other}")
    backup = prepare_database(Path(settings.database_path), config)

    assert current_revision(database) == HEAD
    with sqlite3.connect(database) as db:
        columns = {row[1] for row in db.execute("PRAGMA table_info(destinations)")}
    assert "digest_weekday" in columns
    assert backup == database.with_name(f"pre-upgrade-{BEFORE_HEAD}.sqlite3")
    assert current_revision(backup) == BEFORE_HEAD
    assert not other.exists()


def test_matching_database_settings_are_accepted(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{tmp_path / 'app.sqlite3'}?timeout=5")
    monkeypatch.setenv("DATABASE_PATH", str(tmp_path / "." / "app.sqlite3"))
    assert Settings.from_env().database_path == str(tmp_path / "." / "app.sqlite3")
    monkeypatch.delenv("DATABASE_PATH")
    Settings.from_env()


def test_startup_rejects_divergence_then_serves_the_upgraded_database(
    migrations: tuple[Path, Config], monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    database, config = migrations
    other = tmp_path / "other.sqlite3"
    command.upgrade(config, BEFORE_HEAD)
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{other}")
    command.upgrade(config, BEFORE_HEAD)

    environment = {**os.environ, "DATABASE_PATH": str(database), "APP_ENV": "test"}
    command_line = [
        sys.executable,
        "-m",
        "kebivo.startup",
        sys.executable,
        "-c",
        "from kebivo.app import create_app; print(create_app().state.engine.url.database)",
    ]
    rejected = subprocess.run(command_line, env=environment, capture_output=True, text=True)
    assert rejected.returncode != 0
    assert "name different files" in rejected.stderr
    assert current_revision(database) == current_revision(other) == BEFORE_HEAD
    assert list(database.parent.glob("pre-upgrade-*.sqlite3")) == []

    environment.pop("DATABASE_URL")
    served = subprocess.run(
        command_line, env=environment, capture_output=True, text=True, check=True
    )
    assert Path(served.stdout.splitlines()[-1]) == database
    assert current_revision(database) == HEAD
    assert current_revision(other) == BEFORE_HEAD
    with sqlite3.connect(database) as db:
        assert "digest_weekday" in {row[1] for row in db.execute("PRAGMA table_info(destinations)")}
    backup = database.with_name(f"pre-upgrade-{BEFORE_HEAD}.sqlite3")
    assert current_revision(backup) == BEFORE_HEAD
    with sqlite3.connect(backup) as db:
        assert "digest_weekday" not in {
            row[1] for row in db.execute("PRAGMA table_info(destinations)")
        }


def test_url_only_query_parameter_backs_up_the_served_database(
    migrations: tuple[Path, Config], monkeypatch: pytest.MonkeyPatch
) -> None:
    database, config = migrations
    command.upgrade(config, BEFORE_HEAD)
    environment = {
        **os.environ,
        "DATABASE_URL": f"sqlite:///{database}?timeout=5",
        "APP_ENV": "test",
    }
    environment.pop("DATABASE_PATH", None)
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "kebivo.startup",
            sys.executable,
            "-c",
            "from kebivo.app import create_app; print(create_app().state.engine.url.database)",
        ],
        env=environment,
        capture_output=True,
        text=True,
        check=True,
    )

    assert Path(result.stdout.splitlines()[-1]) == database
    assert current_revision(database) == HEAD
    with sqlite3.connect(database) as db:
        assert "digest_weekday" in {row[1] for row in db.execute("PRAGMA table_info(destinations)")}
    backup = database.with_name(f"pre-upgrade-{BEFORE_HEAD}.sqlite3")
    assert current_revision(backup) == BEFORE_HEAD
    with sqlite3.connect(backup) as db:
        assert "digest_weekday" not in {
            row[1] for row in db.execute("PRAGMA table_info(destinations)")
        }


def test_url_only_database_with_hash_in_path_upgrades(
    migrations: tuple[Path, Config], monkeypatch: pytest.MonkeyPatch
) -> None:
    _, config = migrations
    database = migrations[0].with_name("my#kebivo.sqlite3")
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{database}")
    command.upgrade(config, BEFORE_HEAD)
    environment = {**os.environ, "APP_ENV": "test"}
    environment.pop("DATABASE_PATH", None)
    subprocess.run(
        [sys.executable, "-m", "kebivo.startup", sys.executable, "-c", "pass"],
        env=environment,
        capture_output=True,
        text=True,
        check=True,
    )

    assert current_revision(database) == HEAD
    backup = database.with_name(f"pre-upgrade-{BEFORE_HEAD}.sqlite3")
    assert current_revision(backup) == BEFORE_HEAD


@pytest.mark.parametrize("uri_key", ["uri", "URI"])
def test_sqlite_uri_mode_stops_before_backup_or_migration(
    migrations: tuple[Path, Config], monkeypatch: pytest.MonkeyPatch, uri_key: str
) -> None:
    database, config = migrations
    command.upgrade(config, BEFORE_HEAD)
    before = _schema(database)
    environment = {
        **os.environ,
        "DATABASE_URL": f"sqlite:///file:{database}?mode=rw&{uri_key}=true",
        "APP_ENV": "test",
    }
    environment.pop("DATABASE_PATH", None)
    result = subprocess.run(
        [sys.executable, "-m", "kebivo.startup", sys.executable, "-c", "pass"],
        env=environment,
        capture_output=True,
        text=True,
    )

    assert result.returncode != 0
    assert "DATABASE_URL SQLite URI mode is not supported" in result.stderr
    assert current_revision(database) == BEFORE_HEAD
    assert _schema(database) == before
    assert list(database.parent.glob("pre-upgrade-*.sqlite3")) == []


def test_directory_fsync_failure_stops_before_pruning_or_migrating(
    migrations: tuple[Path, Config], monkeypatch: pytest.MonkeyPatch
) -> None:
    database, config = migrations
    command.upgrade(config, BEFORE_HEAD)
    stale = database.with_name("pre-upgrade-0017_sample_data.sqlite3")
    stale.write_bytes(b"old backup")
    fsync = os.fsync

    def fail_directory_fsync(descriptor: int) -> None:
        if stat.S_ISDIR(os.fstat(descriptor).st_mode):
            raise OSError("directory fsync failed")
        fsync(descriptor)

    monkeypatch.setattr("kebivo.startup.os.fsync", fail_directory_fsync)
    with pytest.raises(OSError, match="directory fsync failed"):
        prepare_database(database, config)
    assert current_revision(database) == BEFORE_HEAD
    assert stale.exists()


def test_second_lock_on_the_same_directory_fails(tmp_path: Path) -> None:
    first = acquire_instance_lock(tmp_path)
    try:
        with pytest.raises(StartupError) as caught:
            acquire_instance_lock(tmp_path)
        assert str(caught.value) == f"Another Kebivo is already using {tmp_path}; stop it first"
        assert stat.S_IMODE((tmp_path / ".kebivo.lock").stat().st_mode) == 0o600
    finally:
        os.close(first)
    os.close(acquire_instance_lock(tmp_path))


def test_existing_database_files_become_private(tmp_path: Path) -> None:
    database = tmp_path / "app.sqlite3"
    for suffix in ("", "-wal", "-shm"):
        path = tmp_path / f"app.sqlite3{suffix}"
        path.write_bytes(b"")
        path.chmod(0o644)
    restrict_database_files(database)
    for suffix in ("", "-wal", "-shm"):
        assert stat.S_IMODE((tmp_path / f"app.sqlite3{suffix}").stat().st_mode) == 0o600
