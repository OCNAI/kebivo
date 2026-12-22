# Import existing reports

The [A8 decision](adr-a8-import-cli.md) keeps historical import in the CLI.

If your chatbot already logs thumbs-downs or "I don't know" answers, you can load them into a project in one command. Each report keeps the time it happened. The import doesn't alert anyone: imported reports are never routed, so Slack, webhooks, email and the weekly digest get nothing.

Check the file first with `--dry-run`. It writes nothing and lists your most repeated questions:

```sh
docker exec -i kebivo python -m kebivo.cli import --project support-bot --dry-run - < misses.jsonl
```

```text
Would import 4812 reports → 611 groups (611 new, 0 existing).
Top repeated questions:
   212  How do I reset my password?
   147  Can I change the delivery address after ordering?
    ...
Dry run: nothing was written.
```

Then run it without `--dry-run`. `--project` takes the project's ID or slug. `-` reads the file from standard input, so the file can stay on the host; use `-i`, not `-it`. In a source install, run `python -m kebivo.cli import --project support-bot misses.jsonl`.

Back up the database first (see [Backup and restore](self-hosting.md#backup-and-restore)). There is no undo command.

## Running it again

You can safely run an import again, for example after a connection dropped and you don't know whether it finished:

- **The same file.** Kebivo keeps the file's SHA-256 in the `project.imported` audit entry. Importing the same file into the same project again writes nothing and prints `This file was already imported into <project> on <date>; nothing written.` A dry run prints the same. Imports made with Kebivo 0.7.0 didn't record the hash, but their dated lines are still skipped, as below.
- **A file that overlaps an earlier one**, such as a fixed file or a longer log. A line with an `occurred_at` is skipped when the project already has an imported report with the same question, `occurred_at` and `conversation_id`. The summary counts these as already imported. A line without `occurred_at` can't be matched, because it's dated when it's imported, so it's added again. The summary says how many lines had no `occurred_at`.

The summary, in a dry run too, also gives the date range of the dated lines and how many resolved groups the import would reopen.

## File format

JSON Lines: one JSON object per line, UTF-8. Blank lines are skipped.

```json
{"question": "Can I pay by invoice?", "occurred_at": "2026-11-30T14:02:11Z", "previous_answer": "I don't know.", "tags": ["thumbs-down"], "conversation_id": "c-981"}
```

| Field | Required | Notes |
| --- | --- | --- |
| `question` | Yes | What the user asked, up to 10,000 characters. |
| `occurred_at` | No | When it happened, ISO 8601. A time without a zone is read as UTC. Defaults to now. A future time, or one that falls outside years 1–9999 once converted to UTC, is invalid. |
| `previous_answer` | No | What your bot answered. The inbox shows it as "Bot said: …". |
| `tags` | No | Up to 20 tags, as in a REST report. |
| `event_type` | No | `knowledge_gap` (default) or `knowledge_correction`. A correction also needs `correction`; historical corrections can be imported even when live correction intake is disabled. |
| `conversation_id`, `source_reference` | No | As in a REST report. |

The other REST report fields (`context`, `agent_id`, `source_event_id`, `user_reference`, `metadata`) are also accepted, with the same limits as in the [REST API](rest-api.md). Any other field makes the line invalid, so a misspelled field name doesn't go unnoticed.

Lines from a Kebivo [export](export.md) are accepted as they are. Their `created_at` becomes the report's time, and reports that shared a group in the export share a group again, with its status (for example, still resolved). The export's IDs, deliveries and processing status are ignored. To move a project to another instance, export it there and import the file into a new project here.

## What the import does

- **Dates.** Each report is stored with its `occurred_at` time. The inbox's "first asked" and "last asked", the group's history and retention all use it.
- **Grouping.** Questions that match exactly are grouped, as [exact deduplication](deduplication.md) does (ignoring case, extra whitespace and trailing punctuation), whatever the project's deduplication mode is. A question that matches an existing group in the project joins that group. The import never calls an LLM or embedding provider. Afterwards, use **Find similar** and merge to combine reworded questions. If the project uses embeddings, imported questions only get vectors from a backfill: switch the project's method away from embeddings and back to queue one. A backfill covers up to `max_scan` groups, the most recently seen first.
- **No alerts.** Imported reports get no routing match or delivery, and don't appear in a weekly digest.
- **Resolved groups.** A report that happened before its group was resolved just adds to the count. A report that happened after reopens the group, as a new report would, but without an alert. The reopen is dated to that report.
- **Retention.** Reports older than the feedback retention cutoff (`FEEDBACK_RETENTION_DAYS`, 180 days by default) are skipped and counted. They would be deleted by the next retention run anyway.
- **Tags.** The project's default tags are added, as for a REST report. The tag `kebivo-test` is dropped: only **Send test event** can mark a report as a test.
- **Marking.** Imported reports have `submitted_via` `import`, in the admin API, the group page ("Reported via import") and the export. An audit entry `project.imported` records the counts. Imports don't count as your app reporting: the dashboard's **Last real report**, the first-report check, a resolved group's count of reports since the resolve and the GitHub star prompt ignore them.

## Invalid lines

Invalid lines don't stop the import. They are listed on standard error by line number, for example `line 7: question: Field required`. The first 20 are shown, then a count. Then all the valid lines are written in **one transaction**. If the command is interrupted, nothing is written, so you can run it again. Fix the invalid lines and import the whole file again: the lines that were imported the first time are skipped if they have an `occurred_at` (see [Running it again](#running-it-again)). Otherwise import only the fixed lines in a second file.

The command exits with status 1 when the project doesn't exist or is archived, the file can't be read, or no line could be imported. Otherwise it exits with 0, including a dry run.

## Large files

The file must be UTF-8 JSON Lines. The import reads the whole file before it writes, so memory grows with the file: 100,000 lines took about 83 seconds and 336 MB of memory (peak RSS) in one measurement. Split bigger files and import them one after another.

While the import writes, new reports wait. A report that waits more than 5 seconds gets `503 storage_busy` with `Retry-After`, and a client that retries sends it again. Import time depends on the server and its load; a 5,000-line file took about 20 seconds in a built-image QA run on a busy shared host. For larger files, import at a quiet time or split the file.
