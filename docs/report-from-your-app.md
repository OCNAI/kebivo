---
title: Report from your own app
description: Report unanswered, no-source and thumbs-down chatbot turns from your app to Kebivo over REST. Review the bot's answer in a grouped, self-hosted inbox.
---

# Report from your own app

Your app knows when it cannot answer. In this example, `answer is None` is the no-answer condition, after your own retrieval and fallback logic have run. An empty retrieval result is one possible reason to reach that condition; a low-confidence answer or a failed lookup may be another. Pass the user's original question to Kebivo, not a rewritten search query. For how to decide which turns count as a miss and what to do with the reports, see [What to do when your chatbot can't answer](https://kebivo.com/articles/chatbot-unanswered-questions/).

Create a project token with `feedback:gap` in **Projects** ([quickstart](quickstart.md)), then set `KEBIVO_TOKEN` in your server environment. Do not put it in browser code. Save this as `report_gap.py`:

```python
import json
import os
import urllib.request
import uuid


def report_if_unanswered(question: str, answer: str | None, turn_id: str):
    if answer is not None:
        return None

    body = json.dumps({"event_type": "knowledge_gap", "question": question}).encode()
    key = str(uuid.uuid5(uuid.NAMESPACE_URL, f"kebivo-report:{turn_id}"))
    request = urllib.request.Request(
        os.environ.get("KEBIVO_URL", "http://127.0.0.1:8000").rstrip("/")
        + "/api/v1/feedback",
        data=body,
        headers={
            "Authorization": f"Bearer {os.environ['KEBIVO_TOKEN']}",
            "Content-Type": "application/json",
            "Idempotency-Key": key,
        },
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)


if __name__ == "__main__":
    result = report_if_unanswered("Do you ship to Canada?", None, "demo-turn-1")
    print(result)
```

In bash, enter the project token from the [quickstart token step](quickstart.md) without displaying it:

```bash
read -rsp 'Project token: ' KEBIVO_TOKEN && export KEBIVO_TOKEN; printf '\n'
```

Run `python3 report_gap.py` in that same shell. It prints a result with `status: accepted` and an `event_id`. Open **Inbox** and find **Do you ship to Canada?** in your project. The report appears as a group row; repeat the command with the same `turn_id` to replay the same event without adding an occurrence. Use a new `turn_id` for a new user turn. Keep that ID stable across retries, including after a timeout.

[Feedback management](feedback-management.md) shows what to do with the group next: set its status, add a note, and resolve it once your docs answer the question.

Only identical wording is grouped by default, ignoring case, spacing and trailing punctuation, so "Do you ship to Canada?" and "Can you deliver to Canada?" become two groups. Your bot already has a model, so connect it as the judge to group paraphrases: add it under **Settings → LLM providers**, then set the project to semantic deduplication with the LLM judge method. See [deduplication](deduplication.md).

The function raises on HTTP or network errors. In your chatbot, catch and log those errors so reporting does not interrupt the answer. Retry temporary failures with the same `turn_id` (see [REST retries](rest-api.md#retries-and-rate-limits)). A model's MCP tool call is not guaranteed; this app-controlled fallback attempts to report every case that meets the stated no-answer condition.

## Check which turns your app reports

A `202` only shows that Kebivo received the report. To check that your app reports the right turns before you go live, send two turns through your chatbot, each with a question you haven't sent before: one your docs don't cover, and one they do. In **Inbox**, the unanswered question should appear with one report, and the answered one should not appear at all. If both appear, or neither does, check your no-answer condition.

## Report a thumbs-down

An LLM chatbot rarely returns no answer: it writes one even when retrieval found nothing. Two app-side triggers catch those misses:

- **No sources.** Report when your retrieval or search tool returned nothing for the turn. See the REST examples for the [Vercel AI SDK](../examples/frameworks/vercel-ai-sdk/README.md) and [OpenAI Agents](../examples/frameworks/openai-agents/README.md).
- **Thumbs-down.** Report when the user rates an answer as bad, as below.

For a walkthrough of both triggers in one chatbot, see [Report no-source and thumbs-down answers](https://kebivo.com/articles/report-no-source-and-thumbs-down-answers/).

Send the rated answer as `previous_answer` and tag the report `thumbs-down`, so you can filter the Inbox or [route](routing.md) these reports separately. Save this as `report_thumbs_down.py`:

```python
import hashlib
import json
import logging
import os
import urllib.request


def report_thumbs_down(question: str, answer: str, conversation_id: str, message_id: str):
    body = {
        "event_type": "knowledge_gap",
        "question": question[:10_000],
        "previous_answer": answer[:10_000],
        "conversation_id": conversation_id,
        "tags": ["thumbs-down"],
    }
    key = hashlib.sha256(f"thumbs-down:{message_id}".encode()).hexdigest()
    try:
        request = urllib.request.Request(
            os.environ.get("KEBIVO_URL", "http://127.0.0.1:8000").rstrip("/")
            + "/api/v1/feedback",
            data=json.dumps(body).encode(),
            headers={
                "Authorization": f"Bearer {os.environ['KEBIVO_TOKEN']}",
                "Content-Type": "application/json",
                "Idempotency-Key": key,
            },
        )
        with urllib.request.urlopen(request, timeout=10) as response:
            return response.status
    except Exception:
        logging.exception("Kebivo report failed")
        return None


if __name__ == "__main__":
    print(report_thumbs_down("Do you ship to Canada?", "We ship to the US only.", "demo-chat-1", "demo-msg-1"))
```

Run `python3 report_thumbs_down.py`. It prints `202`. In **Inbox**, the **Do you ship to Canada?** group now has the `thumbs-down` tag, and its row shows the rated answer under the question as **Bot said**. The project's **Connect an application** panel has an equivalent report as its **Wrong answer (thumbs-down)** example. If you ran the first recipe, the thumbs-down joins that group as another occurrence, because the question is the same.

Call the function from the handler that receives the click. Take only the message ID from the browser and load the question and answer from your own message store, so a user cannot report text your bot never said. Scope that lookup to the signed-in user or their conversation, and reject a missing ID or one they do not own; otherwise one user could report another user's question and answer. Unlike the first recipe, this function catches and logs errors itself, including a missing `KEBIVO_TOKEN` or a malformed `KEBIVO_URL`, and returns `None`, so a Kebivo outage does not break the rating. `conversation_id` is sent to webhook receivers unchanged, so use your own opaque ID, not an email address or phone number.
