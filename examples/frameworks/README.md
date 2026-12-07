# Framework examples

Copy-paste starting points for connecting agent frameworks to Kebivo. Each
folder has its own README and dependency list. They talk to Kebivo over the
documented MCP endpoint (`/mcp`) or REST API (`/api/v1/feedback`). They are not
an SDK and are not part of the `make e2e` acceptance suite.

| Folder | Framework | Connects over | Model in the example |
| --- | --- | --- | --- |
| [`langchain/`](langchain/) | LangChain (Python) | REST | None; local keyword matching |
| [`llamaindex/`](llamaindex/) | LlamaIndex (Python) | MCP | OpenAI or any OpenAI-compatible server |
| [`pydantic-ai/`](pydantic-ai/) | Pydantic AI (Python) | MCP | OpenAI or any OpenAI-compatible server |
| [`claude/`](claude/) | Claude Code, Claude Desktop | MCP | Claude |
| [`openai-agents/`](openai-agents/) | OpenAI Agents SDK (Python) | REST from your app, or MCP | OpenAI or any OpenAI-compatible server |
| [`langgraph/`](langgraph/) | LangGraph via LangChain `create_agent` | MCP | OpenAI or any OpenAI-compatible server |
| [`vercel-ai-sdk/`](vercel-ai-sdk/) | Vercel AI SDK (TypeScript) | REST from your app, or MCP | OpenAI or any OpenAI-compatible server |
| [`open-webui/`](open-webui/) | Open WebUI | REST tool, or MCP | Whatever Open WebUI uses |
| [`dify/`](dify/) | Dify | MCP | Whatever the Dify app uses |

Every example needs a running Kebivo and a project token (create one on the
project page in the admin UI). The scripts read `KEBIVO_URL` (default
`http://127.0.0.1:8000`) and `KEBIVO_TOKEN`. The MCP agent scripts take `--list-tools`, which checks the connection without calling a model. LlamaIndex can then run one question through a model after you configure `OPENAI_API_KEY` (and `OPENAI_BASE_URL` and `MODEL` for a compatible server). Whether the model calls Kebivo is not guaranteed. The LangChain script uses local matching for a deterministic known-question and unmatched-question check.

A model may not call the tool when it should. Pair the tool with the
[agent instructions](../agent-instructions.md), and use REST from your own code
where every report matters. The Vercel AI SDK and OpenAI Agents folders show REST
first: `rest.ts` and `rest.py` report answers that had no sources, and a
thumbs-down from the user, without giving the model a Kebivo tool.

Each README has a **Tested** section that says what was run and what was not.
To send reports to Slack, add a native Slack
[destination](../../docs/destinations.md). To forward them into Linear, Jira,
Teams or GitHub Issues, see the [webhook recipes](../recipes/).
