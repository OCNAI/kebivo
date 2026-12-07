# OpenAI Agents SDK

Two ways to report to Kebivo. Start with REST: your code decides what gets
reported. With MCP, the model decides whether to call the tool, and it may not.

## Dependencies

Declared inline (PEP 723) in `rest.py` and `agent.py`, so `uv run` installs them in a
throwaway environment:

- Python 3.10+
- `openai-agents>=0.24` (tested with 0.24.0, which brings `mcp` 2.3.0)

Without uv: `pip install 'openai-agents>=0.24'` and run `python rest.py` or `python agent.py`.

## REST from your app (recommended)

[`rest.py`](rest.py) reports in two cases, with no Kebivo tool given to the
agent:

- **No sources.** The `search_docs` tool records what it found in the run
  context. A check after `Runner.run` sees an empty list and sends a
  `knowledge_gap` with the answer the user saw and the tag `no-sources`. An
  output guardrail can run the same check if you prefer it inside the agent.
- **Thumbs-down.** `report_thumbs_down()` sends the question, the rated answer
  as `previous_answer`, the `conversation_id` and the tag `thumbs-down`.

The part to copy is `report_to_kebivo()` and `report_thumbs_down()`, marked in
the file. They use only the standard library. Replace `search_docs` with your
own retrieval. `report_to_kebivo()` logs errors and never raises, so a Kebivo
outage does not break the reply. It blocks for up to 10 seconds, so call it with
`asyncio.to_thread` from async code. The `Idempotency-Key` is built from the
message ID, so a retry of the same report does not count twice.

```bash
export KEBIVO_URL=http://127.0.0.1:8000 KEBIVO_TOKEN='<project token>'

# OpenAI (MODEL defaults to gpt-5-mini):
OPENAI_API_KEY=sk-... uv run rest.py "How do I reset my corporate VPN?"

# Any OpenAI-compatible server, for example Ollama (uses Chat Completions):
OPENAI_BASE_URL=http://127.0.0.1:11434/v1 OPENAI_API_KEY=ollama MODEL=qwen2.5:3b \
  uv run rest.py "How do I reset my corporate VPN?"

# Thumbs-down, no model needed:
uv run rest.py --thumbs-down "What is the hotel reimbursement limit?" "There is no limit."
```

Each command prints one JSON line. `kebivo_status` is `202` when a report was
accepted, another HTTP status such as `401` or `422` when Kebivo rejected it,
and `null` when nothing was reported (a sourced answer) or the request did not
complete. Failures are logged.

In your 👎 handler, take only the message ID from the request. Load that turn
from your own store with a lookup scoped to the signed-in user or their
conversation, and return an error for a missing ID or one they do not own.
Otherwise one user could report another user's question and answer. Then call
`report_thumbs_down()`. Do not report question or answer text sent by the
browser.

`conversation_id` is sent to webhook receivers unchanged, so use your own
opaque ID, not an email address or phone number.

## MCP tool (the agent decides)

[`agent.py`](agent.py) gives an [OpenAI Agents SDK](https://openai.github.io/openai-agents-python/)
agent the Kebivo MCP server through `MCPServerStreamableHttp`. The agent has no
documentation, so it should report the question as a knowledge gap and tell the
user. Whether it calls the tool depends on the model.

### Run

```bash
export KEBIVO_URL=http://127.0.0.1:8000 KEBIVO_TOKEN='<project token>'

# Connection check, no model needed:
uv run agent.py --list-tools
# {"tools": ["report_knowledge_gap"]}

# OpenAI (MODEL defaults to gpt-5-mini):
OPENAI_API_KEY=sk-... uv run agent.py "How do I reset my corporate VPN?"

# Any OpenAI-compatible server, for example Ollama (uses Chat Completions):
OPENAI_BASE_URL=http://127.0.0.1:11434/v1 OPENAI_API_KEY=ollama MODEL=qwen2.5:3b \
  uv run agent.py "How do I reset my corporate VPN?"
```

The script prints the tool calls and the answer as one JSON line. The report
then appears in the Kebivo inbox.

To use it in your own agent, copy the `MCPServerStreamableHttp(...)` block and
pass the server in `mcp_servers=[...]`. Put the
[agent instructions](../../agent-instructions.md) in your agent's instructions.

## Tested

`rest.py` (`openai-agents` 0.26.2), against a Kebivo image built from `next` on
2026-12-07, with Ollama `qwen2.5:3b` (`OPENAI_BASE_URL`):

- The VPN question: `search_docs` returned nothing and the post-run check sent
  a report: `kebivo_status` 202, Inbox tag `no-sources`.
- The hotel question: `search_docs` found the note, nothing was reported.
- `--thumbs-down`: 202, Inbox tag `thumbs-down`.
- With `KEBIVO_URL` pointing at a closed port, the error was logged and the
  script still printed its result.
- **Untested:** the default OpenAI path (no paid API key in this run).

`agent.py`, against a local Kebivo on 2026-10-21:

- `--list-tools` listed `report_knowledge_gap`.
- With Ollama `qwen2.5:3b` (`OPENAI_BASE_URL`), the agent called
  `report_knowledge_gap` and the event was accepted.
- **Untested:** the default OpenAI path (Responses API with `OPENAI_API_KEY`),
  because this run had no paid API key.
