# /// script
# requires-python = ">=3.10"
# dependencies = ["openai-agents>=0.24"]
# ///
"""Report misses to Kebivo over REST from an OpenAI Agents SDK app.

Your code decides what to report, so nothing depends on the model choosing to call a tool.
Two triggers:
  1. No sources: a check after Runner.run finds that search_docs returned nothing.
  2. Thumbs-down: the user rated an answer as bad.

Usage:
    export KEBIVO_URL=http://127.0.0.1:8000 KEBIVO_TOKEN=<project token>
    OPENAI_API_KEY=sk-... uv run rest.py "How do I reset my corporate VPN?"
    uv run rest.py --thumbs-down "What is the hotel limit?" "There is no limit."

    # Any OpenAI-compatible server, for example Ollama:
    OPENAI_BASE_URL=http://127.0.0.1:11434/v1 OPENAI_API_KEY=ollama MODEL=qwen2.5:3b \
        uv run rest.py "How do I reset my corporate VPN?"
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import logging
import os
import re
import sys
import urllib.error
import urllib.request
import uuid
from dataclasses import dataclass, field

from agents import (
    Agent,
    AsyncOpenAI,
    OpenAIChatCompletionsModel,
    RunContextWrapper,
    Runner,
    function_tool,
    set_tracing_disabled,
)

log = logging.getLogger("kebivo")

# --- Copy from here: the Kebivo report (server code only; the token is secret) ---


def report_to_kebivo(report: dict, turn_key: str) -> int | None:
    """Send one knowledge_gap report and return the HTTP status, or None.

    Returns 202 when accepted, another status when Kebivo rejects the report, and
    None when the request did not complete. Logs errors instead of raising, so a
    Kebivo outage never breaks the chat reply.
    """
    try:
        body = {"event_type": "knowledge_gap", **report}
        for name in ("question", "previous_answer"):
            if body.get(name):
                body[name] = body[name][:10_000]
        request = urllib.request.Request(
            os.environ.get("KEBIVO_URL", "http://127.0.0.1:8000").rstrip("/") + "/api/v1/feedback",
            data=json.dumps(body).encode(),
            headers={
                "Authorization": f"Bearer {os.environ.get('KEBIVO_TOKEN', '')}",
                "Content-Type": "application/json",
                # Same turn and trigger, same key: a retry never counts twice.
                "Idempotency-Key": hashlib.sha256(turn_key.encode()).hexdigest(),
            },
        )
        with urllib.request.urlopen(request, timeout=10) as response:
            return response.status
    except urllib.error.HTTPError as error:
        log.error("Kebivo report failed: %s %s", error.code, error.read()[:500])
        return error.code
    except Exception:
        log.exception("Kebivo report failed")
        return None


def report_thumbs_down(question: str, answer: str, conversation_id: str, message_id: str):
    """Call from the handler for the 👎 click.

    Load the turn from your own message store by message ID, scoped to the
    signed-in user, and reject IDs they do not own. Never report question or
    answer text sent by the browser.
    """
    report = {
        "question": question,
        "previous_answer": answer,
        "conversation_id": conversation_id,
        "tags": ["thumbs-down"],
    }
    return report_to_kebivo(report, f"thumbs-down:{message_id}")


# --- End of copy ---

# Stand-in for your retrieval: two policy notes and keyword matching.
NOTES = [
    "Hotel reimbursement is capped at $180 per night.",
    "Flights need manager approval before booking.",
]


def words(text: str) -> set[str]:
    return set(re.findall(r"[a-z0-9]{4,}", text.lower()))


@dataclass
class Turn:
    sources: list[str] = field(default_factory=list)


@function_tool
def search_docs(ctx: RunContextWrapper[Turn], query: str) -> list[str]:
    """Search the company policy notes. Always call this before answering."""
    found = [note for note in NOTES if words(query) & words(note)]
    ctx.context.sources.extend(found)
    return found


def model() -> str | OpenAIChatCompletionsModel:
    name = os.environ.get("MODEL", "gpt-5-mini")
    base_url = os.environ.get("OPENAI_BASE_URL")
    if not base_url:
        return name
    # Most OpenAI-compatible servers implement Chat Completions, not Responses.
    set_tracing_disabled(True)
    client = AsyncOpenAI(base_url=base_url, api_key=os.environ.get("OPENAI_API_KEY", "unused"))
    return OpenAIChatCompletionsModel(model=name, openai_client=client)


async def chat(question: str, conversation_id: str, message_id: str) -> dict:
    agent = Agent[Turn](
        name="Policy assistant",
        instructions="Answer company policy questions only from search_docs results. "
        "If they do not answer it, say so.",
        tools=[search_docs],
        model=model(),
    )
    turn = Turn()
    result = await Runner.run(agent, question, context=turn)
    answer = str(result.final_output)
    status = None
    if not turn.sources:  # The post-run check: the answer had no sources.
        report = {
            "question": question,
            "previous_answer": answer,
            "conversation_id": conversation_id,
            "tags": ["no-sources"],
        }
        # urllib blocks, so run it off the event loop.
        status = await asyncio.to_thread(report_to_kebivo, report, f"no-sources:{message_id}")
    return {"trigger": "no-sources", "kebivo_status": status, "answer": answer}


if __name__ == "__main__":
    logging.basicConfig()
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("question")
    parser.add_argument("answer", nargs="?", help="The answer the user rated (--thumbs-down)")
    parser.add_argument("--thumbs-down", action="store_true", help="Report a rated answer")
    args = parser.parse_args()
    if not os.environ.get("KEBIVO_TOKEN"):
        sys.exit("Set KEBIVO_TOKEN to a Kebivo project token")
    conversation_id, message_id = f"demo-{uuid.uuid4()}", str(uuid.uuid4())
    if args.thumbs_down:
        if args.answer is None:
            parser.error("--thumbs-down needs a question and an answer")
        status = report_thumbs_down(args.question, args.answer, conversation_id, message_id)
        print(json.dumps({"trigger": "thumbs-down", "kebivo_status": status}))
    else:
        print(json.dumps(asyncio.run(chat(args.question, conversation_id, message_id))))
