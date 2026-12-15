"""Protocol-neutral feedback validation and durable acceptance."""

import sqlite3
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy.exc import OperationalError
from sqlalchemy.exc import TimeoutError as PoolTimeout
from sqlalchemy.orm import Session, sessionmaker
from starlette.concurrency import run_in_threadpool

from kebivo.feedback.groups import TEST_EVENT_TAG
from kebivo.feedback.schemas import CorrectionSubmission, FeedbackSubmission, GapSubmission
from kebivo.feedback.service import (
    IdempotencyConflict,
    SubmissionResult,
    submit_feedback,
    validate_idempotency_key,
)
from kebivo.feedback.tags import normalize_tag_v1
from kebivo.feedback_limits import FixedWindowLimiter
from kebivo.models import Project
from kebivo.tokens import ProjectTokenPrincipal, ScopeRequired, authorize_feedback


@dataclass(frozen=True)
class NotAuthorized(Exception):
    code: str
    required_scope: str | None = None


@dataclass(frozen=True)
class InvalidSubmission(Exception):
    fields: list[Any]


class InvalidIdempotencyKey(Exception):
    pass


@dataclass(frozen=True)
class RateLimited(Exception):
    retry_after: int


class StorageBusy(Exception):
    """The feedback transaction could not acquire SQLite's writer lock."""


class StorageFull(Exception):
    """SQLite could not write because the data volume is full."""


def _sqlite_error(exc: OperationalError, codes: set[int], messages: set[str]) -> bool:
    original = exc.orig
    if not isinstance(original, sqlite3.OperationalError):
        return False
    code = getattr(original, "sqlite_errorcode", None)
    return (code & 0xFF) in codes if code else str(original).lower() in messages


def _sqlite_busy(exc: OperationalError) -> bool:
    return _sqlite_error(
        exc,
        {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED},
        {"database is locked", "database table is locked"},
    )


def _sqlite_full(exc: OperationalError) -> bool:
    return _sqlite_error(exc, {sqlite3.SQLITE_FULL}, {"database or disk is full"})


async def ingest(
    session_factory: sessionmaker[Session],
    settings: Any,
    limiter: FixedWindowLimiter,
    principal: ProjectTokenPrincipal,
    payload: dict[str, Any],
    idempotency_key: str | None,
    *,
    submitted_via: str,
    client_ip: str,
    apply_ip_limit: bool = True,
    test_event: bool = False,
    _submit: Callable[..., SubmissionResult] = submit_feedback,
) -> SubmissionResult:
    """Authorize, validate, rate-limit, then commit one feedback event."""

    def load_project() -> Project | None:
        with session_factory() as db:
            return db.get(Project, principal.project_id)

    try:
        project = await run_in_threadpool(load_project)
    except PoolTimeout:
        raise StorageBusy from None
    if project is None or not project.is_active or project.archived_at is not None:
        raise NotAuthorized("unauthorized")
    event_type = payload.get("event_type")
    if not isinstance(event_type, str) or event_type not in {
        "knowledge_gap",
        "knowledge_correction",
    }:
        raise InvalidSubmission([{"loc": ("event_type",), "type": "literal_error"}])
    try:
        authorize_feedback(principal, project, event_type)
    except HTTPException as exc:
        raise NotAuthorized(
            "scope_required" if isinstance(exc, ScopeRequired) else "corrections_disabled",
            exc.required_scope if isinstance(exc, ScopeRequired) else None,
        ) from None
    model = CorrectionSubmission if event_type == "knowledge_correction" else GapSubmission
    try:
        submission: FeedbackSubmission = model.model_validate(payload)
    except ValidationError as exc:
        raise InvalidSubmission(exc.errors()) from None
    if not test_event:
        # Only "Send test event" may mark a report as a test; a client's copy is dropped.
        tags = [tag for tag in submission.tags if normalize_tag_v1(tag) != TEST_EVENT_TAG]
        submission = submission.model_copy(update={"tags": tags})
    try:
        key = validate_idempotency_key(idempotency_key)
    except ValueError:
        raise InvalidIdempotencyKey from None
    try:
        if submitted_via == "rest" and apply_ip_limit:
            limiter.check("ip", client_ip, settings.feedback_rate_limit_per_ip)
        if principal.token_id is not None:
            limiter.check("token", principal.token_id, settings.feedback_rate_limit_per_token)
    except HTTPException as exc:
        raise RateLimited(int((exc.headers or {}).get("Retry-After", "1"))) from None

    def persist() -> SubmissionResult:
        for attempt in range(2):
            try:
                with session_factory() as db:
                    # Keep the server's retry budget inside the SDK's default 10 s timeout.
                    connection = db.connection()
                    connection.exec_driver_sql("PRAGMA busy_timeout=1500")
                    return _submit(
                        db,
                        principal,
                        submission,
                        key,
                        window_hours=settings.idempotency_window_hours,
                        submitted_via=submitted_via,
                    )
            except OperationalError as exc:
                if _sqlite_full(exc):
                    raise StorageFull from exc
                if not _sqlite_busy(exc):
                    raise
                if attempt == 1:
                    raise StorageBusy from exc
                time.sleep(0.1 * (attempt + 1))
            except PoolTimeout:
                raise StorageBusy from None
        raise AssertionError("unreachable")

    return await run_in_threadpool(persist)


__all__ = [
    "IdempotencyConflict",
    "InvalidIdempotencyKey",
    "InvalidSubmission",
    "NotAuthorized",
    "RateLimited",
    "StorageBusy",
    "StorageFull",
    "ingest",
]
