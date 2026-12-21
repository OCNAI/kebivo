"""The inbox list stays fast on a large project while it counts reworded returns.

The count and search-call assertions guard the per-page search bound without depending on load.
``test_reworded_return`` checks that the list uses the unscoped search.
"""

import random
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from sqlalchemy import text

from kebivo.admin_groups import LIST_SEARCHED_ROWS
from kebivo.dedup.semantic import returned_since_resolved
from kebivo.tests.test_reworded_return import setup

REPORTS = 20_000
VOCABULARY = (
    "api key rotate domain verify subscription plan billing invoice export data delete account "
    "password reset login webhook token project team member invite refund shipping order status "
    "dashboard report upload file limit quota storage region support contact"
).split()


def _seed(app: FastAPI, project_id: str) -> None:
    """Half the reports resolved, half open and first seen after every resolve: each resolved
    row has every open group to search, the worst case for the inbox's reworded count."""
    rng = random.Random(1)
    start = datetime(2026, 1, 1, tzinfo=UTC)
    events, groups, members = [], [], []
    for index in range(REPORTS):
        event_id, group_id = str(uuid.uuid4()), str(uuid.uuid4())
        words = " ".join(rng.choices(VOCABULARY, k=rng.randint(3, 8)))
        at = (start + timedelta(minutes=index)).isoformat(sep=" ")
        resolved = index < REPORTS // 2
        events.append({"id": event_id, "project": project_id, "q": f"How do I {words}?", "at": at})
        groups.append(
            {
                "id": group_id,
                "project": project_id,
                "event": event_id,
                "status": "resolved" if resolved else "open",
                "at": at,
                "resolved_at": at if resolved else None,
            }
        )
        members.append({"event": event_id, "group": group_id, "at": at})
    with app.state.engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO feedback_events (id, project_id, submitted_via, event_type, question,"
                " metadata_json, normalized_question_hash, question_hash_version,"
                " processing_status, created_at, updated_at) VALUES (:id, :project, 'rest',"
                " 'knowledge_gap', :q, '{}', :id, 1, 'completed', :at, :at)"
            ),
            events,
        )
        connection.execute(
            text(
                "INSERT INTO feedback_groups (id, project_id, event_type, representative_event_id,"
                " status, status_changed_at, resolved_at, occurrence_count, first_seen_at,"
                " last_seen_at, created_at, updated_at) VALUES (:id, :project, 'knowledge_gap',"
                " :event, :status, :at, :resolved_at, 1, :at, :at, :at, :at)"
            ),
            groups,
        )
        connection.execute(
            text(
                "INSERT INTO feedback_group_members (event_id, group_id, match_method,"
                " triggered_reopen, added_at) VALUES (:event, :group, 'exact', 0, :at)"
            ),
            members,
        )


def test_inbox_list_with_resolved_rows_is_fast_on_a_large_project(tmp_path: Path) -> None:
    client, app, project, _ = setup(tmp_path)
    _seed(app, project["id"])
    with patch(
        "kebivo.admin_groups.returned_since_resolved", wraps=returned_since_resolved
    ) as search:
        response = client.get("/api/v1/admin/groups", params={"status": "resolved", "limit": 100})

    assert response.status_code == 200
    rows = response.json()["items"]
    assert len(rows) == 100 and all(row["status"] == "resolved" for row in rows)
    # The first rows still carry the hint; the rest leave it out, as 0.6.1 did.
    counted = [row["similar_since_resolved"] for row in rows if "similar_since_resolved" in row]
    assert len(counted) == LIST_SEARCHED_ROWS and all(count >= 1 for count in counted)
    assert all("similar_since_resolved" in row for row in rows[:LIST_SEARCHED_ROWS])
    assert search.call_count == LIST_SEARCHED_ROWS
    app.state.engine.dispose()
