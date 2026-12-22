# Changelog

## Unreleased

### Fixed

- Feedback POSTs with a missing, empty, or whitespace-only `Content-Type` now return `415 unsupported_media_type` instead of a server error.
- Unknown `/api` paths now return JSON `404 not_found` for POST, DELETE and other methods, as they already did for GET. Wrong-method requests to existing API paths include the allowed methods in the `Allow` header of the `405` response.

## 0.7.1 — 2026-12-22

Imports you can trust: running one again doesn't add reports twice, and imported lines no longer count as your app reporting.

### Fixed

- In the image (or any install with the built web app), a request with the wrong method to an existing API path returns `405 http_405` instead of `404 not_found`, as [the REST API docs](docs/rest-api.md) describe. Unknown API paths still return a JSON `404 not_found`.
- Imported reports no longer count as your app reporting. After an import, a resolved group in a project that has sent no live reports says "No reports at all from this project since. Check the integration." again, and an import on its own no longer brings up the GitHub star prompt. Imported reports still count as your own data, so sample data stays out of the dashboard once you've imported.
- An import line with an `occurred_at` that is out of range once converted to UTC, such as `0001-01-01T00:00:00+05:00` or `9999-12-31T23:59:59-05:00`, is now listed as `line N: occurred_at out of range` and the valid lines still import. Before, the import stopped with a traceback.

### Changed

- Running `kebivo import` again no longer adds reports twice. Importing the same file into the same project writes nothing and says when it was imported; Kebivo keeps the file's SHA-256 in the `project.imported` audit entry. In a file that overlaps an earlier import, lines with the same question, `occurred_at` and `conversation_id` as an imported report are skipped and counted as already imported. Lines without `occurred_at` can't be matched and are imported again. A run that only finds already-imported lines exits with 0. Imports made with 0.7.0 have no recorded hash, but their dated lines are still matched. See [Running it again](docs/import.md#running-it-again).
- The import summary, in `--dry-run` too, now says how many resolved groups would be reopened, how many lines had no `occurred_at` and were dated now, and the date range of the other lines.
- An import with many invalid lines keeps only the first 20 messages in memory and still counts every invalid line.

### Upgrade

There is no migration. Back up first (see [Backup and restore](docs/self-hosting.md#backup-and-restore)). Stop the old container, pull `ghcr.io/ocnai/kebivo:0.7.1` (or update source and rebuild), start it on the same volume with the same options, and check `/health/ready`. From 0.7.0, startup has nothing to migrate and makes no pre-upgrade copy. From 0.6.2 or older, migration `0020` runs as described in the 0.7.0 upgrade notes below, including its free-space need.

To roll back to 0.7.0, start the 0.7.0 image on the same volume. 0.7.0 does not check for earlier imports, so running an import again there adds its reports twice.

- **Import scripts:** `kebivo import` of a file already imported into that project now writes nothing and exits with 0, and lines that match an earlier import are skipped. A script that ran the same import again to load more reports gets fewer.
- **Wrong-method API requests:** in the image, a request with the wrong method to an existing API path, such as `GET /api/v1/feedback`, now returns `405` with code `http_405` instead of `404` with `not_found`.

## 0.7.0 — 2026-12-21

Load the misses already in your logs: import JSONL or Kebivo exports without sending notifications, see when a reopened question gets the same answer, and catch a project whose weekly reporting went quiet.

- New: `python -m kebivo.cli import --project <id or slug> [--dry-run] FILE` loads the misses already in your logs from JSON Lines: one object per line with `question` and optional `occurred_at`, `previous_answer`, `tags`, `event_type`, `conversation_id` and `source_reference`. Each report keeps its real date in the inbox, history and retention. Imported reports are never routed, so Slack, webhooks, email and the weekly digest get nothing. Imports don't count as your app reporting: Last real report and the first-report check ignore them. Exact matches are grouped without any LLM or embedding call. A report from before its group was resolved doesn't reopen it. Reports older than the retention cutoff are skipped and counted. `--dry-run` prints "N reports → M groups" and your 10 most repeated questions, and writes nothing. Invalid lines are listed by line number and the valid ones are written in one transaction. Kebivo export files are accepted too, keeping their groups. See [Import](docs/import.md).
- The inbox and group pages read each group's newest bot answer through an index, so a group with 100,000 reports no longer slows the list down (about 0.9 s before).
- The weekly digest now says "No real reports from <project> since <date>" when a project that sent reports routed to the destination in the 28 days before the period sent none in it. A revoked token, a changed Kebivo URL or a deploy that dropped the reporting call used to look like a quiet week, which sends nothing. Test events don't count as reports, and the line says so because the digest can still list them. The line stops once the last report is more than 28 days older than the start of the period, which is 35 days before a normal weekly digest. Email uses the subject `[Weekly digest] <project> — no real reports since <date>` for these digests. The webhook digest payload is now `schema_version` `1.1` with a `no_reports_since` field (a time, or `null`). See [weekly digest](docs/destinations.md#weekly-digest).
- A reopened group says whether your fix changed the bot's answer. When the report that reopened it and the last report before you resolved it both sent `previous_answer`, the inbox row and group page add "Same answer as before you resolved it." or "Answer changed since you resolved it.". Case, spacing and quote style don't count as a change. The group list and detail return this as `reopened.answer_changed` (`true`, `false` or `null`).
- The reopened line says when you resolved the group the way the rest of the row does, such as "since you resolved it 3 minutes ago", and switches to a date after 7 days. Hover for the exact time.
- A resolved group that kept getting other reports now says "N reports on other questions since" instead of "This project sent N other reports in that time".
- A REST report or MCP tool call with a field of the wrong type now says what the field takes: `tags must be a list of strings`, `metadata must be an object`, or `<field> must be a string`, for example `previous_answer must be a string`. Before, these said `Invalid value`. The field, the code and the response shape are unchanged.
- MCP submission tools now accept the optional `metadata` object that REST already accepts.
- After **Create token**, the whole secret shows in a read-only field that selects all of it when you click in, next to **Copy token**. The token table still shows only the prefix.

### Upgrade

Back up first (see [Backup and restore](docs/self-hosting.md#backup-and-restore)). Stop the old container, pull `ghcr.io/ocnai/kebivo:0.7.0` (or update source and rebuild), start it on the same volume with the same options, and check `/health/ready`. Startup makes a pre-upgrade copy and runs one migration. The migration rebuilds the `feedback_events` table so `submitted_via` can be `import`, and adds an index to group members. Migration `0020` copies the whole reports table, so allow free space for the pre-upgrade copy plus roughly the reports table again; in a test, a 204 MB database grew to 280 MB in 8.1 seconds. In the export and the admin feedback API, `submitted_via` can now be `import`, so strict consumers of the [export schema](docs/export.md) need to allow it.

On start, migration `0020` adds `import` to the allowed `submitted_via` values. A 0.6.2 image will not start on the migrated database, even before an import. To roll back, stop Kebivo and restore the pre-upgrade database backup (for example, `/data/pre-upgrade-0019_weekly_digest.sqlite3`). Changes made after that backup, including imported reports, will be lost. Keep the backup until the upgrade is accepted.

- **Strict weekly digest receivers:** a receiver that validates digest webhooks against a saved copy of the 1.0 [digest payload schema](docs/webhook-digest-payload.schema.json) (`"const": "1.0"`, no extra fields) rejects 1.1 digests, which then retry and fail. Before upgrading, switch to the new schema, which accepts both versions, or allow `"1.1"` and the optional `no_reports_since` field. Event payloads are unchanged.
- **Wrong-type field errors:** a wrong-type field error now has a different `message`, so match on its `code` (`list_type`, `dict_type` or `string_type`), which is unchanged. Strict clients that reject unknown fields need to allow `reopened.answer_changed` in the admin group list and detail.

## 0.6.2 — 2026-12-19

Clearer errors and a more accurate inbox: a missing field or a full disk now says what to fix, a resolved inbox row shows when a reworded repeat may have come in, and only **Send test event** can mark a report as a test.

- A REST report or MCP tool call that leaves out a required field now says which one: the field error's message is `question is required` instead of `Invalid value`. The field, the code `missing` and the response shape are unchanged, and the message never includes what was sent.
- If `/data` fills up during the pre-upgrade backup, startup now says "Not enough free space in /data to back up the database before updating it. Free space or enlarge the volume, then start again. The database was not changed." and removes the partial copy. If it fills while creating or migrating the database, the one-line message now ends with "The database was not changed." The migration runs in one transaction, so SQLite rolls all of it back. See [Startup stopped](docs/self-hosting.md#startup-stopped).
- `reset-password --password-stdin` now shows in `reset-password --help` and works with one piped line, as the hint for runs without a terminal says. Before, it read two lines and failed with "Passwords do not match" on one. A second non-empty line still has to match. [Self-hosting](docs/self-hosting.md#administrator-access) has a scripted example.
- After setup with sample data, the notice also links to two sample groups: a wrong answer (the thumbs-down "Can I return sale items?") and a reworded repeat ("How do I update the address on an order I already placed?"). A link is left out if its group isn't there.
- A resolved group's inbox row now says "1 similar question since" when an open question since the resolve may be the same one in other words, as its group page does. Before, the row said "no exact repeats since" while the group page listed the possible repeat. The suggestion still only points: nothing reopens. Resolved rows in the group list return the count as `similar_since_resolved`, from 0 to 3; strict clients that reject unknown fields need to allow it. To keep the list fast on large projects, each page searches for at most 10 resolved rows. The rest leave the count out, and their row says only when the group was resolved; open the group to see similar questions. The search behind the group page's list and the LLM judge's candidates now starts from the matching reports, so the group page is faster on large projects.
- The group page labels a report's `previous_answer` as **Bot said**, as the inbox row does, instead of **Previous answer**. The API field is unchanged.
- In the sample data, the thumbs-down group "Can I return sale items?" has an administrator note that says what to check before fixing the bot's answer.
- **Start with sample data** now shows the 0.6.1 features. The Shop assistant sample has a thumbs-down report whose inbox row says "Bot said: Yes, all items can be returned within 30 days.", and an open question, "How do I update the address on an order I already placed?", that the resolved delivery-address group points to as a possible reworded repeat. The sample now has 16 groups and 47 reports.
- Kebivo now drops the tag `kebivo-test` from reports sent through REST or MCP, and stores the rest of the report as normal. Only **Send test event** marks a report as a test. Before, a client that sent the tag could keep a report from reopening a resolved group, leave it out of "reports since you resolved it", and mark its webhook deliveries `test: true`. Kebivo now also spots the tag by its normalized form, so **Send test event** still counts as a test in a project where an older `kebivo-test` tag has another display name, such as `Kebivo Test`.
- The MCP `submit_feedback` tool now passes the client address resolved through trusted `X-Forwarded-For` proxies to ingestion, as REST already does.
- Fixed: when two starts on a new volume created `/data/kebivo-secrets.env` at the same time, the one that lost the race no longer stops with `SECRET_KEY is required for an existing database or secrets file`; it uses the keys the other start wrote.

### Upgrade

Back up first (see [Backup and restore](docs/self-hosting.md#backup-and-restore)). 0.6.2 adds no migration, so a 0.6.1 or 0.6.0 image still starts on the database if you roll back, and an upgrade from 0.6.x makes no pre-upgrade copy. Rolling back brings back the old handling of a client-sent `kebivo-test` tag and the traceback when `/data` fills up during startup. Strict clients that reject unknown fields need to allow `similar_since_resolved` on resolved rows of the admin group list. The shape of report requests and responses, `gaps:read` items and webhook payloads is unchanged. A missing required field now has a different `message`, so match on its `code` (`missing`), which is unchanged. Stop the old container, pull `ghcr.io/ocnai/kebivo:0.6.2` (or update source and rebuild), start it on the same volume with the same options, and check `/health/ready`.

## 0.6.1 — 2026-12-14

Spot the questions your bot answered wrong, and catch a resolved question that comes back in other words: inbox rows show what the bot said, and a reworded repeat points to the group you resolved.

- An inbox row now shows what your bot answered, as "Bot said: …" under the question, when a report in the group sent a `previous_answer`. Before, a thumbs-down report looked the same as an unanswered question unless you spotted the tag. The group list, detail and dashboard summary rows return the newest answer as `latest_answer_excerpt`, up to 280 characters.
- The **Connect an application** panel has a **Wrong answer (thumbs-down)** example: a knowledge gap with the rated answer as `previous_answer` and the tag `thumbs-down`, as in [Report from your own app](docs/report-from-your-app.md#report-a-thumbs-down).
- When a user asks a resolved question in other words, Kebivo now points you to it. The resolved group's page says "1 new question since you resolved this might be the same: …", and the new group's page names the resolved group it may repeat. **Review** opens the merge dialog on the resolved group with the new one selected. Nothing reopens on its own; the suggestion needs a shared, less common word, and rewordings with no word in common still need the [LLM judge](docs/deduplication.md#a-resolved-question-that-comes-back-reworded).
- A resolved group with reports merged in after the resolve says "1 report since you resolved it (merged in)", and a **Send test event** report no longer counts as one. While the project keeps reporting, a quiet resolved group says "no exact repeats since" instead of "no new reports since", because a reworded repeat lands in a new group.
- **Find similar groups** ignores common words such as "how", "do" and "I", and drops weak matches, so it no longer fills the list with unrelated groups. When nothing is left it says "No similar groups found".
- The [LLM judge](docs/deduplication.md) looks for candidate groups without those common words too. "Can I get a refund" now searches on "refund" alone, and a question made only of common words, such as "How do I do this?", gets no candidates, so the judge makes no semantic match for it.
- The merge dialog now lists every group it will merge. A group picked from **Review**, **Merge this group** or a link stays listed and selected even when it is past the first 50 compatible groups or a search hides it. A link to a group that doesn't exist, or that can't be merged into this one, selects nothing.
- `gaps:read` items (REST `GET /api/v1/groups` and MCP `list_open_gaps`) have a new `reopened_at`: when a report reopened the resolved group, until someone changes its status, or `null`. Strict clients that reject unknown fields need to allow it.
- Source builds and forks now use FastAPI 0.166, Uvicorn 0.56 and SQLAlchemy 2.1.10. Recreate your Python environment from `uv.lock` when updating a source install. The published image includes these dependencies.

### Upgrade

Back up first (see [Backup and restore](docs/self-hosting.md#backup-and-restore)). 0.6.1 adds no migration, so a 0.6.0 image still starts on the database if you roll back, and an upgrade from 0.6.0 makes no pre-upgrade copy. Strict clients that reject unknown fields need to allow `reopened_at` on `gaps:read` items and `latest_answer_excerpt` on group list, detail and dashboard rows. Webhook payloads are unchanged. Stop the old container, pull `ghcr.io/ocnai/kebivo:0.6.1` (or update source and rebuild), start it on the same volume, and check `/health/ready`.

## 0.6.0 — 2026-12-12

See whether your bot is still reporting, and catch the misses your model answers anyway: each project shows its last real report, a resolved group says whether the project kept reporting, and new REST recipes report turns with no sources and answers your user rated thumbs-down.

- A reopened group shows the answer sent by the bot with the report that reopened it.
- **Send test event** no longer reopens a resolved group or counts as reopened on the dashboard, and its Slack, email and webhook deliveries have `test: true` instead of saying "Came back after you resolved it". Each send is delivered, even to a **New groups only** destination that already got that group. Its Slack message keeps the **View group** button.
- `bootstrap` and `reset-password` run without a terminal (for example `docker exec` without `-it`) now print "Run with docker exec -it (needs a terminal), or use --password-stdin" instead of a traceback. [Self-hosting](docs/self-hosting.md#administrator-access) shows the `docker exec -it kebivo …` form for `docker run` installs, and says to delete `/data/pre-upgrade-*.sqlite3` once an upgrade works, since retention and deletes don't touch that copy.
- Group history uses plain language for status changes, notes, merges and splits.
- Quiet-reporting grace avoids an early warning after resolution, dashboard and group wording uses “reports” consistently, and failed sign-in returns focus to the email field.
- Startup now prints one-line errors for a data-volume lock it cannot open, and for a database from a newer release: "This database was written by a newer Kebivo (revision …). Start that version again, or restore /data/pre-upgrade-….sqlite3 (this loses anything written since then). Nothing was changed." Without a pre-upgrade copy it says "restore a backup". Interrupted backup temporary files are removed on the next start, and backups no longer leave a pair of `.app-sqlite-*.tmp-wal`/`-shm` files in the data folder each time; allow about twice the database size in free space during an upgrade. Automatic pruning now leaves your own `pre-upgrade-*.sqlite3` files alone. `DATABASE_PATH` set without `DATABASE_URL` rejects `?`, which SQLite URLs read as the start of options, and SQLite URI mode is rejected even when its query key is uppercase. A migration that stops on a broken foreign key now says it "found" the row, since the row may predate the upgrade.
- **Breaking for strict receivers: webhook payload is now 1.1.** A receiver validating against the 0.5.x schema (`"const": "1.0"`, no extra fields) rejects every delivery, and those deliveries retry and then fail. Before upgrading, accept `"1.1"`, the optional top-level boolean `reopened` and the two optional `feedback` fields below, or validate with the new [payload schema](docs/webhook-payload.schema.json), which accepts both `1.0` and `1.1`. Receivers also start getting each report's `conversation_id` and `source_event_id` exactly as your app sent them, including on deliveries still pending from 0.5.x, so check what you put in them (a phone number or email address, for example) before upgrading; there is no setting to leave them out. This is why this release is 0.6.0. See [upgrades](docs/self-hosting.md#upgrades).
- A resolved group now says whether the project is still reporting: "This project sent 14 other reports in that time", or "No reports at all from this project since. Check the integration." Before, a fix that held and a bot that stopped reporting looked the same. The project list and project page show **Last real report 9 days ago** (test events don't count), and the token table has an **Expires** column with a warning chip in a token's last 7 days.
- Once your first real report arrives, the dashboard summary, delivery-failure tile and top recurring gaps leave sample projects out, and the summary says so. The inbox still lists sample groups until you remove them.
- The Vercel AI SDK and OpenAI Agents examples have REST recipes, `rest.ts` and `rest.py`, that report from your app code, so a report no longer depends on the model choosing to call an MCP tool. They report a turn whose search returned no sources, and an answer your user rated thumbs-down, with the rated answer as `previous_answer` and the tag `thumbs-down`. A failed report is logged and doesn't break the reply. [Report from your own app](docs/report-from-your-app.md#report-a-thumbs-down) has the same thumbs-down recipe in Python, and a two-turn check that your app reports only the turns it should.
- Signing in with a wrong email or password now says "Wrong email or password." instead of "Your session has expired".
- Event payload 1.1 now includes `reopened: true` for the report that reopened a resolved group and `false` for every other event delivery, including test sends. Slack and email notifications for that report say "Came back after you resolved it"; new-group notifications keep their existing wording. Strict webhook receivers should allow the new boolean field. The weekly digest is unchanged.
- A reopened group's page shows the report that reopened it under **You changed**, even when it is past the first 20 occurrences. **Load more occurrences** now sits directly under the list, also on a phone.
- A destination that no routing rule or project fallback uses now says **Nothing is sent here yet**. **View** it and choose **Send a project's reports here** to make it a project's fallback. A project that already has a fallback keeps it, and you get a link to its routing.
- **Open routing** on a group's delivery history now selects that group's project and scrolls to its routing rules, without a reload. After following such a link, you can pick another project.
- Login and per-address rate limits now resolve the client through trusted proxy chains, including proxies that append to `X-Forwarded-For`. Settings shows the address Kebivo sees for your current request. The image now starts Uvicorn with `--no-proxy-headers`, so only `TRUSTED_PROXY_IPS` decides which forwarded addresses count; keep that flag if you override the container command. Kebivo uses the rightmost `X-Forwarded-For` address that isn't a trusted proxy. If you have two proxy hops, such as a CDN in front of Nginx, and listed only Nginx, clients that come through the same CDN edge now share its address, and no warning appears. `TRUSTED_PROXY_IPS` takes single addresses, not ranges, so a CDN's edges can't be listed. After upgrading behind a proxy, open **Settings** and check that **Your address as Kebivo sees it** is your own.
- A trusted proxy now matches however its address is written. A proxy that connects as `::ffff:10.0.0.5` matches `10.0.0.5` in `TRUSTED_PROXY_IPS`, and an expanded IPv6 address such as `2001:0db8:0:0:0:0:0:1` matches `2001:db8::1`. Before, Kebivo didn't recognise such a proxy, so every client behind it shared one login and rate-limit bucket. Addresses in `X-Forwarded-For` are matched the same way.
- If `TRUSTED_PROXY_IPS` contains a CIDR range, startup now names the rejected entry and asks for single IP addresses.
- For login limits, IPv6 addresses in the same `/64` now count as one address, so a client can't get around the per-address lock by changing addresses within its own network. IPv4 addresses, including IPv4-mapped IPv6 ones, are still counted one by one.
- If Kebivo can't write to `/data`, such as a bind mount owned by root or a volume mounted `:ro`, the container exits with one line instead of a traceback: `Cannot write to /data as uid 10001. Fix: sudo chown -R 10001:10001 <host directory>, drop :ro from the volume, then restart`. This happens whether the keys are generated or supplied. If `/data` stops being writable while Kebivo runs, `/health/ready` returns 503 with `"database": "not_writable"`. See [Data directory not writable](docs/self-hosting.md#data-directory-not-writable).
- If the `/data` volume fills up, a report gets `507 storage_full` ("Kebivo's disk is full; free space on the /data volume, then retry with the same idempotency key") instead of `500 internal_error`, and MCP returns a `storage_full` tool result. Nothing is stored and earlier reports are intact. After you free space, retry with the same key.
- The image is about 160 MB smaller (roughly 300 MB instead of 460 MB). It no longer includes `pip` or `uv`, which removes their fixable scanner findings, and the app user can write only to `/data`, not to `/app`. Its `HOME` is now `/tmp`. If you run extra tools in the container that write under `/app`, point them at `/data` or `/tmp`.
- After you create a project, its **Connect an application** panel says **Waiting for your first report.** It checks again every few seconds for two minutes, and starts a new two minutes when you return to the tab or press **Check again**. When it stops, or a check fails, it says so and what to do next. The status sits below the snippet, by the copy button. When your app's first real report arrives it switches to **Received 1 report**, with the token that sent the latest one and a link to it. Test events don't count. The Connect snippets now send a fuller example report, and the cURL one shows it one field per line. Long snippet lines wrap instead of running past the box.
- The Connect snippets no longer send a fixed `Idempotency-Key`, so you can change the question and send again without a `409`. If you pasted an older snippet into your app, remove that header or send a new key for each report. The `409 idempotency_conflict` message now says what to do: "This Idempotency-Key was already used with different content. Send a new key, or leave the header off." The code is unchanged.
- The group page shows Question, Previous answer and Context first, at full width. Long answers and contexts are cut to eight lines, with **Show full answer** and **Show full context**. Repeated **Group history** rows are combined, for example "14 reports added". On desktop, the Triage card no longer has a gap above Administrator notes.
- The weekly digest form says which time zone it uses: UTC unless the container sets `TZ`.
- A request to a path that starts with `//api/`, such as from a `KEBIVO_URL` with a trailing slash, gets a JSON `404` instead of the web page with a `200`.
- Each occurrence on the group page shows its conversation ID and source event ID, with a button to copy each one. Fields that were not sent are left out.
- Webhook `feedback` now carries `conversation_id` and `source_event_id` as sent with the report, or `null`, so a receiver can link back to the conversation. `user_reference` is still never sent.
- **Possible duplicates** in the inbox no longer pairs a real group with a sample-data group that asks the same question.
- On a phone, the group page shows Status, then Occurrences, then notes and tags. The desktop layout is unchanged.
- The LangChain `KebivoCallbackHandler` can report weak retrievals, not only empty ones. Pass `is_gap=min_score(0.5)` to report when every returned document's `metadata["score"]` is below 0.5; documents with no score never count as weak, and NumPy scores such as FAISS's count like Python numbers. The default is unchanged. The docs now say plainly that a default `vectorstore.as_retriever()` never reports, and show the two setups that do. See [LangChain and LangGraph](docs/rest-api.md#langchain-and-langgraph).
- The Python and TypeScript SDKs have `list_open_gaps()`, which reads one page of open gaps with a `gaps:read` token and takes the endpoint's `status`, `sort`, `limit` and `cursor` parameters.
- When `ALLOWED_ORIGINS` has a public `https://` origin and `TRUSTED_PROXY_IPS` is empty, startup logs one warning and **Settings** shows it: "Login limits and rate limits see one address for every client. List every proxy hop in TRUSTED_PROXY_IPS; appending proxies are supported."
- The self-hosting settings tables now list `KEBIVO_SECRETS_FILE`, and a test fails if a setting the app reads is missing from them.
- The read-open-gaps examples in the MCP and REST guides now set `KEBIVO_URL` and prompt for the `gaps:read` token, and the MCP one fails visibly on an HTTP error instead of printing nothing.
- A rejected report now names the field: a blank `question` gives `field: "question"` in `details.fields` over REST (it was `""`) and over MCP (it was `null`). Project API errors use the standard error body with `request_id`, and `project_not_found` adds `details.hint` saying to list projects with `GET /api/v1/projects` and use an `id` from there. Error codes are unchanged.
- **Settings** says how to set a value: `docker run -e` or `--env-file`, or `.env` with Docker Compose, then restart the container. It links to the configuration reference.
- The Python SDK README explains that the client is synchronous and shows how async apps call it with `asyncio.to_thread`.
- Five failed sign-ins now lock one e-mail on one IP address for 15 minutes, not the account everywhere, so one address that only knows the administrator's e-mail can no longer keep them out. Twenty failures from one address lock that address. Failures for one e-mail from many addresses add a delay of up to 60 seconds between attempts, which an attacker with many addresses can keep up; an address that signed in to that e-mail in the last 30 days skips it. Parallel sign-in requests can no longer slip past the limit together. A throttled sign-in returns `429` with `Retry-After`, and the sign-in page says how long to wait. See [administrator access](docs/self-hosting.md#administrator-access).
- Opening Kebivo at a plain-HTTP LAN address, such as `http://192.168.1.20:8000`, now tells you what works: an HTTPS reverse proxy, or an SSH or VPN tunnel to `127.0.0.1`. The startup error for an `http://` origin in `ALLOWED_ORIGINS` says the same. The self-hosting guide has a new [tunnel section](docs/self-hosting.md#no-certificate-use-a-tunnel) with an `ssh -L` example, and its Nginx example sets `Strict-Transport-Security`.
- Email delivery gives up on a stalled DNS lookup after 5 seconds and retries later, as webhooks already did.
- Retention now deletes weekly digest deliveries that were delivered or failed more than `DELIVERY_LOG_RETENTION_DAYS` ago, with their attempts. Each destination keeps its latest digest delivery. Other deliveries still lose only their attempt details and keep their status and attempt count.
- **Send test event** now tags the test report `shipping` as well as `kebivo-test`, so a routing rule on the `shipping` tag also fires for test events.

- Source builds and forks now use updated SQLAlchemy 2.1, Alembic 1.20, Uvicorn 0.55, FastAPI 0.165 and Starlette 1.10. Recreate your Python environment from `uv.lock` when updating a source install. The published image includes these dependencies.
- Signed-in pages now appear if the sample-data check stalls; that check stops after 8 seconds.
- Relative times no longer show a future duration when the browser clock is behind the server.

### Upgrade

Back up first (see [Backup and restore](docs/self-hosting.md#backup-and-restore)). **Webhook payload 1.1 breaks strict 0.5.x receivers:** before upgrading, accept schema version `1.1` and the new `reopened`, `feedback.conversation_id` and `feedback.source_event_id` fields, or use the updated [payload schema](docs/webhook-payload.schema.json). Check that conversation and source event IDs sent by your app are safe to forward. See [Webhook payload 1.1](docs/self-hosting.md#upgrades). If you run behind a proxy, check the address shown in **Settings** after upgrading; [trusted proxy handling](docs/self-hosting.md#upgrades) now uses the rightmost untrusted `X-Forwarded-For` address. Stop the old container, pull `ghcr.io/ocnai/kebivo:0.6.0` (or update source and rebuild), start it on the same volume, and check `/health/ready`.

## 0.5.1 — 2026-11-28

Safer upgrades: migrations are all or nothing, the container saves a copy before it migrates, and only one Kebivo can use a data volume at a time.

- Upgrades can no longer leave a half-migrated database. All pending migrations now run in one transaction, so a failed migration leaves the database at its previous version and the previous image still starts on it. Before migrating, the container saves a checked copy to `/data/pre-upgrade-<old revision>.sqlite3`, keeps only the latest one, and does not migrate if the copy fails. The copy does not replace your own backups. See [upgrades](docs/self-hosting.md#upgrades).
- Only one Kebivo can use a data volume at a time. A second container on the same volume exits with `Another Kebivo is already using /data; stop it first` instead of taking over the first one's deliveries.
- Database, WAL, backup and lock files in `/data` are now readable only by the container user (mode 0600). Existing database files are changed to 0600 on start. If something on the host reads the volume as another non-root user, give it access again.
- Startup prints each migration log line once instead of twice.
- The app, migrations, backup and lock now always use the same database file. Before, setting `DATABASE_PATH` could leave the app on a file the migrations never touched. If `DATABASE_PATH` and `DATABASE_URL` name different files, startup stops with `DATABASE_PATH and DATABASE_URL name different files; set only DATABASE_URL`. The image sets `DATABASE_URL`, so to move the database in the container, change `DATABASE_URL`. `DATABASE_PATH` on its own only applies where `DATABASE_URL` is unset.
- Each release image is started on `linux/amd64` and `linux/arm64` before it is published as `latest`, and `latest` only moves to the highest release. docs.kebivo.com serves `/.well-known/security.txt`.
- Scope errors now include `details.required_scope` and tell you to create a new token with that scope; the example MCP client gives one-line token and connection errors without a traceback.
- On the group page, a disabled **Select all for split** button now says why: at least one occurrence has to stay in the group.
- The image now installs Debian security updates when it is built, so it no longer waits for the base image to pick them up. This fixes CVE-2026-124851 in `libzstd1`.

### Upgrade

Back up first (see [Backup and restore](docs/self-hosting.md#backup-and-restore)). 0.5.1 adds no migration: the latest is still `0019`, so a 0.5.0 image still starts on the database if you roll back, and an upgrade from 0.5.0 makes no pre-upgrade copy. From 0.4.0 or older, the first start saves `/data/pre-upgrade-<old revision>.sqlite3` before it migrates. Stop the old container before you start the new one; a second container on the same volume exits. Files in `/data` become mode 0600 on start. Pull `ghcr.io/ocnai/kebivo:0.5.1` (or `git pull` and rebuild) and check `/health/ready`.

## 0.5.0 — 2026-11-27

Close the loop on a fix: resolve a group with a note on what you changed, see when the question comes back, and get a weekly digest of what is still open.

- Project tokens can read their project's knowledge gaps with the new opt-in `gaps:read` scope, through `GET /api/v1/groups` or the read-only MCP tool `list_open_gaps`. Results contain only the question, count, first and last seen, tags and status; notes, `user_reference` and other report fields are never returned. Reads are limited to 30 a minute per token (`GAPS_READ_RATE_LIMIT_PER_TOKEN`) and each one is audited. The questions are end-user text, so use a separate token for reading and keep `gaps:read` off the token your assistant uses. Existing tokens keep their scopes. A token may now hold only `gaps:read`. See [read open gaps](docs/rest-api.md#read-open-gaps).
- After you resolve a group, the inbox and group page show "Resolved 3 days ago, no new occurrences since". If the question comes back, the group shows a **Reopened** chip with how many new occurrences arrived since you resolved it. The inbox has a **Reopened** filter, and the dashboard counts groups resolved and reopened in the last 7 days, each linking to the filtered inbox.
- Choosing **Resolved** on a group offers an optional "What did you change?" note, shown beside the resolved or reopened chip. Skipping it still resolves the group.
- The group page puts **Status** first, as a row of buttons at the top of Triage, so it is in view without scrolling. Choosing **Resolved** moves focus to the "What did you change?" note. Merge, Split and Find similar groups move under **More actions**, which opens by itself when you select an occurrence to split. Occurrences with identical text show once, with "6 more reports with identical text, last 11 hours ago" and a button to show them all. A report that reopened the group keeps its own card. The Triage panel no longer stays pinned while you scroll, so its lower controls are always reachable.
- On a 390 px phone, the dashboard, inbox and group page fit the screen with no sideways scrolling. Pages no longer jump while they load: the sample-data banner and the page appear together, and the footer stays below the fold until the content arrives. The summary tiles are grouped as Now, Last 7 days and All time, and the delivery-failure tile shows a warning icon, not only a colour, when deliveries failed.
- The grouping hint and the "Report from your own app" guide now say that only identical wording is grouped by default, and that connecting your bot's model as the LLM judge groups paraphrases.
- After setup, the notice says what to do next: open **Do you ship to Canada?** to see seven sample reports collapse into one, then **Connect your own app**. A new project needs only a name; the slug, description, correction feedback and deduplication mode sit under **More options** with the same defaults. After you create a token, the connect code and **Send test event** follow it directly and the project configuration starts folded. The sample-data banner is one short line on desktop as well as on phones.
- Test events from **Send test event** no longer count as real reports: the GitHub star prompt waits for your first real report, and you can still load sample data after sending one.
- New delivery mode: a weekly digest. A webhook, Slack or email destination can send one message a week, on a day and hour you choose, with the top five open groups by occurrences, each with a link, plus how many groups were resolved and reopened. A week with nothing to report sends nothing, and a digest missed while Kebivo was down is sent once on the next start. After an outage that spans several weeks, one digest covers the whole missed period, up to 28 days. It uses the same retries, signing and delivery log as other deliveries. See [weekly digest](docs/destinations.md#weekly-digest).

### Upgrade

Back up first (see [Backup and restore](docs/self-hosting.md#backup-and-restore)). On start, migration `0019` rebuilds the `destinations`, `routing_matches` and `deliveries` tables to allow the weekly digest mode. Existing destinations, routing matches and deliveries are kept, and feedback, groups and tokens are not touched. The latest migration is `0019`, and a 0.4.0 image will not start on a database that has it, so keep the backup if you may need to roll back. Existing tokens keep their scopes; `gaps:read` is only on tokens you create with it. Pull `ghcr.io/ocnai/kebivo:0.5.0` (or `git pull` and rebuild) and check `/health/ready`.

## 0.4.0 — 2026-11-25

First run with no setup: one `docker run` with a named volume gets you to a filled inbox, with no keys to generate and no CLI step.

- A fresh `docker run` with a named volume now generates keys in `/data/kebivo-secrets.env` and prints a one-time administrator setup link (valid for 60 minutes; restart for a new one). Setup can load labelled, removable sample data: a **Shop assistant** project whose rows are marked **Sample**, kept apart from your own feedback, never sent to an LLM provider, and removable from the sample-data banner. Database-only backups exclude the key file; save the matching keys separately before a restore. See [key custody](docs/self-hosting.md#secrets-and-what-to-protect). Compose and existing installations still use keys from the environment.
- First-run and startup errors say what to do next, and invalid settings are printed on one line.
- After your first real report, the Inbox shows administrators a one-time GitHub star prompt. Dismissing it, or following the link, hides it for good.
- The MCP Registry entry no longer lists required environment variables, links to <https://kebivo.com>, and describes who reports a miss. Keys are generated locally, so no external account or secret is needed to start it.
- Inbox filters and text meet contrast checks, and the Connect tab hover state is readable whether or not the tab is selected.
- The README and Docker quickstart lead with the one-command setup and new screenshots, and the reporting guide covers failures and an app-controlled fallback for chatbots.

### Security

Fixes a slow-regex stall in trace-context parsing (GHSA-mf5v-w3w3-f6cg) that any project token could trigger over MCP. On 0.3.0, set `MCP_ENABLED=false` until you upgrade if you share tokens with agents you don't trust.

### Upgrade

Back up first (see [Backup and restore](docs/self-hosting.md#backup-and-restore)). On start, migrations `0017` and `0018` add the sample-data markers and the star prompt dismissal; they leave existing feedback, groups and routing unchanged. The latest migration is `0018`, and a 0.3.0 image will not start on a database that has it, so keep the backup if you may need to roll back. Keep supplying your existing `SECRET_KEY` and `ENCRYPTION_KEY`; an existing database without them still refuses to start. Pull `ghcr.io/ocnai/kebivo:0.4.0` (or `git pull` and rebuild) and check `/health/ready`.

Two behaviour changes:

- **Browser login with `ALLOWED_ORIGINS` empty.** An existing installation now accepts browser login from an HTTP loopback origin when its host and port match the request `Host`. Previously, empty refused all browser login. A valid administrator password is still required. Set `ALLOWED_ORIGINS` for proxy or public access; other origins remain refused. With it empty, the origin check stops other websites, not other hosts, so keep the port bound to `127.0.0.1`.
- **A differing environment key stops startup.** When `/data/kebivo-secrets.env` holds a key and the environment sets that key to a different value, the container now refuses to start and names the variable, instead of starting with a key that breaks project tokens or stored secrets. Passing the same value, or leaving the variable unset or blank, works as before. To change a key on purpose, delete its line from the file first.

## 0.3.0 — 2026-11-04

Opt-in embeddings grouping, steadier intake under bursts, and a readiness healthcheck in the image. Exact grouping stays the default; nothing changes unless you turn embeddings on.

- Optional embeddings grouping (`semantic.method: embeddings`) compares a new question's vector with recent group representatives, using an Ollama or OpenAI-compatible `/embeddings` endpoint you configure. Question text is sent to that endpoint. Dimensions are inferred, input is lowercased, and the default similarity threshold is 0.93. It is precision-first: in calibration with `nomic-embed-text` it grouped about 3 in 100 paraphrases, and a one-word near miss ("VPN" versus "VPS") can score higher than a real paraphrase. Use the LLM judge method when you need paraphrase grouping. See [deduplication](docs/deduplication.md).
- Embeddings tooling: a backfill of recent group representatives when you enable it, an audited preview with question excerpts and scores, a `kind=embeddings` provider test in the API and UI, and `python -m kebivo.cli dedup-eval` to pick a threshold from your own history. Vectors are kept per provider configuration, so vectors from an earlier model, endpoint or key are not compared with new ones. A failed embedding call leaves the event in its own group; intake and routing continue.
- Under SQLite writer or pool contention, feedback intake waits a bounded time and then returns `503 storage_busy` with `Retry-After: 1` instead of a 500. Retry with the same idempotency key. `/health/ready` stays responsive and reports `routing_backlog` (pending count and oldest pending age). `scripts/feedback-burst.py` reproduces a burst on a disposable instance.
- The image has a `/health/ready` healthcheck, so plain `docker run` shows `(healthy)`. It probes every 2 seconds during start-up (Docker Engine 25+) and every 30 seconds after.
- New examples: Microsoft Teams and GitHub Issues webhook relay recipes, LlamaIndex and Pydantic AI MCP examples, and a loader from the JSON Lines export into SQLite.
- The new Kebivo logo in the app, docs and README. The docs site no longer calls Google Fonts or the GitHub API.

### Upgrade

Back up first (see [Backup and restore](docs/self-hosting.md#backup-and-restore)). On start, migrations `0014`–`0016` add the embeddings tables and columns; they leave existing feedback, groups and routing unchanged. The latest migration is `0016`, and a 0.2.0 image will not start on a database that has it, so keep the backup if you may need to roll back. There are no new required settings. Pull `ghcr.io/ocnai/kebivo:0.3.0` (or `git pull` and rebuild) and check `/health/ready`.

## 0.2.0 — 2026-10-27

A new installation now gets from `docker run` to a routed, signed delivery by copy-paste, with no UI step and no model key.

- `python -m kebivo.cli project create --name "..."` creates a project and prints a `feedback:gap` token once (`--json` for scripts). `bootstrap --password-stdin` reads the admin password from a pipe without warnings.
- The quickstart leads with the published image, uses the real clone URL for the build path, and adds a "Route it" step: run `examples/webhook_receiver.py`, add a webhook destination and rule, and see the receiver verify a signed delivery. A test keeps the documented image tag in step with the package version.
- The project Connect panel has a "Send test event" button that sends a sample gap through normal intake and routing and links to its group. Inbox and dashboard empty states point to it.
- Signing in from an origin that is not allowed now returns a message that lists the configured origins instead of a bare "Invalid Origin".
- Native Slack destination: paste a Slack incoming-webhook URL and Kebivo posts a Block Kit message with the question, project, tags, occurrence count and, when `PUBLIC_URL` is set, a link to the group. The URL is validated to `hooks.slack.com`, stored encrypted and never shown again in full.
- Python client (`sdk/python`, standard library only) and TypeScript client (`sdk/typescript`, ESM, no runtime dependencies, Node 20+) for reporting gaps and corrections, with idempotency keys, bounded retries that honour `Retry-After`, and typed errors. An optional LangChain callback reports a gap when a retriever returns no documents. Install from Git; neither is published to a package index.
- Group detail shows when each occurrence was received.

## 0.1.1 — 2026-10-25

Packaging only; no application changes. The MCP Registry server name is now `io.github.OCNAI/kebivo`, in `server.json` and in the image's `io.modelcontextprotocol.server.name` label. The registry matches the GitHub account's letter case, so it refused the lower-case name used in 0.1.0.

## 0.1.0 — 2026-10-25

Kebivo's first open-source release provides local administration, project-scoped REST and MCP feedback intake, exact and optional semantic grouping, inbox triage, routing to webhook, SMTP, and local inbox destinations, durable retry and restart recovery, retention, and project JSON Lines export. The default installation needs no external account or model.

Retention is enabled by default: feedback older than 180 days, terminal delivery attempt details older than 30 days, and audit records older than 90 days are removed. Set the corresponding environment variable to `0` to disable a class. Backups taken before a retention run still contain older data.

Documentation covers the quickstart, a REST integration guide with runnable cURL, Python and TypeScript examples, the MCP guide, a self-hosting guide (settings, TLS, backup and restore, upgrades, credential rotation, troubleshooting), contribution and security policies, and a third-party license inventory. Kebivo is licensed under Apache-2.0; contributions use a Developer Certificate of Origin sign-off and no CLA.

The container image is published as `ghcr.io/ocnai/kebivo:0.1.0` for `linux/amd64` and `linux/arm64`.

Fixed before release: SMTP delivery tries each allowed address of the mail host in resolver order, instead of failing when the first address refuses the connection.
