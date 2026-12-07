# Vercel AI SDK

Two ways to report to Kebivo. Start with REST: your code decides what gets
reported. With MCP, the model decides whether to call the tool, and it may not.

## Dependencies

From [`package.json`](package.json) (locked in `package-lock.json`):

- Node.js 22.18 or later (runs `.ts` files directly; tested with Node.js 24.14)
- `ai` 7, `@ai-sdk/mcp` 2, `@ai-sdk/openai` 4, `@ai-sdk/openai-compatible` 3, `zod` 4
- Dev only: `typescript`, `@types/node` for `npm run typecheck`

`rest.ts` uses the same packages except `@ai-sdk/mcp`.

## REST from your app (recommended)

[`rest.ts`](rest.ts) reports in two cases, with no Kebivo tool given to the
model:

- **No sources.** The `onEnd` callback of `streamText` (called `onFinish` before
  AI SDK 7) checks every step's tool results. When the search tool returned
  nothing, it sends a `knowledge_gap` with the answer the user saw and the tag
  `no-sources`.
- **Thumbs-down.** `reportThumbsDown()` sends the question, the rated answer as
  `previous_answer`, the `conversation_id` and the tag `thumbs-down`.

The part to copy is `reportToKebivo()` and `reportThumbsDown()`, marked in the
file. Replace `searchDocs` with your own retrieval. `reportToKebivo()` logs
errors and never throws, so a Kebivo outage does not break the reply. The
`Idempotency-Key` is built from the message ID, so a retry of the same report
does not count twice.

```bash
npm install
export KEBIVO_URL=http://127.0.0.1:8000 KEBIVO_TOKEN='<project token>'

# OpenAI (MODEL defaults to gpt-5-mini):
OPENAI_API_KEY=sk-... node rest.ts "How do I reset my corporate VPN?"

# Any OpenAI-compatible server, for example Ollama:
OPENAI_BASE_URL=http://127.0.0.1:11434/v1 MODEL=qwen2.5:3b \
  node rest.ts "How do I reset my corporate VPN?"

# Thumbs-down, no model needed:
node rest.ts --thumbs-down "What is the hotel reimbursement limit?" "There is no limit."
```

Each command prints one JSON line. `kebivo_status` is `202` when a report was
accepted and `null` when nothing was reported (a sourced answer) or the report
failed (the error is logged).

In a Next.js app:

- Chat route: pass the same `onEnd` to `streamText` and return
  `result.toUIMessageStreamResponse()`. Use your message ID for the key.
- 👎 route: take the message ID from the request, load that turn from your own
  store, and call `reportThumbsDown()`. Do not report question or answer text
  sent by the browser, and keep `KEBIVO_TOKEN` on the server.
- The AI SDK does not wait for an async `onEnd`. On serverless hosts, keep the
  function alive until the report is sent, for example with `waitUntil` from
  `@vercel/functions`.

## MCP tool (the model decides)

[`agent.ts`](agent.ts) connects the [AI SDK](https://ai-sdk.dev/) MCP client
(`@ai-sdk/mcp`, HTTP transport) to Kebivo and lets `generateText` call
`report_knowledge_gap`. The agent has no documentation, so it should report the
question as a knowledge gap. Whether it does depends on the model.

The example passes `schemas` to `tools()` so the model sees only `question` and
`context`. Without it, the client uses Kebivo's full input schema, and small
models fill optional fields such as `agent_id` or `idempotency_key` with made-up
values that Kebivo rejects. Add fields to the schema if your agent should send
tags or a conversation ID.

### Run

```bash
npm install
export KEBIVO_URL=http://127.0.0.1:8000 KEBIVO_TOKEN='<project token>'

# Connection check, no model needed:
node agent.ts --list-tools
# {"tools":["report_knowledge_gap"]}

# OpenAI (MODEL defaults to gpt-5-mini):
OPENAI_API_KEY=sk-... node agent.ts "How do I reset my corporate VPN?"

# Any OpenAI-compatible server, for example Ollama:
OPENAI_BASE_URL=http://127.0.0.1:11434/v1 MODEL=qwen2.5:3b \
  node agent.ts "How do I reset my corporate VPN?"
```

In a Next.js route handler, create the MCP client per request (or reuse one
per server process), pass its tools to `generateText` or `streamText`, and
close it when the response finishes.

## Tested

`rest.ts`, against a Kebivo image built from `next` on 2026-12-07, with Ollama
`qwen2.5:3b` through `@ai-sdk/openai-compatible`:

- `npm run typecheck` passed.
- The VPN question: the model called `searchDocs`, which returned nothing, and
  `onEnd` sent a report: `kebivo_status` 202, Inbox tag `no-sources`.
- The hotel question: `searchDocs` found the note, nothing was reported.
- `--thumbs-down`: 202, Inbox tag `thumbs-down`.
- With `KEBIVO_URL` pointing at a closed port, the error was logged and the
  script still printed its result.
- **Untested:** OpenAI's hosted models (no paid API key in this run).

`agent.ts`, against a local Kebivo on 2026-10-21:

- `npm run typecheck` passed; `--list-tools` listed `report_knowledge_gap`.
- With Ollama `qwen2.5:3b` through `@ai-sdk/openai-compatible`, the agent made
  one `report_knowledge_gap` call and the event was accepted. (Before `schemas`
  was added, the same model looped on rejected calls with invented fields.)
- **Untested:** the default `@ai-sdk/openai` path with OpenAI's hosted models
  (no paid API key in this run).
