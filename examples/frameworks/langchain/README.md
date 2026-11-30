# LangChain: report questions with no matching source

`agent.py` keeps two sample policy notes as LangChain `Document` objects. A `RunnableLambda` retrieves notes with shared keywords. When none match, Python's standard HTTP client sends a `knowledge_gap` event to Kebivo's REST API. No model or embedding service is needed.

From the repository root, run `ghcr.io/ocnai/kebivo:0.5.1` (the [quickstart](../../../docs/quickstart.md) explains setup with a source build), create a project token with `feedback:gap`, and run:

```sh
export KEBIVO_URL=http://127.0.0.1:8000
export KEBIVO_TOKEN='<PROJECT_TOKEN>'
uv run examples/frameworks/langchain/agent.py 'What is the hotel reimbursement limit?'
uv run examples/frameworks/langchain/agent.py 'How do I reset my corporate VPN?'
```

The first command returns the expense policy and `"reported": false`. The second returns `"reported": true` and an `event_id`; find the question in Kebivo's Inbox. Replace `NOTES` and the simple overlap rule with your own retrieval pipeline and a tested confidence rule. A keyword match is not proof that a document answers the question. The script submits each unmatched invocation as a separate event; add stable idempotency keys across retries in production.

## Report weak retrievals with the SDK handler

`weak_retrieval.py` uses the SDK's `KebivoCallbackHandler` with an in-memory vector store and toy bag-of-words embeddings, so it also needs no model. It runs the same two questions through three retrievers:

- `as_retriever()` returns both notes for every question, so the default handler never reports.
- `search_type="similarity_score_threshold"` drops notes scoring under 0.5, so the VPN question comes back empty and is reported.
- `ScoredRetriever` returns the top notes with their score in `metadata["score"]`, and `is_gap=min_score(0.5)` reports the VPN question because every note scores below 0.5.

Create a second project token with only `gaps:read` to have the script list the open gaps at the end, then run from the repository root:

```sh
export KEBIVO_URL=http://127.0.0.1:8000
export KEBIVO_TOKEN='<PROJECT_TOKEN>'
export KEBIVO_READ_TOKEN='<READ_TOKEN>'
uv run --with './sdk/python[langchain]' examples/frameworks/langchain/weak_retrieval.py
```

Against `ghcr.io/ocnai/kebivo:0.5.0` on 2026-11-30 it printed (LangChain also logs that no documents passed the threshold):

```text
{"setup": "default as_retriever()", "question": "What is the hotel reimbursement limit?", "documents": 2, "scores": []}
{"setup": "default as_retriever()", "question": "How do I reset my corporate VPN?", "documents": 2, "scores": []}
{"setup": "similarity_score_threshold", "question": "What is the hotel reimbursement limit?", "documents": 1, "scores": []}
{"setup": "similarity_score_threshold", "question": "How do I reset my corporate VPN?", "documents": 0, "scores": []}
{"setup": "min_score", "question": "What is the hotel reimbursement limit?", "documents": 2, "scores": [0.63, 0.12]}
{"setup": "min_score", "question": "How do I reset my corporate VPN?", "documents": 2, "scores": [0.17, 0.0]}
```

followed by one open group, "How do I reset my corporate VPN?", with `occurrence_count` 2 and the `langchain` tag: one report from each of the two working setups. In your application, use your real vector store; Chroma, FAISS, PGVector and most others provide relevance scores, so you do not need the example's `Store` class.

## Tested

Against `ghcr.io/ocnai/kebivo:0.1.1` on 2026-10-26: the known question returned the expense note without reporting; the VPN question returned `reported: true` with an event ID. Hosted LLMs and vector search were not used. API pattern: [LangChain retrievers](https://docs.langchain.com/oss/python/langchain/knowledge-base).
