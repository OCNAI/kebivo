# Changelog

## Unreleased

See whether your bot is still reporting, and catch the misses your model answers anyway: each project shows its last real report, a resolved group says whether the project kept reporting, and new REST recipes report turns with no sources and answers your user rated thumbs-down.

- **Breaking for strict receivers: webhook payload is now 1.1.** A receiver validating against the 0.5.x schema (`"const": "1.0"`, no extra fields) rejects every delivery, and those deliveries retry and then fail. Before upgrading, accept `"1.1"`, the optional top-level boolean `reopened` and the two optional `feedback` fields below, or validate with the new [payload schema](docs/webhook-payload.schema.json), which accepts both `1.0` and `1.1`. Receivers also start getting each report's `conversation_id` and `source_event_id` exactly as your app sent them, including on deliveries still pending from 0.5.x, so check what you put in them (a phone number or email address, for example) before upgrading; there is no setting to leave them out. This is why the next release is 0.6.0. See [upgrades](docs/self-hosting.md#upgrades).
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
