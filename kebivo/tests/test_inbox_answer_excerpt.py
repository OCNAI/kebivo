"""The inbox row shows what the bot answered, read in one statement per page."""

from pathlib import Path
from typing import Any

from sqlalchemy import event

from kebivo.tests.test_feedback_submission import post, setup
from kebivo.tests.test_group_follow_up import QUESTION, _group


def test_rows_show_the_latest_answer_with_one_query_per_page(tmp_path: Path) -> None:
    client, app, project, token = setup(tmp_path)
    plain = _group(client, project["id"], token)  # exact matching, no answer yet
    # The thumbs-down joins the plain group later; the newest answer wins.
    post(client, token, {**QUESTION, "previous_answer": "We ship to the US only."})
    post(client, token, {**QUESTION, "previous_answer": "We ship to the US and Mexico."})
    post(client, token, QUESTION)  # a later report without an answer keeps the excerpt

    def answered(index: int) -> dict[str, Any]:
        return {**QUESTION, "question": f"Answered {index}?", "previous_answer": "A" * 300}

    def page() -> tuple[dict[str, Any], int]:
        statements: list[str] = []

        def record(*args: Any) -> None:
            statements.append(args[2])

        event.listen(app.state.engine, "before_cursor_execute", record)
        try:
            items = client.get("/api/v1/admin/groups").json()["items"]
        finally:
            event.remove(app.state.engine, "before_cursor_execute", record)
        return {item["id"]: item for item in items}, len(statements)

    post(client, token, {**QUESTION, "question": "Is there a student discount?"})
    post(client, token, answered(0))
    rows, few = page()
    for index in range(1, 6):
        post(client, token, answered(index))
    more, many = page()
    assert many == few, "one excerpt query per page, not one per row"

    assert len(more) == 8
    assert more[plain]["latest_answer_excerpt"] == "We ship to the US and Mexico."
    by_question = {row["representative"]["question_excerpt"]: row for row in more.values()}
    assert by_question["Is there a student discount?"]["latest_answer_excerpt"] is None
    assert by_question["Answered 3?"]["latest_answer_excerpt"] == "A" * 279 + "…"

    detail = client.get(f"/api/v1/admin/groups/{plain}").json()
    assert detail["latest_answer_excerpt"] == "We ship to the US and Mexico."
    top = client.get("/api/v1/admin/groups/summary").json()["top_open_gaps"]
    assert {row["id"]: row["latest_answer_excerpt"] for row in top}[plain] == (
        "We ship to the US and Mexico."
    )
    app.state.engine.dispose()
