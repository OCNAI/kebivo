"""Load existing reports from JSON Lines without routing or delivering them."""

import hashlib
import json
from collections import Counter
from collections.abc import Iterable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, cast
from uuid import uuid4

from pydantic import ValidationError
from sqlalchemy import Table, insert, or_, select
from sqlalchemy.orm import Session

from kebivo.feedback.groups import TEST_EVENT_TAG
from kebivo.feedback.schemas import CorrectionSubmission, FeedbackBase, GapSubmission
from kebivo.feedback.service import normalized_question_hash
from kebivo.feedback.tags import display_tag_v1, normalize_tag_v1
from kebivo.models import (
    AuditEvent,
    FeedbackEvent,
    FeedbackEventTag,
    FeedbackGroup,
    FeedbackGroupHistory,
    FeedbackGroupMember,
    Project,
    Tag,
    now_utc,
)

# Fields of a Kebivo export line that describe the source instance, not the report.
EXPORT_ONLY = {"id", "project_id", "submitted_via", "processing_status", "updated_at", "deliveries"}
GROUP_STATUSES = {"open", "in_progress", "resolved", "dismissed"}
JOIN_METHODS = {"manual_merge", "manual_split", "exact", "semantic"}
# Every invalid line is counted, but only this many messages are kept in memory.
INVALID_KEPT = 20


class ImportFailed(ValueError):
    """The import cannot start (unknown project, unreadable input)."""


class _ImportedGap(GapSubmission):
    source_reference: str | None = None


@dataclass
class _Report:
    line: int
    submission: FeedbackBase
    occurred_at: datetime
    key: tuple[str, ...]
    digest: str
    dated: bool = True
    group_status: str | None = None
    method: str = "exact"


@dataclass
class _Group:
    key: tuple[str, ...]
    reports: list[_Report] = field(default_factory=list)
    existing: FeedbackGroup | None = None


@dataclass
class ImportSummary:
    reports: int = 0
    groups: int = 0
    new_groups: int = 0
    reopened: int = 0
    skipped_retention: int = 0
    retention_cutoff: datetime | None = None
    already_imported: int = 0
    undated: int = 0
    earliest: datetime | None = None
    latest: datetime | None = None
    sha256: str = ""
    project: str = ""
    # When this exact file was imported into the project before; nothing is written.
    previous_import_at: datetime | None = None
    invalid_count: int = 0
    # The first INVALID_KEPT invalid lines.
    invalid: list[tuple[int, str]] = field(default_factory=list)
    top: list[tuple[int, str]] = field(default_factory=list)


def _occurred_at(value: object, now: datetime) -> datetime:
    if not isinstance(value, str):
        raise ValueError("occurred_at must be an ISO 8601 string")
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        raise ValueError("occurred_at must be an ISO 8601 date and time") from None
    try:
        parsed = parsed.replace(tzinfo=UTC) if parsed.tzinfo is None else parsed.astimezone(UTC)
    except (ValueError, OverflowError):
        raise ValueError("occurred_at out of range") from None
    if parsed > now:
        raise ValueError("occurred_at is in the future")
    return parsed


def _validation_message(exc: ValidationError) -> str:
    error = exc.errors()[0]
    where = ".".join(str(part) for part in error["loc"])
    message = str(error["msg"]).removeprefix("Value error, ")
    return f"{where}: {message}" if where else message


def _parse(line_number: int, raw: bytes, project: Project, now: datetime) -> _Report:
    try:
        data = json.loads(raw)
    except (UnicodeDecodeError, ValueError):
        raise ValueError("not valid JSON") from None
    if not isinstance(data, dict):
        raise ValueError("each line must be a JSON object")
    source_group = data.pop("group", None)
    created_at = data.pop("created_at", None)
    for name in EXPORT_ONLY:
        data.pop(name, None)
    data = {name: value for name, value in data.items() if value is not None}
    occurred = data.pop("occurred_at", created_at)
    dated = occurred is not None
    occurred_at = _occurred_at(occurred, now) if dated else now
    data.setdefault("event_type", "knowledge_gap")
    event_type = data["event_type"]
    if event_type == "knowledge_correction":
        model: type[FeedbackBase] = CorrectionSubmission
    elif event_type == "knowledge_gap":
        model = _ImportedGap
    else:
        raise ValueError("event_type must be knowledge_gap or knowledge_correction")
    try:
        submission = model.model_validate(data)
    except ValidationError as exc:
        raise ValueError(_validation_message(exc)) from None
    # Only "Send test event" may mark a report as a test.
    tags = [tag for tag in submission.tags if normalize_tag_v1(tag) != TEST_EVENT_TAG]
    submission = submission.model_copy(update={"tags": tags})
    digest = normalized_question_hash(project.id, event_type, submission.question)
    if isinstance(source_group, dict) and isinstance(source_group.get("id"), str):
        status = source_group.get("status")
        method = source_group.get("match_method")
        return _Report(
            line_number,
            submission,
            occurred_at,
            ("export", event_type, source_group["id"]),
            digest,
            dated,
            status if status in GROUP_STATUSES else None,
            method if method in JOIN_METHODS else "exact",
        )
    return _Report(
        line_number, submission, occurred_at, ("exact", event_type, digest), digest, dated
    )


def find_project(db: Session, reference: str) -> Project:
    project = db.scalar(
        select(Project).where(or_(Project.id == reference, Project.slug == reference))
    )
    if project is None:
        raise ImportFailed(f"No project with id or slug {reference!r}")
    if project.archived_at is not None or not project.is_active:
        raise ImportFailed(f"Project {project.slug} is archived or inactive")
    return project


def _parse_lines(
    project: Project,
    lines: Iterable[bytes],
    cutoff: datetime | None,
    now: datetime,
    summary: ImportSummary,
) -> list[_Group]:
    """Validate every line; no database access, so it runs before the write lock."""
    groups: dict[tuple[str, ...], _Group] = {}
    # Lines keep their line endings, so this is the SHA-256 of the whole file.
    file_hash = hashlib.sha256()
    for number, raw in enumerate(lines, start=1):
        file_hash.update(raw)
        if not raw.strip():
            continue
        try:
            report = _parse(number, raw, project, now)
        except ValueError as exc:
            summary.invalid_count += 1
            if len(summary.invalid) < INVALID_KEPT:
                summary.invalid.append((number, str(exc)))
            continue
        if cutoff is not None and report.occurred_at < cutoff:
            summary.skipped_retention += 1
            continue
        groups.setdefault(report.key, _Group(report.key)).reports.append(report)
    for group in groups.values():
        group.reports.sort(key=lambda report: (report.occurred_at, report.line))
    summary.sha256 = file_hash.hexdigest()
    return list(groups.values())


def _previous_import(db: Session, project: Project, sha256: str) -> datetime | None:
    """When this exact file was last imported into the project, from the audit log."""
    rows = db.execute(
        select(AuditEvent.details_json, AuditEvent.created_at)
        .where(
            AuditEvent.action == "project.imported",
            AuditEvent.subject_type == "project",
            AuditEvent.subject_id == project.id,
        )
        .order_by(AuditEvent.created_at.desc())
    )
    for details, created_at in rows:
        try:
            recorded = json.loads(details).get("sha256")
        except (ValueError, AttributeError):
            continue
        if recorded == sha256:
            return _aware(created_at)
    return None


def _reopens(existing: FeedbackGroup | None, when: datetime) -> bool:
    """A report reopens a resolved group only if it was made after the group was resolved."""
    if existing is None or existing.status != "resolved":
        return False
    return when > _aware(existing.resolved_at or existing.status_changed_at)


def _attach(db: Session, project: Project, groups: list[_Group], summary: ImportSummary) -> None:
    """Drop lines already imported, find each exact key's existing group, fill in the summary.

    Changes ``groups`` in place, so the write sees the same reports the summary counts.
    """
    exact = {(group.key[1], group.key[2]): group for group in groups if group.key[0] == "exact"}
    digests = sorted({report.digest for group in groups for report in group.reports})
    newest: dict[tuple[str, str], tuple[Any, str, str]] = {}
    imported: Counter[tuple[str, datetime, str | None]] = Counter()
    for start in range(0, len(digests), 500):
        rows = db.execute(
            select(
                FeedbackEvent.event_type,
                FeedbackEvent.normalized_question_hash,
                FeedbackEvent.created_at,
                FeedbackEvent.id,
                FeedbackGroupMember.group_id,
                FeedbackEvent.submitted_via,
                FeedbackEvent.conversation_id,
            )
            .join(FeedbackGroupMember, FeedbackGroupMember.event_id == FeedbackEvent.id)
            .where(
                FeedbackEvent.project_id == project.id,
                FeedbackEvent.normalized_question_hash.in_(digests[start : start + 500]),
            )
        )
        for event_type, digest, created_at, event_id, group_id, via, conversation in rows:
            if via == "import":
                imported[(digest, _aware(created_at), conversation)] += 1
            # The same choice as exact intake: the group of the newest earlier report.
            key = (event_type, digest)
            if key in exact and (key not in newest or newest[key][:2] < (created_at, event_id)):
                newest[key] = (created_at, event_id, group_id)
    # A dated line with the same question, time and conversation as an imported report is
    # a line from an earlier import. An undated line can't be matched: it is dated now.
    # Each imported report matches one line, so a longer file keeps its extra copies.
    for group in groups:
        kept = []
        for report in group.reports:
            seen = (report.digest, report.occurred_at, report.submission.conversation_id)
            if report.dated and imported[seen] > 0:
                imported[seen] -= 1
            else:
                kept.append(report)
        summary.already_imported += len(group.reports) - len(kept)
        group.reports = kept
    groups[:] = [group for group in groups if group.reports]
    exact = {key: group for key, group in exact.items() if group.reports}
    ids = sorted({group_id for _, _, group_id in newest.values()})
    loaded: dict[str, FeedbackGroup] = {}
    for start in range(0, len(ids), 500):
        loaded.update(
            (group.id, group)
            for group in db.scalars(
                select(FeedbackGroup).where(FeedbackGroup.id.in_(ids[start : start + 500]))
            )
        )
    for key, (_, _, group_id) in newest.items():
        if key in exact:
            exact[key].existing = loaded[group_id]
    ordered = sorted(groups, key=lambda g: (-len(g.reports), g.reports[0].occurred_at))
    summary.reports = sum(len(group.reports) for group in ordered)
    summary.new_groups = sum(1 for group in ordered if group.existing is None)
    summary.groups = summary.new_groups + len(
        {group.existing.id for group in ordered if group.existing is not None}
    )
    summary.top = [
        (len(group.reports), group.reports[0].submission.question)
        for group in ordered[:10]
        if len(group.reports) > 1
    ]
    # Several keys can share an existing group; it reopens once if any report is later.
    summary.reopened = len(
        {
            group.existing.id
            for group in groups
            if group.existing is not None
            and any(_reopens(group.existing, report.occurred_at) for report in group.reports)
        }
    )
    dated = [report.occurred_at for group in groups for report in group.reports if report.dated]
    summary.undated = summary.reports - len(dated)
    if dated:
        summary.earliest, summary.latest = min(dated), max(dated)


def _tags(db: Session, project: Project, groups: list[_Group]) -> tuple[dict[str, Tag], list[Tag]]:
    names: dict[str, str] = {}
    for group in groups:
        for report in group.reports:
            for tag in report.submission.tags:
                names.setdefault(normalize_tag_v1(tag), tag)
    rows = {tag.slug: tag for tag in db.scalars(select(Tag).where(Tag.project_id == project.id))}
    for slug, name in names.items():
        if slug not in rows:
            rows[slug] = Tag(project_id=project.id, name=display_tag_v1(name), slug=slug)
            db.add(rows[slug])
    db.flush()
    return rows, [tag for tag in rows.values() if tag.is_default and tag.slug != TEST_EVENT_TAG]


def _history(
    group_id: str,
    action: str,
    when: datetime,
    *,
    details: str = '{"source":"import"}',
    from_status: str | None = None,
    to_status: str | None = None,
) -> dict[str, Any]:
    # Every row has the same keys: an executemany compiles its columns from the first row.
    # Every row is marked as imported so the weekly digest never counts it.
    return {
        "id": str(uuid4()),
        "group_id": group_id,
        "origin_group_id": None,
        "action": action,
        "actor_type": "system",
        "actor_admin_id": None,
        "from_status": from_status,
        "to_status": to_status,
        "details_json": details,
        "created_at": when,
    }


def _write(db: Session, project: Project, groups: list[_Group], summary: ImportSummary) -> None:
    now = now_utc()
    tags, defaults = _tags(db, project, groups)
    events: list[dict[str, Any]] = []
    event_tags: list[dict[str, Any]] = []
    new_groups: list[dict[str, Any]] = []
    members: list[dict[str, Any]] = []
    history: list[dict[str, Any]] = []
    for group in groups:
        first = group.reports[0]
        group_id = group.existing.id if group.existing else str(uuid4())
        first_event_id = ""
        for index, report in enumerate(group.reports):
            submission = report.submission
            event_id = str(uuid4())
            when = report.occurred_at
            events.append(
                {
                    "id": event_id,
                    "project_id": project.id,
                    "api_token_id": None,
                    "submitted_via": "import",
                    "event_type": group.key[1],
                    "question": submission.question,
                    "correction": getattr(submission, "correction", None),
                    "previous_answer": submission.previous_answer,
                    "context": submission.context,
                    "source_reference": getattr(submission, "source_reference", None),
                    "agent_id": submission.agent_id,
                    "conversation_id": submission.conversation_id,
                    "source_event_id": submission.source_event_id,
                    "user_reference": submission.user_reference,
                    "metadata_json": json.dumps(
                        submission.metadata,
                        sort_keys=True,
                        separators=(",", ":"),
                        ensure_ascii=False,
                        allow_nan=False,
                    ),
                    "normalized_question_hash": report.digest,
                    "question_hash_version": 2,
                    "idempotency_key": None,
                    "processing_status": "completed",
                    "created_at": when,
                    "updated_at": when,
                }
            )
            submitted = {normalize_tag_v1(tag) for tag in submission.tags}
            for slug in submitted | {tag.slug for tag in defaults}:
                event_tags.append(
                    {
                        "event_id": event_id,
                        "tag_id": tags[slug].id,
                        "from_default": tags[slug].is_default,
                        "from_submission": slug in submitted,
                        "from_admin": False,
                    }
                )
            initial = group.existing is None and index == 0
            existing = group.existing
            reopened = _reopens(existing, when)
            if reopened:
                assert existing is not None
                existing.status = "open"
                existing.resolved_at = None
                existing.status_changed_at = when
            members.append(
                {
                    "event_id": event_id,
                    "group_id": group_id,
                    "match_method": "initial" if initial else report.method,
                    "triggered_reopen": reopened,
                    "added_at": when,
                }
            )
            first_event_id = first_event_id or event_id
            if not initial:
                details = {"event_id": event_id, "method": report.method, "source": "import"}
                history.append(
                    _history(
                        group_id,
                        "occurrence_added",
                        when,
                        details=json.dumps(details, separators=(",", ":")),
                    )
                )
            if reopened:
                history.append(
                    _history(
                        group_id,
                        "status_changed",
                        when,
                        from_status="resolved",
                        to_status="open",
                    )
                )
        last = group.reports[-1].occurred_at
        if group.existing is None:
            status = first.group_status or "open"
            new_groups.append(
                {
                    "id": group_id,
                    "project_id": project.id,
                    "event_type": group.key[1],
                    "representative_event_id": first_event_id,
                    "status": status,
                    "status_changed_at": first.occurred_at if status == "open" else last,
                    "resolved_at": last if status == "resolved" else None,
                    "occurrence_count": len(group.reports),
                    "first_seen_at": first.occurred_at,
                    "last_seen_at": last,
                    "created_at": first.occurred_at,
                    "updated_at": now,
                }
            )
            history.append(_history(group_id, "created", first.occurred_at))
            if status != "open":
                history.append(
                    _history(group_id, "status_changed", last, from_status="open", to_status=status)
                )
        else:
            existing = group.existing
            existing.occurrence_count += len(group.reports)
            seen = [_aware(existing.first_seen_at), _aware(existing.last_seen_at)]
            existing.first_seen_at = min(seen[0], first.occurred_at)
            existing.last_seen_at = max(seen[1], last)
            existing.updated_at = now
    connection = db.connection()
    for model, rows in (
        (FeedbackEvent, events),
        (FeedbackGroup, new_groups),
        (FeedbackEventTag, event_tags),
        (FeedbackGroupMember, members),
        (FeedbackGroupHistory, history),
    ):
        for start in range(0, len(rows), 1000):
            connection.execute(insert(cast(Table, model.__table__)), rows[start : start + 1000])
    db.add(
        AuditEvent(
            actor_type="system",
            action="project.imported",
            subject_type="project",
            subject_id=project.id,
            details_json=json.dumps(
                {
                    "source": "cli",
                    "reports": summary.reports,
                    "groups": summary.groups,
                    "new_groups": summary.new_groups,
                    "reopened": summary.reopened,
                    "skipped_retention": summary.skipped_retention,
                    "invalid_lines": summary.invalid_count,
                    "already_imported": summary.already_imported,
                    "undated": summary.undated,
                    "sha256": summary.sha256,
                },
                sort_keys=True,
            ),
        )
    )


def _aware(value: datetime) -> datetime:
    return value if value.tzinfo else value.replace(tzinfo=UTC)


def run_import(
    db: Session,
    reference: str,
    lines: Iterable[bytes],
    cutoff: datetime | None,
    *,
    dry_run: bool,
) -> ImportSummary:
    """Validate every line, then write the valid ones in one transaction unless ``dry_run``."""
    summary = ImportSummary(retention_cutoff=cutoff)
    try:
        groups = _parse_lines(find_project(db, reference), lines, cutoff, now_utc(), summary)
        db.rollback()
        if not dry_run:
            # Hold the write lock from the group lookup on, so intake cannot split a group.
            db.connection().exec_driver_sql("BEGIN IMMEDIATE")
        project = find_project(db, reference)
        summary.project = project.slug
        summary.previous_import_at = _previous_import(db, project, summary.sha256)
        if summary.previous_import_at is not None:
            db.rollback()
            return summary
        _attach(db, project, groups, summary)
        if dry_run or not groups:
            db.rollback()
            return summary
        _write(db, project, groups, summary)
        db.commit()
    except Exception:
        db.rollback()
        raise
    return summary
