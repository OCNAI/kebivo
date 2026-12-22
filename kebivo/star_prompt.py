"""One-time administrator GitHub star prompt."""

from typing import Any

from fastapi import APIRouter, Request, Response
from sqlalchemy import Select, and_, select
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import ColumnElement

from kebivo.auth import AdminAuth
from kebivo.feedback.groups import TEST_EVENT_TAG
from kebivo.models import FeedbackEvent, FeedbackEventTag, Project, Tag, now_utc


def is_test_event() -> ColumnElement[bool]:
    """Predicate shared by real-report counts and the administrator nudge."""
    return (
        select(FeedbackEventTag.event_id)
        .join(Tag, Tag.id == FeedbackEventTag.tag_id)
        .where(FeedbackEventTag.event_id == FeedbackEvent.id, Tag.slug == TEST_EVENT_TAG)
        .exists()
    )


def real_report() -> ColumnElement[bool]:
    """A report the project's app sent: not an import and not a "Send test event" event.

    ``digest._REAL`` is the raw-SQL copy of this predicate; keep them in step.
    """
    return and_(FeedbackEvent.submitted_via != "import", ~is_test_event())


def own_report_query() -> Select[str]:
    """One report of the administrator's own, imports included, so sample data can step aside."""
    return (
        select(FeedbackEvent.id)
        .join(Project)
        .where(Project.is_sample.is_(False), ~is_test_event())
        .limit(1)
    )


def real_report_query() -> Select[str]:
    """One real report from a project that isn't sample data."""
    return (
        select(FeedbackEvent.id)
        .join(Project)
        .where(Project.is_sample.is_(False), real_report())
        .limit(1)
    )


def install_star_prompt_routes(app: Any) -> None:
    router = APIRouter(prefix="/api/v1/admin/star-prompt", tags=["admin"])

    @router.get("")
    def status(request: Request, auth: AdminAuth) -> dict[str, bool]:
        admin, _, _ = auth
        db: Session = request.state.db
        return {
            "show": admin.star_prompt_dismissed_at is None
            and db.scalar(real_report_query()) is not None
        }

    @router.post("/dismiss", status_code=204)
    def dismiss(request: Request, auth: AdminAuth) -> Response:
        admin, _, _ = auth
        if admin.star_prompt_dismissed_at is None:
            admin.star_prompt_dismissed_at = now_utc()
            db: Session = request.state.db
            db.commit()
        return Response(status_code=204)

    app.include_router(router)
