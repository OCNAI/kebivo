"""Versioned, explicitly allowlisted webhook payload."""

from datetime import UTC, datetime
from typing import Any
from uuid import uuid4


def payload_v1(
    *,
    delivery_id: str,
    event_id: str,
    event_type: str,
    project_id: str,
    project_name: str,
    question: str,
    correction: str | None,
    context: str | None,
    tags: list[str],
    created_at: datetime,
    group_id: str | None = None,
    occurrence_count: int = 1,
    conversation_id: str | None = None,
    source_event_id: str | None = None,
    reopened: bool = False,
    test: bool = False,
) -> dict[str, Any]:
    # 1.1 adds the reporter's own trace IDs; user_reference never leaves Kebivo.
    return {
        "schema_version": "1.1",
        "delivery_id": delivery_id,
        "event_id": event_id,
        "group_id": group_id,
        "event_type": event_type,
        "project": {"id": project_id, "name": project_name},
        "feedback": {
            "question": question,
            "correction": correction,
            "context": context,
            "conversation_id": conversation_id or None,
            "source_event_id": source_event_id or None,
        },
        "tags": tags,
        "occurrence_count": occurrence_count,
        "reopened": reopened,
        "created_at": created_at.replace(tzinfo=created_at.tzinfo or UTC).isoformat(),
        "test": test,
    }


def test_payload() -> dict[str, Any]:
    return payload_v1(
        delivery_id=str(uuid4()),
        event_id=str(uuid4()),
        event_type="knowledge_gap",
        project_id=str(uuid4()),
        project_name="Test project",
        question="Test webhook delivery",
        correction=None,
        context=None,
        tags=[],
        created_at=datetime.now(UTC),
        test=True,
    )


def digest_lines(message: dict[str, Any]) -> tuple[str, list[str]]:
    """Plain-text heading and one line per group, shared by Slack and email."""
    period = message["period"]
    start, end = period["start"][:10], period["end"][:10]
    heading = (
        f"{message['open_group_count']} open groups had new occurrences from {start} to {end}"
        f" · {message['resolved_count']} resolved · {message['reopened_count']} reopened"
    )
    lines = [
        f"{item['occurrences']}× {item['question']} (last seen {item['last_seen_at'][:10]})"
        for item in message["top_groups"]
    ]
    return heading, lines


def digest_silence(message: dict[str, Any]) -> str | None:
    """The line for a project that sent no reports in the period, shared by Slack and email."""
    since = message.get("no_reports_since")
    if not since:
        return None
    return (
        f"No real reports from {message['project']['name']} since {since[:10]}"
        " (test events don't count). If your app should have sent some,"
        " check that it still reaches Kebivo with a valid project token."
    )
