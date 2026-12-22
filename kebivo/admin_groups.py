"""Administrator reads for feedback groups."""

import base64
import binascii
import hashlib
import json
import re
from datetime import UTC, datetime, timedelta
from typing import Any, cast
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy import (
    DateTime,
    Integer,
    and_,
    bindparam,
    case,
    distinct,
    exists,
    func,
    literal,
    or_,
    select,
    text,
    union_all,
)
from sqlalchemy.orm import Session, aliased
from sqlalchemy.sql.elements import ColumnElement

from kebivo.admin_feedback import _iso_utc, _project, serialize_event_detail
from kebivo.auth import AdminAuth
from kebivo.dedup.semantic import returned_since_resolved
from kebivo.errors import error_response
from kebivo.feedback.tags import normalize_tag_v1
from kebivo.models import (
    DedupEvaluation,
    Delivery,
    FeedbackEvent,
    FeedbackEventTag,
    FeedbackGroup,
    FeedbackGroupHistory,
    FeedbackGroupMember,
    FeedbackGroupNote,
    Project,
    Tag,
)
from kebivo.star_prompt import is_test_event, own_report_query, real_report

STATUS_QUERY = Query(default=[])
TAG_QUERY = Query(default=[])

STATUSES = ("open", "in_progress", "resolved", "dismissed")
SORTS = {
    "last_activity_desc": (("last_seen_at", True),),
    "last_activity_asc": (("last_seen_at", False),),
    "occurrences_desc": (("occurrence_count", True), ("last_seen_at", True)),
    "occurrences_asc": (("occurrence_count", False), ("last_seen_at", True)),
    "status": (("status_rank", False), ("last_seen_at", True)),
    "first_reported_desc": (("first_seen_at", True),),
}


def _id(value: str) -> str | None:
    try:
        return str(UUID(value))
    except ValueError:
        return None


def _utc(value: datetime) -> datetime:
    """SQLite stores UTC wall-clock values without an offset."""
    return (value if value.tzinfo else value.replace(tzinfo=UTC)).astimezone(UTC)


def _bad(request: Request, code: str = "validation_error", status: int = 422) -> Any:
    return error_response(status, code, "Invalid group query", request.state.request_id)


def _fts(q: str) -> str | None:
    # Only Unicode word tokens enter MATCH. Quotes and operators in user text are data.
    tokens = re.findall(r"\w+", q, flags=re.UNICODE)
    if not tokens:
        return None
    return " AND ".join(
        '"' + token.replace('"', '""') + '"' + ("*" if i == len(tokens) - 1 else "")
        for i, token in enumerate(tokens)
    )


def _cursor_encode(values: list[Any], group_id: str, digest: str) -> str:
    payload = json.dumps({"v": values, "id": group_id, "h": digest}, separators=(",", ":"))
    return base64.urlsafe_b64encode(payload.encode()).decode().rstrip("=")


def _cursor_decode(cursor: str, digest: str, length: int) -> tuple[list[Any], str] | None:
    try:
        data = json.loads(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
        if (
            not isinstance(data, dict)
            or data.get("h") != digest
            or not isinstance(data.get("v"), list)
            or len(data["v"]) != length
            or any(type(value) is int and not 0 <= value < 2**31 for value in data["v"])
            or not isinstance(data.get("id"), str)
            or _id(data["id"]) != data["id"]
        ):
            return None
        return data["v"], data["id"]
    except (ValueError, OverflowError, UnicodeDecodeError, binascii.Error, TypeError):
        return None


def _group(db: Session, value: str) -> FeedbackGroup | None:
    return db.get(FeedbackGroup, _id(value)) if _id(value) else None


def _reject_bearer(request: Request) -> None:
    if request.headers.get("authorization", "").lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="Authentication required")


def _tag_rows(db: Session, ids: list[str]) -> dict[str, list[dict[str, Any]]]:
    result: dict[str, list[dict[str, Any]]] = {identifier: [] for identifier in ids}
    if not ids:
        return result
    rows = db.execute(
        select(
            FeedbackGroupMember.group_id,
            Tag.slug,
            Tag.name,
            func.sum(FeedbackEventTag.from_default.cast(Integer)),
            func.sum(FeedbackEventTag.from_submission.cast(Integer)),
            func.sum(FeedbackEventTag.from_admin.cast(Integer)),
        )
        .join(FeedbackEventTag, FeedbackEventTag.event_id == FeedbackGroupMember.event_id)
        .join(Tag, Tag.id == FeedbackEventTag.tag_id)
        .where(FeedbackGroupMember.group_id.in_(ids))
        .group_by(FeedbackGroupMember.group_id, Tag.id)
        .order_by(Tag.slug, Tag.id)
    )
    for group_id, slug, name, default, submission, admin in rows:
        result[cast(str, group_id)].append(
            {
                "slug": slug,
                "name": name,
                "provenance_counts": {
                    "from_default": default,
                    "from_submission": submission,
                    "from_admin": admin,
                },
            }
        )
    return result


def _delivery_summaries(db: Session, ids: list[str]) -> dict[str, dict[str, int]]:
    result = {identifier: {"delivered": 0, "in_progress": 0, "failed": 0} for identifier in ids}
    if ids:
        rows = db.execute(
            select(FeedbackGroupMember.group_id, Delivery.status, func.count())
            .join(Delivery, Delivery.event_id == FeedbackGroupMember.event_id)
            .where(
                FeedbackGroupMember.group_id.in_(ids),
                Delivery.status.in_(("delivered", "processing", "failed")),
            )
            .group_by(FeedbackGroupMember.group_id, Delivery.status)
        )
        for group_id, status, count in rows:
            result[group_id]["in_progress" if status == "processing" else status] = count
    return result


def _latest_answers(db: Session, ids: list[str]) -> dict[str, str]:
    """Excerpt of the newest bot answer (``previous_answer``) reported in each group.

    One ``LIMIT 1`` lookup per group on the page, served by the members' (group, added_at)
    index; only the first 281 characters leave SQLite.
    """
    if not ids:
        return {}
    newest = (
        select(func.substr(FeedbackEvent.previous_answer, 1, 281))
        .join(FeedbackGroupMember, FeedbackGroupMember.event_id == FeedbackEvent.id)
        .where(
            FeedbackGroupMember.group_id == FeedbackGroup.id,
            FeedbackEvent.previous_answer.is_not(None),
            FeedbackEvent.previous_answer != "",
        )
        .order_by(FeedbackGroupMember.added_at.desc(), FeedbackGroupMember.event_id.desc())
        .limit(1)
        .correlate(FeedbackGroup)
        .scalar_subquery()
    )
    rows = db.execute(select(FeedbackGroup.id, newest).where(FeedbackGroup.id.in_(ids)))
    return {
        cast(str, group_id): _excerpt(cast(str, answer))
        for group_id, answer in rows
        if answer is not None
    }


def _row(
    group: FeedbackGroup,
    project: Project,
    event: FeedbackEvent,
    tags: list[dict[str, Any]],
    summary: dict[str, int],
    answer: str | None = None,
) -> dict[str, Any]:
    return {
        "id": group.id,
        "project": _project(project),
        "event_type": group.event_type,
        "representative": {"event_id": event.id, "question_excerpt": event.question[:280]},
        "latest_answer_excerpt": answer,
        "tags": [{"slug": tag["slug"], "name": tag["name"]} for tag in tags[:20]],
        "tags_more": len(tags) > 20,
        "status": group.status,
        "occurrence_count": group.occurrence_count,
        "first_seen_at": _iso_utc(group.first_seen_at),
        "last_seen_at": _iso_utc(group.last_seen_at),
        "delivery_summary": summary,
    }


def _reopened() -> ColumnElement[bool]:
    """Open again because an occurrence arrived after it was resolved, and not triaged since."""
    return and_(
        FeedbackGroup.status == "open",
        select(FeedbackGroupHistory.id)
        .where(
            FeedbackGroupHistory.group_id == FeedbackGroup.id,
            FeedbackGroupHistory.origin_group_id.is_(None),
            FeedbackGroupHistory.action == "status_changed",
            FeedbackGroupHistory.actor_type == "system",
            FeedbackGroupHistory.from_status == "resolved",
            FeedbackGroupHistory.created_at >= FeedbackGroup.status_changed_at,
        )
        .exists(),
    )


def _excerpt(text: str, limit: int = 280) -> str:
    """Cut long text to ``limit`` characters, marking the cut with an ellipsis."""
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _reopening_event(db: Session, group_id: str, since: datetime) -> FeedbackEvent | None:
    """The newest report that reopened the group, wherever it falls in the occurrence pages."""
    # CROSS JOIN keeps indexed target history outermost, with one member lookup per event.
    opener_id = db.scalar(
        text(
            "SELECT m.event_id FROM feedback_group_history AS h "
            "CROSS JOIN feedback_group_members AS m "
            "WHERE h.group_id = :group_id AND h.origin_group_id IS NULL "
            "AND h.action = 'occurrence_added' "
            "AND m.event_id = json_extract(h.details_json, '$.event_id') "
            "AND m.group_id = :group_id AND m.triggered_reopen = 1 "
            "AND m.added_at >= :since "
            "ORDER BY m.added_at DESC, m.event_id DESC LIMIT 1"
        ).bindparams(bindparam("since", type_=DateTime(timezone=True))),
        {"group_id": group_id, "since": since},
    )
    return db.get(FeedbackEvent, opener_id) if opener_id else None


def _reopening_report(event: FeedbackEvent | None) -> dict[str, Any] | None:
    if event is None:
        return None
    return {
        "event_id": event.id,
        "question_excerpt": event.question[:280],
        "previous_answer_excerpt": _excerpt(event.previous_answer)
        if event.previous_answer
        else None,
        "received_at": _iso_utc(event.created_at),
    }


# Curly, straight and other quote marks all compare as one.
_QUOTES = str.maketrans(
    dict.fromkeys("'\"`\u2018\u2019\u201a\u201b\u201c\u201d\u201e\u201f\u00ab\u00bb", '"')
)


def _answer_key(answer: str) -> str:
    return " ".join(answer.translate(_QUOTES).casefold().split())


def _answer_changed(
    db: Session, group_id: str, resolved_on: datetime, opener: FeedbackEvent | None
) -> bool | None:
    """Whether ``opener``, the report that reopened the group, got a different answer from
    the bot than the last report before the resolve. None unless both sent
    ``previous_answer``."""
    if opener is None or not opener.previous_answer:
        return None
    before = db.scalar(
        select(FeedbackEvent.previous_answer)
        .join(FeedbackGroupMember, FeedbackGroupMember.event_id == FeedbackEvent.id)
        .where(
            FeedbackGroupMember.group_id == group_id,
            FeedbackGroupMember.added_at < resolved_on,
            ~is_test_event(),
        )
        .order_by(FeedbackGroupMember.added_at.desc(), FeedbackGroupMember.event_id.desc())
        .limit(1)
    )
    if not before:
        return None
    return _answer_key(before) != _answer_key(opener.previous_answer)


# Each word search costs tens of ms on a large project, so the inbox list runs at most this
# many per page, on its first resolved rows that have anything to search. The rest omit the
# count and read as they did before it existed. Each search takes the top hits from the whole
# index and narrows them afterwards.
LIST_SEARCHED_ROWS = 10
LIST_SEARCH_HITS = 1000


def _similar_since_resolved(
    db: Session, resolved: list[tuple[FeedbackGroup, FeedbackEvent]]
) -> dict[str, int]:
    """How many open questions since each resolve may be the same one reworded: the count
    behind the group page's list. One statement finds the groups that have any open group
    first seen after their resolve; the others count 0 without a search. Rows past the first
    ``LIST_SEARCHED_ROWS`` searches are left out."""
    if not resolved:
        return {}
    later = aliased(FeedbackGroup)
    searchable = set(
        db.scalars(
            select(FeedbackGroup.id).where(
                FeedbackGroup.id.in_([group.id for group, _ in resolved]),
                exists().where(
                    later.project_id == FeedbackGroup.project_id,
                    later.event_type == FeedbackGroup.event_type,
                    later.status == "open",
                    later.first_seen_at
                    > func.coalesce(FeedbackGroup.resolved_at, FeedbackGroup.status_changed_at),
                ),
            )
        )
    )
    counts: dict[str, int] = {}
    searches = 0
    for group, event in resolved:
        if group.id not in searchable:
            counts[group.id] = 0
        elif searches < LIST_SEARCHED_ROWS:
            searches += 1
            found = returned_since_resolved(
                db, group, event.question, unscoped_hits=LIST_SEARCH_HITS
            )
            counts[group.id] = len(found)
    return counts


def _reports_since_resolved(
    db: Session, resolved: list[tuple[FeedbackGroup, Project]]
) -> dict[str, int | None]:
    """Real reports from each group's project since it was resolved; zero suggests the
    integration went quiet.

    One statement per project rather than per row: it counts the reports between each pair
    of neighbouring resolve times, so the project's recent history is read once, and the
    count since a resolve is the sum of the buckets after it.
    """
    result: dict[str, int | None] = {}
    by_project: dict[str, dict[str, datetime]] = {}
    for group, project in resolved:
        if project.is_sample:
            result[group.id] = None
        else:
            since = _utc(group.resolved_at or group.status_changed_at)
            by_project.setdefault(project.id, {})[group.id] = since
    for project_id, since_by_group in by_project.items():
        times = sorted(set(since_by_group.values()))
        buckets = []
        for index, since in enumerate(times):
            bucket = select(literal(index), func.count()).where(
                FeedbackEvent.project_id == project_id,
                FeedbackEvent.created_at >= since,
                real_report(),
            )
            if index + 1 < len(times):
                bucket = bucket.where(FeedbackEvent.created_at < times[index + 1])
            buckets.append(bucket)
        counts = {index: count for index, count in db.execute(union_all(*buckets)).all()}
        total, since_time = 0, {}
        for index in reversed(range(len(times))):
            total += counts.get(index, 0)
            since_time[times[index]] = total
        for group_id, since in since_by_group.items():
            result[group_id] = since_time[since]
    return result


def _follow_up(
    db: Session, groups: list[FeedbackGroup], *, with_report: bool = False
) -> dict[str, dict[str, Any]]:
    """Whether a resolved group stayed quiet, and what the administrator changed.
    ``with_report`` adds the report that reopened each group, as the detail page shows."""
    result: dict[str, dict[str, Any]] = {
        group.id: {
            "resolved_at": _iso_utc(group.resolved_at) if group.resolved_at else None,
            "reopened": None,
            "resolution_note": None,
        }
        for group in groups
    }
    candidates = [group for group in groups if group.status in ("open", "resolved")]
    if not candidates:
        return result
    changes = db.execute(
        select(
            FeedbackGroupHistory.group_id,
            FeedbackGroupHistory.created_at,
            FeedbackGroupHistory.actor_type,
            FeedbackGroupHistory.to_status,
        ).where(
            FeedbackGroupHistory.group_id.in_([group.id for group in candidates]),
            # History moved in by a merge describes the source group, not this one.
            FeedbackGroupHistory.origin_group_id.is_(None),
            FeedbackGroupHistory.action == "status_changed",
            or_(
                FeedbackGroupHistory.to_status == "resolved",
                and_(
                    FeedbackGroupHistory.actor_type == "system",
                    FeedbackGroupHistory.from_status == "resolved",
                ),
            ),
        )
    ).all()
    since: dict[str, datetime] = {}
    for group in candidates:
        rows = [(_utc(at), actor, to) for owner, at, actor, to in changes if owner == group.id]
        if group.status == "resolved":
            since[group.id] = _utc(group.resolved_at or group.status_changed_at)
            continue
        reopens = [at for at, actor, to in rows if actor == "system" and to == "open"]
        if not reopens or max(reopens) < _utc(group.status_changed_at):
            continue
        reopened_at = max(reopens)
        resolves = [at for at, _, to in rows if to == "resolved" and at <= reopened_at]
        resolved_on = max(resolves) if resolves else None
        since[group.id] = resolved_on or reopened_at
        new = db.scalar(
            select(func.count())
            .select_from(FeedbackGroupMember)
            .where(
                FeedbackGroupMember.group_id == group.id,
                FeedbackGroupMember.added_at >= since[group.id],
            )
        )
        opener = (
            _reopening_event(db, group.id, since[group.id]) if resolved_on or with_report else None
        )
        reopened_row: dict[str, Any] = {
            "reopened_at": _iso_utc(reopened_at),
            "resolved_at": _iso_utc(resolved_on) if resolved_on else None,
            "new_occurrences": new or 0,
            "answer_changed": _answer_changed(db, group.id, resolved_on, opener)
            if resolved_on
            else None,
        }
        if with_report:
            reopened_row["report"] = _reopening_report(opener)
        result[group.id]["reopened"] = reopened_row
    resolved_ids = [group.id for group in candidates if group.status == "resolved"]
    if resolved_ids:
        # A resolved group only gains later reports by an administrator merge (a matching
        # report reopens it instead), or by "Send test event", which is not a real report.
        later = db.execute(
            select(FeedbackGroupMember.group_id, func.count())
            .join(FeedbackEvent, FeedbackEvent.id == FeedbackGroupMember.event_id)
            .join(FeedbackGroup, FeedbackGroup.id == FeedbackGroupMember.group_id)
            .where(
                FeedbackGroupMember.group_id.in_(resolved_ids),
                FeedbackEvent.created_at
                > func.coalesce(FeedbackGroup.resolved_at, FeedbackGroup.status_changed_at),
                ~is_test_event(),
            )
            .group_by(FeedbackGroupMember.group_id)
        ).all()
        merged = {row[0]: row[1] for row in later}
        for resolved_id in resolved_ids:
            result[resolved_id]["merged_since_resolved"] = merged.get(resolved_id, 0)
    if not since:
        return result
    added = db.execute(
        select(
            FeedbackGroupHistory.group_id,
            FeedbackGroupHistory.created_at,
            func.json_extract(FeedbackGroupHistory.details_json, "$.note_id"),
        )
        .where(
            FeedbackGroupHistory.group_id.in_(list(since)),
            FeedbackGroupHistory.origin_group_id.is_(None),
            FeedbackGroupHistory.action == "note_added",
            func.json_extract(FeedbackGroupHistory.details_json, "$.resolution") == 1,
        )
        .order_by(FeedbackGroupHistory.created_at.desc(), FeedbackGroupHistory.id.desc())
    ).all()
    latest: dict[str, str] = {}
    for group_id, at, note_id in added:
        group_id = cast(str, group_id)
        at = cast(datetime, at)
        note_id = cast(str, note_id)
        if group_id not in latest and _utc(at) >= since[group_id]:
            latest[group_id] = note_id
    notes = {
        note.id: note
        for note in db.scalars(
            select(FeedbackGroupNote).where(FeedbackGroupNote.id.in_(list(latest.values())))
        )
    }
    for group_id, note_id in latest.items():
        note = notes.get(note_id)
        if note is not None:
            result[group_id]["resolution_note"] = {
                "id": note.id,
                "body": note.body,
                "created_at": _iso_utc(note.created_at),
            }
    return result


def install_admin_group_routes(app: Any) -> None:
    router = APIRouter(
        prefix="/api/v1/admin/groups", tags=["admin-groups"], dependencies=[Depends(_reject_bearer)]
    )

    @router.get("")
    def list_groups(
        request: Request,
        auth: AdminAuth,
        project_id: str | None = None,
        event_type: str | None = None,
        status: list[str] = STATUS_QUERY,
        tag: list[str] = TAG_QUERY,
        q: str | None = None,
        first_seen_from: datetime | None = None,
        first_seen_to: datetime | None = None,
        last_seen_from: datetime | None = None,
        last_seen_to: datetime | None = None,
        min_occurrences: int | None = None,
        reopened: bool = False,
        status_changed_from: datetime | None = None,
        sort: str = "last_activity_desc",
        limit: int = Query(50, ge=1, le=100),
        cursor: str | None = None,
    ) -> Any:
        del auth
        if (
            (project_id is not None and _id(project_id) is None)
            or (
                event_type is not None
                and event_type not in {"knowledge_gap", "knowledge_correction"}
            )
            or any(item not in STATUSES for item in status)
            or len(tag) > 10
            or any(not item for item in tag)
            or sort not in SORTS
            or (q is not None and (len(q) > 200 or _fts(q) is None))
            or (min_occurrences is not None and min_occurrences < 1)
        ):
            return _bad(request)
        try:
            tag = [normalize_tag_v1(item) for item in tag]
        except ValueError:
            return _bad(request)
        first_seen_from = _utc(first_seen_from) if first_seen_from else None
        first_seen_to = _utc(first_seen_to) if first_seen_to else None
        last_seen_from = _utc(last_seen_from) if last_seen_from else None
        last_seen_to = _utc(last_seen_to) if last_seen_to else None
        status_changed_from = _utc(status_changed_from) if status_changed_from else None
        filters = {
            "project_id": project_id,
            "event_type": event_type,
            "status": sorted(set(status)),
            "tag": sorted(set(tag)),
            "q": q,
            "first_seen_from": first_seen_from.isoformat() if first_seen_from else None,
            "first_seen_to": first_seen_to.isoformat() if first_seen_to else None,
            "last_seen_from": last_seen_from.isoformat() if last_seen_from else None,
            "last_seen_to": last_seen_to.isoformat() if last_seen_to else None,
            "min_occurrences": min_occurrences,
            "reopened": reopened,
            "status_changed_from": status_changed_from.isoformat() if status_changed_from else None,
            "sort": sort,
        }
        digest = hashlib.sha256(json.dumps(filters, sort_keys=True).encode()).hexdigest()
        rank = case(
            *[(FeedbackGroup.status == value, index) for index, value in enumerate(STATUSES)],
            else_=4,
        )
        columns = {
            "last_seen_at": FeedbackGroup.last_seen_at,
            "first_seen_at": FeedbackGroup.first_seen_at,
            "occurrence_count": FeedbackGroup.occurrence_count,
            "status_rank": rank,
        }
        order = [(columns[name], desc) for name, desc in SORTS[sort]]
        statement = (
            select(FeedbackGroup, Project, FeedbackEvent)
            .join(Project, Project.id == FeedbackGroup.project_id)
            .join(FeedbackEvent, FeedbackEvent.id == FeedbackGroup.representative_event_id)
        )
        if project_id:
            statement = statement.where(FeedbackGroup.project_id == _id(project_id))
        if event_type:
            statement = statement.where(FeedbackGroup.event_type == event_type)
        if status:
            statement = statement.where(FeedbackGroup.status.in_(set(status)))
        if tag:
            tags = sorted(set(tag))
            matching = (
                select(FeedbackGroupMember.group_id)
                .join(FeedbackEventTag, FeedbackEventTag.event_id == FeedbackGroupMember.event_id)
                .join(Tag, Tag.id == FeedbackEventTag.tag_id)
                .where(Tag.slug.in_(tags))
                .group_by(FeedbackGroupMember.group_id)
                .having(func.count(distinct(Tag.slug)) == len(tags))
            )
            statement = statement.where(FeedbackGroup.id.in_(matching))
        if q is not None:
            matching_events = text(
                "SELECT event_id FROM feedback_search WHERE feedback_search MATCH :query"
            )
            matching_groups = select(FeedbackGroupMember.group_id).where(
                FeedbackGroupMember.event_id.in_(matching_events.bindparams(query=_fts(q)))
            )
            statement = statement.where(FeedbackGroup.id.in_(matching_groups))
        for field, lower, upper in (
            (FeedbackGroup.first_seen_at, first_seen_from, first_seen_to),
            (FeedbackGroup.last_seen_at, last_seen_from, last_seen_to),
        ):
            if lower:
                statement = statement.where(field >= lower)
            if upper:
                statement = statement.where(field <= upper)
        if min_occurrences is not None:
            statement = statement.where(FeedbackGroup.occurrence_count >= min_occurrences)
        if reopened:
            statement = statement.where(_reopened())
        if status_changed_from:
            statement = statement.where(FeedbackGroup.status_changed_at >= status_changed_from)
        if cursor is not None:
            point = _cursor_decode(cursor, digest, len(order))
            if point is None:
                return _bad(request, "invalid_cursor", 400)
            values, identifier = point
            try:
                parsed = [
                    _utc(datetime.fromisoformat(value)) if name.endswith("_at") else value
                    for (name, _), value in zip(SORTS[sort], values, strict=True)
                ]
                if any(
                    not isinstance(value, datetime | int) or isinstance(value, bool)
                    for value in parsed
                ):
                    return _bad(request, "invalid_cursor", 400)
            except (TypeError, ValueError, OverflowError):
                return _bad(request, "invalid_cursor", 400)
            prefix: list[ColumnElement[bool]] = []
            branches: list[ColumnElement[bool]] = []
            for (column, descending), value in zip(order, parsed, strict=True):
                branches.append(and_(*prefix, column < value if descending else column > value))
                prefix.append(column == value)
            branches.append(and_(*prefix, FeedbackGroup.id < identifier))
            statement = statement.where(or_(*branches))
        statement = statement.order_by(
            *[column.desc() if descending else column.asc() for column, descending in order],
            FeedbackGroup.id.desc(),
        )
        db: Session = request.state.db
        rows = db.execute(statement.limit(limit + 1)).all()
        page = rows[:limit]
        ids = [group.id for group, _, _ in page]
        tags_by_group = _tag_rows(db, ids)
        summaries = _delivery_summaries(db, ids)
        answers = _latest_answers(db, ids)
        follow = _follow_up(db, [group for group, _, _ in page])
        since_resolved = _reports_since_resolved(
            db, [(group, project) for group, project, _ in page if group.status == "resolved"]
        )
        for group_id, count in since_resolved.items():
            follow[group_id]["reports_since_resolved"] = count
        similar = _similar_since_resolved(
            db, [(group, event) for group, _, event in page if group.status == "resolved"]
        )
        for group_id, count in similar.items():
            follow[group_id]["similar_since_resolved"] = count
        next_cursor = None
        if len(rows) > limit:
            last = page[-1][0]
            values = [
                getattr(last, name).isoformat()
                if name.endswith("_at")
                else STATUSES.index(last.status)
                if name == "status_rank"
                else getattr(last, name)
                for name, _ in SORTS[sort]
            ]
            next_cursor = _cursor_encode(values, last.id, digest)
        return {
            "items": [
                {
                    **_row(
                        group,
                        project,
                        event,
                        tags_by_group[group.id],
                        summaries[group.id],
                        answers.get(group.id),
                    ),
                    **follow[group.id],
                }
                for group, project, event in page
            ],
            "next_cursor": next_cursor,
        }

    @router.get("/summary")
    def summary(
        request: Request,
        auth: AdminAuth,
        project_id: str | None = None,
        sample: str = "include",
    ) -> Any:
        del auth
        if (project_id is not None and _id(project_id) is None) or sample not in (
            "include",
            "auto",
        ):
            return _bad(request)
        db: Session = request.state.db
        # "auto" hides sample projects once the admin has their own reports; the inbox keeps them.
        sample_excluded = sample == "auto" and db.scalar(own_report_query()) is not None
        real_projects = select(Project.id).where(Project.is_sample.is_(False))
        counts = {value: 0 for value in STATUSES}
        totals = select(
            FeedbackGroup.status,
            func.count(),
            func.coalesce(func.sum(FeedbackGroup.occurrence_count), 0),
        ).group_by(FeedbackGroup.status)
        if project_id:
            totals = totals.where(FeedbackGroup.project_id == _id(project_id))
        if sample_excluded:
            totals = totals.where(FeedbackGroup.project_id.in_(real_projects))
        total_groups = total_events = 0
        for status, group_count, event_count in db.execute(totals):
            counts[status] = group_count
            total_groups += group_count
            total_events += event_count
        failed = (
            select(func.count())
            .select_from(Delivery)
            .where(
                Delivery.status == "failed",
                Delivery.updated_at >= datetime.now(UTC) - timedelta(hours=24),
            )
        )
        if project_id:
            failed = failed.where(Delivery.project_id == _id(project_id))
        if sample_excluded:
            failed = failed.where(Delivery.project_id.in_(real_projects))
        week = datetime.now(UTC) - timedelta(days=7)
        follow_counts = select(
            func.count().filter(_reopened()),
            func.count().filter(_reopened(), FeedbackGroup.status_changed_at >= week),
            func.count().filter(
                FeedbackGroup.status == "resolved", FeedbackGroup.status_changed_at >= week
            ),
        ).select_from(FeedbackGroup)
        if project_id:
            follow_counts = follow_counts.where(FeedbackGroup.project_id == _id(project_id))
        if sample_excluded:
            follow_counts = follow_counts.where(FeedbackGroup.project_id.in_(real_projects))
        reopened_total, reopened_week, resolved_week = db.execute(follow_counts).one()
        top_query = select(FeedbackGroup).where(
            FeedbackGroup.status == "open", FeedbackGroup.event_type == "knowledge_gap"
        )
        if project_id:
            top_query = top_query.where(FeedbackGroup.project_id == _id(project_id))
        if sample_excluded:
            top_query = top_query.where(FeedbackGroup.project_id.in_(real_projects))
        top = db.scalars(
            top_query.order_by(
                FeedbackGroup.occurrence_count.desc(),
                FeedbackGroup.last_seen_at.desc(),
                FeedbackGroup.id.asc(),
            ).limit(5)
        ).all()
        projects = {
            project.id: project
            for project in db.scalars(
                select(Project).where(Project.id.in_([g.project_id for g in top]))
            )
        }
        events = {
            event.id: event
            for event in db.scalars(
                select(FeedbackEvent).where(
                    FeedbackEvent.id.in_([g.representative_event_id for g in top])
                )
            )
        }
        tags = _tag_rows(db, [group.id for group in top])
        deliveries = _delivery_summaries(db, [group.id for group in top])
        answers = _latest_answers(db, [group.id for group in top])
        return {
            "total_groups": total_groups,
            "total_events": total_events,
            "groups_by_status": counts,
            "failed_deliveries_last_24h": db.scalar(failed),
            "reopened": reopened_total,
            "last_7d_from": week.isoformat(),
            "resolved_last_7d": resolved_week,
            "reopened_last_7d": reopened_week,
            "sample_excluded": sample_excluded,
            "top_open_gaps": [
                _row(
                    group,
                    projects[group.project_id],
                    events[group.representative_event_id],
                    tags[group.id],
                    deliveries[group.id],
                    answers.get(group.id),
                )
                for group in top
            ],
        }

    @router.get("/{group_id}")
    def detail(group_id: str, request: Request, auth: AdminAuth) -> Any:
        del auth
        db: Session = request.state.db
        group = _group(db, group_id)
        if group is None:
            return error_response(404, "not_found", "Group not found", request.state.request_id)
        project = db.get(Project, group.project_id)
        event = db.get(FeedbackEvent, group.representative_event_id)
        assert project is not None and event is not None
        tags = _tag_rows(db, [group.id])[group.id]
        follow_up = _follow_up(db, [group], with_report=True)[group.id]
        if follow_up["reopened"] is None and group.status == "resolved":
            follow_up["reports_since_resolved"] = _reports_since_resolved(db, [(group, project)])[
                group.id
            ]
        notes = db.scalars(
            select(FeedbackGroupNote)
            .where(FeedbackGroupNote.group_id == group.id)
            .order_by(FeedbackGroupNote.created_at.desc(), FeedbackGroupNote.id.desc())
        ).all()
        return {
            **_row(
                group,
                project,
                event,
                tags,
                _delivery_summaries(db, [group.id])[group.id],
                _latest_answers(db, [group.id]).get(group.id),
            ),
            "representative": {
                "event_id": event.id,
                "question": event.question,
                "question_excerpt": event.question[:280],
            },
            "tags": tags,
            "tags_more": False,
            "status_changed_at": _iso_utc(group.status_changed_at),
            **follow_up,
            "notes": [
                {
                    "id": note.id,
                    "body": note.body,
                    "author_admin_id": note.author_admin_id,
                    "created_at": _iso_utc(note.created_at),
                }
                for note in notes
            ],
        }

    @router.get("/{group_id}/events")
    def events(group_id: str, request: Request, auth: AdminAuth, cursor: str | None = None) -> Any:
        del auth
        db: Session = request.state.db
        group = _group(db, group_id)
        if group is None:
            return error_response(404, "not_found", "Group not found", request.state.request_id)
        statement = (
            select(FeedbackEvent)
            .join(FeedbackGroupMember, FeedbackGroupMember.event_id == FeedbackEvent.id)
            .where(FeedbackGroupMember.group_id == group.id)
        )
        if cursor is not None:
            point = _cursor_decode(cursor, group.id, 1)
            if point is None:
                return _bad(request, "invalid_cursor", 400)
            try:
                at = datetime.fromisoformat(point[0][0])
            except (TypeError, ValueError):
                return _bad(request, "invalid_cursor", 400)
            statement = statement.where(
                or_(
                    FeedbackEvent.created_at > at,
                    and_(FeedbackEvent.created_at == at, FeedbackEvent.id > point[1]),
                )
            )
        rows = db.scalars(
            statement.order_by(FeedbackEvent.created_at, FeedbackEvent.id).limit(21)
        ).all()
        page = rows[:20]
        items = []
        for event in page:
            item = serialize_event_detail(db, event)
            member = db.get(FeedbackGroupMember, event.id)
            assert member is not None
            item["match"] = {
                "method": member.match_method,
                "triggered_reopen": member.triggered_reopen,
            }
            evaluation = db.get(DedupEvaluation, event.id)
            item["semantic"] = (
                {
                    "outcome": evaluation.outcome,
                    "confidence": evaluation.confidence,
                    "reason": evaluation.reason,
                    "error_category": evaluation.error_category,
                }
                if evaluation is not None
                else None
            )
            items.append(item)
        return {
            "items": items,
            "next_cursor": _cursor_encode([page[-1].created_at.isoformat()], page[-1].id, group.id)
            if len(rows) > 20
            else None,
        }

    @router.get("/{group_id}/history")
    def history(group_id: str, request: Request, auth: AdminAuth, cursor: str | None = None) -> Any:
        del auth
        db: Session = request.state.db
        group = _group(db, group_id)
        if group is None:
            return error_response(404, "not_found", "Group not found", request.state.request_id)
        statement = select(FeedbackGroupHistory).where(FeedbackGroupHistory.group_id == group.id)
        if cursor is not None:
            point = _cursor_decode(cursor, group.id, 1)
            if point is None:
                return _bad(request, "invalid_cursor", 400)
            try:
                at = datetime.fromisoformat(point[0][0])
            except (TypeError, ValueError):
                return _bad(request, "invalid_cursor", 400)
            statement = statement.where(
                or_(
                    FeedbackGroupHistory.created_at < at,
                    and_(FeedbackGroupHistory.created_at == at, FeedbackGroupHistory.id < point[1]),
                )
            )
        rows = db.scalars(
            statement.order_by(
                FeedbackGroupHistory.created_at.desc(), FeedbackGroupHistory.id.desc()
            ).limit(51)
        ).all()
        page = rows[:50]
        return {
            "items": [
                {
                    "id": item.id,
                    "action": item.action,
                    "actor_type": item.actor_type,
                    "actor_admin_id": item.actor_admin_id,
                    "origin_group_id": item.origin_group_id,
                    "from_status": item.from_status,
                    "to_status": item.to_status,
                    "details": json.loads(item.details_json),
                    "created_at": _iso_utc(item.created_at),
                }
                for item in page
            ],
            "next_cursor": _cursor_encode([page[-1].created_at.isoformat()], page[-1].id, group.id)
            if len(rows) > 50
            else None,
        }

    app.include_router(router)
