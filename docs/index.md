---
title: "Kebivo docs: self-hosted inbox for questions your chatbot couldn't answer"
description: "Your chatbot app reports each question it couldn't answer over REST or MCP. Kebivo groups repeats and routes them to you or your team. Self-hosted, no signup."
---

# Kebivo documentation

Kebivo is a self-hosted inbox for questions your chatbot couldn't answer. Your app reports each one over REST or MCP; Kebivo groups repeats and routes them to you or your team, so you can fix your docs. No signup needed.

Kebivo does not answer questions or edit your knowledge base.

**New in 0.7.0:** load the misses already in your logs with import, see whether a reopened question gets the same answer, and catch a project whose weekly reporting went quiet. See the [0.7.0 release notes](https://github.com/OCNAI/kebivo/releases/tag/v0.7.0).

Use these pages for setup, integration and operations. Tutorials and framework guides are in the [Kebivo website Guides](website:guides/). The [repository](../README.md) has the source code and runnable examples.

## Get started

- [Quickstart](quickstart.md): run the published Kebivo image with Docker, create a project token and send your first report to the inbox.
- [Self-hosting](self-hosting.md): production deployment, configuration, backups and upgrades.

## Connect an assistant

- [Report from your own app](report-from-your-app.md): send an unanswered question from your app's fallback code.
- [REST API](rest-api.md): submit gaps and corrections from application code, with idempotency and retries.
- [MCP](mcp.md): give an MCP client the `report_knowledge_gap` tool, and understand scopes and tool visibility.

## Review and route feedback

- [Feedback management](feedback-management.md): the inbox, statuses, resolve notes and reopened questions, merge and split.
- [Deduplication](deduplication.md): exact grouping by default, with an optional LLM judge or embeddings.
- [Routing](routing.md): ordered tag rules, fallback and the routing simulator.
- [Destinations](destinations.md): Slack, email and signed webhooks, a weekly digest, and delivery history.
- [LLM providers](llm-providers.md): configure the optional semantic grouping provider and its data flow.

## Data and releases

- [Retention](retention.md) and [Export](export.md): data retention rules and JSON Lines export.
- [Import](import.md): load the misses already in your logs, with their real dates and no alerts.
- [What's new](https://github.com/OCNAI/kebivo/blob/main/CHANGELOG.md): the changes in each release.
- [Releasing](releasing.md) and [Licenses](licenses.md): the release process and third-party licenses.

A REST `202 Accepted` means a report is stored for processing, not that a destination has received it. Webhook and email delivery is at least once.
