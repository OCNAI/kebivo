---
title: Self-hosting Kebivo
description: Run Kebivo in one Docker container with SQLite. Configure TLS, secrets, backups, upgrades and local storage for a self-hosted feedback inbox.
---

# Self-hosting guide

Kebivo runs in one container with one SQLite file. The container serves the API, admin UI and MCP endpoint alongside a background worker. It applies database migrations before accepting traffic. The default install needs no external database, queue or account and makes no outbound connection.

## Requirements

- Docker Engine with the Compose plugin (`docker compose`) for the configuration path below. The [one-command Quickstart](quickstart.md) uses the published image.
- Free disk for the image build and the data volume. The SQLite file grows with your feedback.
- OpenSSL (or another source of random hex) to generate keys.
- A free local port, 8000 by default.
- **Local storage** for the data volume. Network filesystems (NFS, SMB) and running several app replicas on one database are not supported.

## Install

```sh
git clone https://github.com/OCNAI/kebivo.git kebivo
cd kebivo
cp .env.example .env
printf 'SECRET_KEY=%s\n' "$(openssl rand -hex 32)" >> .env
printf 'ENCRYPTION_KEY=%s\n' "$(openssl rand -hex 32)" >> .env
printf 'ALLOWED_ORIGINS=http://127.0.0.1:8000\n' >> .env
docker compose up --build -d --wait
curl -fsS http://127.0.0.1:8000/health/ready
docker compose exec app python -m kebivo.cli bootstrap --email admin@example.org
```

`--wait` (Docker Compose v2.1.1 or later) returns once the healthcheck passes, after migrations finish. Readiness returns `"status":"ok"` with `"database":"ok","search":"ok","worker":"ok"` once migrations are done. The last command prompts for the administrator password; for a `docker run` install, use `docker exec -it kebivo python -m kebivo.cli bootstrap --email admin@example.org`. Then open <http://127.0.0.1:8000/> and sign in. The [README quickstart](../README.md#quickstart) continues from here to the first feedback event.

Compose runs only the `app` service. It builds the image `kebivo:local`, stores SQLite at `/data/app.sqlite3` in the named volume `app-data`, publishes the port on `127.0.0.1` only, probes `/health/ready` every 2 seconds for the first minute and every 30 seconds after that, and restarts the container unless you stop it. The image has the same readiness healthcheck for plain `docker run`; Compose keeps its explicit check so the service uses these settings even with an image override. `docker ps` shows `(healthy)` after the first successful probe, usually within a few seconds of migrations finishing. The fast start-up probing needs Docker Engine 25 or newer; older engines ignore it and wait for the 30-second interval. The container runs as an unprivileged user (UID 10001).

| Command | Effect |
| --- | --- |
| `docker compose logs -f app` | Follow the logs. They contain request metadata and error categories, never feedback content. Until an administrator exists, they also print a one-time `Kebivo setup: …/setup#token=…` URL that creates the administrator: keep it private until setup is done. |
| `docker compose stop` / `docker compose up -d` | Stop and start; data is kept. |
| `docker compose down` | Remove the container; the volume and data are kept. |
| `docker compose down --volumes` | **Deletes the volume and all feedback.** |

## Where your data goes

```text
your app ── report + project token ──▶ Kebivo container ──▶ data volume /data
             (REST or MCP)                                   app.sqlite3: feedback in plain text

Optional, only if you configure them:
  Kebivo ──▶ LLM provider               question text, for semantic grouping
  Kebivo ──▶ webhook, Slack or email    routed reports, to the destinations you add
  you    ──▶ backup file                the whole database, wherever you copy it
  reader ◀── gaps:read token            open-gap questions, through REST or MCP
```

The default install sends nothing off the host. Inside it, only administrators and `gaps:read` tokens see feedback: administrators in the admin UI and the JSON Lines [export](export.md), tokens only open-gap questions through [`GET /api/v1/groups`](rest-api.md#read-open-gaps) or the MCP `list_open_gaps` tool. See [LLM providers](llm-providers.md), [destinations](destinations.md) and [backups](#backup-and-restore).

## Configuration

Settings come from environment variables. Compose reads them from `.env`, which you copy from [`.env.example`](../.env.example). Every value is validated at startup: an invalid or missing required value stops the container with a message that names the variable (never its value). The one-command image creates `/data/kebivo-secrets.env` only on a fresh volume; it never replaces missing keys for an existing database. An environment key that is blank or equal to the file key is fine; a different one stops the container and names the variable. To change a key on purpose, delete that line from the file first.

### Required

| Variable | Purpose |
| --- | --- |
| `SECRET_KEY` | At least 32 characters, not a known placeholder. Keys project-token digests and login-throttle identifiers. Keep it stable: changing it invalidates **every project token**. It does not encrypt data. |
| `ENCRYPTION_KEY` | 64 hex characters (`openssl rand -hex 32`). Encrypts destination secrets and LLM provider keys with AES-256-GCM. On the one-command path it is in `/data/kebivo-secrets.env`; with Compose, store it separately from database backups. Losing it means re-entering those secrets. |
| `ALLOWED_ORIGINS` | Exact, comma-separated browser origins that may sign in, such as `https://feedback.example.org` (scheme, host and port, no path). In production only loopback origins may use HTTP. When empty, browser login works only for an HTTP loopback origin whose host and port match the request `Host`; a sibling port or public origin is rejected. Set it for a reverse proxy. |
| `PUBLIC_URL` | Optional HTTPS origin of this Kebivo instance. Slack destinations include a link to the feedback group when set. |

A wrong-origin 403 lists configured `ALLOWED_ORIGINS` when set. With an empty list, the error tells you to set it for other origins.

### Network and access

| Variable | Default | Purpose |
| --- | --- | --- |
| `APP_BIND_ADDRESS`, `APP_PORT` | `127.0.0.1`, `8000` | Compose only: the host address and port. Keep loopback behind a reverse proxy. |
| `TRUSTED_PROXY_IPS` | Empty | Comma-separated proxy peer IPs (single addresses, not ranges) whose `X-Forwarded-For` is used for client-IP login and rate limits. Forwarded headers from other peers are ignored. If `ALLOWED_ORIGINS` has a public `https://` origin and this is empty, the log and **Settings** warn that every client shares one address, so one client's failed logins can lock out the rest. |
| `MCP_ENABLED` | `true` | `false` removes `/mcp` at startup. |
| `MCP_ALLOWED_HOSTS` | Empty | Extra `host` or `host:port` values accepted in the MCP `Host` header. Loopback and hosts from `ALLOWED_ORIGINS` are always allowed. |

### Limits

| Variable | Default | Purpose |
| --- | --- | --- |
| `FEEDBACK_RATE_LIMIT_PER_TOKEN` | `120` | Submissions per token per minute, shared by REST and MCP. |
| `GAPS_READ_RATE_LIMIT_PER_TOKEN` | `30` | Gap reads per `gaps:read` token per minute, shared by `GET /api/v1/groups` and the MCP `list_open_gaps` tool. |
| `FEEDBACK_RATE_LIMIT_PER_IP` | `300` | Feedback and MCP requests per client IP per minute. Counters are in memory and reset on restart. |
| `IDEMPOTENCY_WINDOW_HOURS` | `24` | How long an idempotency key replays its original event (1–720). |

Request body limits (131,072 bytes for feedback and MCP, 65,536 bytes for `/api/v1/auth/*`, 1 MiB for other `POST`, `PUT` and `PATCH` routes under `/api/v1/`; larger bodies get `413 payload_too_large` before they are read) and the private-network policy for webhooks and LLM providers are fixed in code. Private targets are opted into per destination or provider, not globally.

### Worker and delivery

| Variable | Default | Purpose |
| --- | --- | --- |
| `WORKER_ENABLED` | `true` | `false` pauses routing and delivery; ingestion continues and work waits. |
| `WORKER_CONCURRENCY` | `4` | Simultaneous delivery calls (1–32). |
| `WORKER_POLL_INTERVAL_SECONDS` | `1` | Seconds between worker claims (1–60). |
| `WORKER_SHUTDOWN_GRACE_SECONDS` | `20` | Time for in-flight sends at shutdown (1–120). Compose waits 30 seconds before it kills the container. |
| `DELIVERY_RETRY_SCHEDULE_SECONDS` | `30,120,600,1800,7200` | Retry delays with ±20% jitter; up to six automatic attempts. |
| `DELIVERY_RETRY_AFTER_MAX_SECONDS` | `7200` | Largest `Retry-After` from a receiver that is honoured. |
| `LLM_MAX_CONCURRENCY` | `2` | Simultaneous semantic-deduplication model calls (1–8). Add it to `compose.yaml` if you change it. |

### Retention

| Variable | Default | Deletes |
| --- | --- | --- |
| `FEEDBACK_RETENTION_DAYS` | `180` | Feedback events older than this, with their deliveries and search rows. |
| `DELIVERY_LOG_RETENTION_DAYS` | `30` | Attempt details of finished deliveries. The delivery and its status stay. |
| `AUDIT_RETENTION_DAYS` | `90` | Audit entries. |

Values are whole days from 1 to 36500; `0` turns off automatic deletion for that class. Retention is **on by default**. The worker runs it once a day. See [retention](retention.md) for the schedule, the CLI and what is kept.

### Other

| Variable | Default | Purpose |
| --- | --- | --- |
| `ENCRYPTION_KEY_PREVIOUS` | Empty | The old key, only while [rotating](#rotate-credentials) `ENCRYPTION_KEY`. |
| `LLM_API_KEY_*` | None | Optional provider keys referenced by name from an LLM provider (`api_key_env`). Compose does not pass them by default: add them under `environment:` in a `compose.override.yaml`. See [LLM providers](llm-providers.md). |
| `APP_ENV` | `production` in the image | `development`, `test` or `production`. Production enforces the key and origin rules. |
| `DATABASE_URL` | `sqlite:////data/app.sqlite3` | Must be a SQLite file URL; SQLite URI mode (`uri=true`) is unsupported. Compose fixes it to the volume. |
| `DATABASE_PATH` | From `DATABASE_URL` | Optional. If you set it, it must name the same file as `DATABASE_URL`, or startup stops. Prefer setting only `DATABASE_URL`. |
| `KEBIVO_SECRETS_FILE` | `/data/kebivo-secrets.env` in the image | Where the image keeps generated keys. On a fresh volume with `SECRET_KEY` or `ENCRYPTION_KEY` unset, startup writes the missing ones here (mode 0600), then reads them from this file on every start. An environment key that differs from the file stops startup. Set it empty to turn this off and pass both keys yourself. |
| `DISPLAY_NAME` | `Kebivo` | Backend display name (the OpenAPI title). The UI name comes from `config/project.json` at build time. |

Compose passes only the variables listed in `compose.yaml`. Restart the container after changing `.env`: `docker compose up -d`.

## Administrator access

There is exactly one administrator and no public signup. Create it from a trusted shell. The CLI reads the password twice without echo and requires at least 12 characters. Never pass passwords as arguments or environment values.

```sh
docker compose exec app python -m kebivo.cli bootstrap --email admin@example.org
# Started with docker run? Use the container name and -it, so the prompt has a terminal:
docker exec -it kebivo python -m kebivo.cli bootstrap --email admin@example.org
```

Sessions last eight hours with a 30-minute idle timeout, use an `HttpOnly`, `SameSite=Lax` cookie (Secure over HTTPS), and store only a digest of the session token. Cookie-authenticated writes need the configured `Origin` and the session's `X-CSRF-Token`.

Failed logins are throttled over a 15-minute window. Throttled requests return `429` with a `Retry-After` header, even for the correct password, and the sign-in page shows the wait.

- Five failures for one e-mail from one IP address lock that e-mail on that address only. The same account can still sign in from another address.
- Twenty failures from one IP address, for any e-mails, lock that address.
- For login limits, IPv6 addresses in the same `/64` share one address bucket; IPv4 addresses are counted individually.
- After ten failures for one e-mail from all addresses, each further attempt waits after the last failure: 1 second, doubling up to 60 seconds. This slows guessing from many addresses to about one attempt a minute. An address that signed in to that e-mail in the last 30 days skips this delay, but not the two locks above. So an attacker with many addresses can still make the administrator wait at a new address, but not at the one they usually sign in from.

Behind a proxy, set `TRUSTED_PROXY_IPS`. If it is unset, every client shares the proxy's address, so one client's failed logins can lock everyone out.

To reset a lost password, or to get back in while failed attempts keep your address throttled (this signs out every session and clears the login throttle):

```sh
docker compose exec app python -m kebivo.cli reset-password --email admin@example.org
# Started with docker run:
docker exec -it kebivo python -m kebivo.cli reset-password --email admin@example.org
```

Without `-it` the command stops with "Run with docker exec -it (needs a terminal), or use --password-stdin". To reset from a script, pipe the new password on one line to `--password-stdin` (use `-i`, not `-it`). If you send a second non-empty line, it must match the first:

```sh
printf '%s\n' "$NEW_ADMIN_PASSWORD" | docker compose exec -T app python -m kebivo.cli reset-password --email admin@example.org --password-stdin
# Started with docker run:
printf '%s\n' "$NEW_ADMIN_PASSWORD" | docker exec -i kebivo python -m kebivo.cli reset-password --email admin@example.org --password-stdin
```

## Reverse proxy and TLS

For access from other machines, terminate TLS at a reverse proxy and keep the app port bound to loopback. Plain HTTP is only for loopback development; never publish the app port directly. An Nginx example with an existing certificate:

```nginx
server {
    listen 443 ssl;
    server_name feedback.example.org;
    ssl_certificate /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $remote_addr;
    }

    add_header Strict-Transport-Security "max-age=31536000" always;
}
```

Then:

- Redirect HTTP to HTTPS.
- Set `ALLOWED_ORIGINS=https://feedback.example.org`.
- Set `TRUSTED_PROXY_IPS` to the proxy's peer address as the container sees it. With the proxy on the host and Docker's default bridge this is the bridge gateway, for example `172.17.0.1` (see `docker network inspect` for the Compose network's gateway).
- List every proxy hop in `TRUSTED_PROXY_IPS`; proxies that append to `X-Forwarded-For` are supported. Each entry is a single address; ranges such as `10.0.0.0/8` are not supported. `10.0.0.5` also matches a proxy that connects as `::ffff:10.0.0.5`.
- Keep the `Authorization` header and the original `Host` for `/mcp`. Because the host in `ALLOWED_ORIGINS` is already allowed for MCP, this setup needs no `MCP_ALLOWED_HOSTS`. If the public URL has a non-default port, include it.

Caddy, Traefik or a cloud load balancer with a fixed address work the same way: TLS at the edge, the original `Host`, and every proxy hop in `TRUSTED_PROXY_IPS`. `TRUSTED_PROXY_IPS` takes single addresses only, so a CDN whose edges use many addresses can't be listed. Behind one, Kebivo sees the CDN edge as the client, and clients that reach Kebivo through the same edge share its login and rate limits. Check **Your address as Kebivo sees it** in **Settings**.

### No certificate? Use a tunnel

Production Kebivo refuses a plain `http://` origin other than loopback, such as `http://192.168.1.20:8000`, because the session cookie and password would cross the network unencrypted. Without a certificate, reach the server through an SSH or VPN tunnel and use the loopback address instead. From your computer:

```sh
ssh -N -L 8000:127.0.0.1:8000 you@192.168.1.20
```

Leave it running and open `http://127.0.0.1:8000`, including the setup link from the logs. The tunnel needs no `ALLOWED_ORIGINS`. If you already set `ALLOWED_ORIGINS`, add `http://127.0.0.1:8000` to it. If local port 8000 is taken, pick another, such as `-L 8080:127.0.0.1:8000`, and open that port; the setup link then needs the same port change. Over a VPN such as WireGuard or Tailscale, run the same command against the server's VPN address.

## Secrets and what to protect

| Where | What it holds | Protect it |
| --- | --- | --- |
| `.env` | `SECRET_KEY`, `ENCRYPTION_KEY`, `ENCRYPTION_KEY_PREVIOUS`, any `LLM_API_KEY_*` | Readable only by the operator (`chmod 600 .env`). Never commit it. |
| One-command volume `kebivo-data`: `/data/kebivo-secrets.env` | Generated `SECRET_KEY` and `ENCRYPTION_KEY` (mode 0600). A whole-volume copy includes both keys. | Restrict volume access and whole-volume copies. |
| Data volume: `/data/app.sqlite3` and its `-wal` and `-shm` files | **Feedback content in plain text**, admin password hash (Argon2), project-token and session digests, destination and LLM secrets encrypted with `ENCRYPTION_KEY`, audit history | Local disk with restricted access. |
| Database-only `backup` output | Everything in the database, **without** `/data/kebivo-secrets.env` | Store off the host with restricted access and your own retention period; save matching keys separately. |

Feedback is not encrypted at rest. Use disk or volume encryption if your policy needs it. On the zero-config path, `ENCRYPTION_KEY` sits beside the ciphertext it protects: anyone with a whole-volume copy can read stored destination and LLM secrets. That is the tradeoff for a local trial without an env file. For ongoing use, keep the matching keys separately from database-only backups. An existing database restored without its keys refuses to start; replacing `SECRET_KEY` invalidates every project token, and replacing `ENCRYPTION_KEY` makes stored secrets unreadable.

To move a one-command install to managed keys, copy its existing key file before stopping the container, keep the copy private, then restart the **same volume** with the env file. Do not generate new values. `docker rm` forgets the options the container was started with, so first note any `-e`, `--env-file` or `-p` options you added, such as `ALLOWED_ORIGINS` or `TRUSTED_PROXY_IPS`, and repeat them in the new `docker run`. The first command prints the container's environment. It also lists variables the image sets itself, such as `PATH`, `DATABASE_URL` and `KEBIVO_SECRETS_FILE`; don't repeat those:

```sh
docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' kebivo
(umask 077; docker cp kebivo:/data/kebivo-secrets.env ./kebivo.env && chmod 600 ./kebivo.env)
docker stop kebivo
docker rm kebivo
# Add your own -e / --env-file options, and change -p if yours differs.
docker run --name kebivo -p 127.0.0.1:8000:8000 -v kebivo-data:/data \
  --env-file ./kebivo.env ghcr.io/ocnai/kebivo:0.7.1
```

You can also move your `-e` settings into `kebivo.env`: the new container reads that file.

After verifying the restart and a database-only backup, keep `kebivo.env` in your managed secret storage. To make a whole-volume copy independent of the keys, remove `/data/kebivo-secrets.env` from the volume only after confirming the env file supplies **both** keys on restart. If an environment key is omitted, the remaining file key is still used. If the environment sets a key to a different value from the one in `/data/kebivo-secrets.env`, the container refuses to start and names the variable. To change a key on purpose, delete that line from the file first.

## Backup and restore

Back up while the app runs. The command uses SQLite's online backup API, checks the copy's integrity and migration version, and streams a single self-contained file to the host. **Do not copy `/data/app.sqlite3` alone while the app runs:** the WAL file may hold committed changes.

```sh
umask 077
mkdir -p backups
backup_file="backups/app-$(date -u +%Y%m%dT%H%M%SZ).sqlite3"
if docker compose exec -T app python -m scripts.sqlite_maintenance backup > "$backup_file"; then
  echo "Saved $backup_file"
else
  rm -f "$backup_file"
  echo "Backup failed" >&2
fi
```

Run it on a schedule (for example from cron) and copy the files off the host. This command outputs only SQLite. For a one-command install, also save the matching key file separately with `docker cp kebivo:/data/kebivo-secrets.env ./kebivo.env` and restrict it to the operator (`chmod 600 ./kebivo.env`).

To restore, first take a fresh backup of the current database, then stop the app. The restore validates the input before it replaces anything, checkpoints the old WAL and removes stale WAL and SHM files. It runs in a one-off container on the same volume; the app must not run meanwhile.

```sh
BACKUP_FILE=backups/app-YYYYMMDDTHHMMSSZ.sqlite3
docker compose stop app
docker compose run --rm --no-deps -T --entrypoint python app -m scripts.sqlite_maintenance restore < "$BACKUP_FILE"
docker compose up -d --wait app
curl -fsS http://127.0.0.1:8000/health/ready
```

Restore the matching `.env` before `docker compose up -d app`. For a one-command install, restore the saved `/data/kebivo-secrets.env` to the same volume or pass the matching keys with `--env-file` before starting the restored database. Startup refuses to generate replacements for an existing database. At startup, pending migrations upgrade an older backup; a backup from a newer, unknown version stops startup. Keep the pre-restore backup until you have checked the UI and the health endpoint.

**Retention and backups.** Retention and manual deletion remove data from the live database (SQLite secure delete, then a WAL checkpoint), but **not from backups taken earlier**. Restoring an old backup brings deleted feedback back until the next retention run removes it again. Expire old backups according to your own policy.

## Upgrades

Migrations are versioned and run automatically before the server starts. All pending migrations run in one transaction: if one fails, startup stops and the database stays at its previous version, so the previous image still starts on it.

Before it migrates, the container saves a checked copy of the database next to it, as `/data/pre-upgrade-<old revision>.sqlite3`, named after the migration the database was at (for example `pre-upgrade-0018_star_prompt_dismissal.sqlite3`). It keeps only the latest automatic copy, logs its path in one line, and does not migrate if the copy fails. Allow about twice the database size in free space while it backs up. A migration that rebuilds a table needs roughly that table's size again: 0.7.0's `0020` copies the whole reports table, so a 204 MB database grew to 280 MB. A start removes temporary backup files left by an interrupted backup. A start that has nothing to migrate makes no copy, and neither does an older image on a database from a newer release; that start stops without touching the database or the copy. The copy is on the same volume and has no keys, so it does not replace your own backups (step 2). It holds everything the database held at that moment, and retention and deletes don't touch it: delete `/data/pre-upgrade-*.sqlite3` once the new version works.

Only one Kebivo can use a data volume at a time. The container holds a lock on `/data/.kebivo.lock` while it runs; a second container on the same volume exits with `Another Kebivo is already using /data; stop it first`, and the first keeps serving. Stop the old container before starting the new one.

**If you started with `docker run`:** Back up the database as described in [Backup and restore](#backup-and-restore), using `docker exec` for this container, and save its matching `/data/kebivo-secrets.env` key file before stopping it:

```sh
umask 077
mkdir -p backups
backup_file="backups/app-$(date -u +%Y%m%dT%H%M%SZ).sqlite3"
docker exec kebivo python -m scripts.sqlite_maintenance backup > "$backup_file"
docker cp kebivo:/data/kebivo-secrets.env ./kebivo.env && chmod 600 ./kebivo.env
```

`docker rm` forgets the options the container was started with. Before you stop it, note any `-e`, `--env-file` or `-p` options you added, such as `ALLOWED_ORIGINS` or `TRUSTED_PROXY_IPS`. Without them, sign-in at your public URL fails, or every client behind your proxy shares one rate limit. This prints the container's environment. It also lists variables the image sets itself, such as `PATH`, `DATABASE_URL` and `KEBIVO_SECRETS_FILE`; don't repeat those:

```sh
docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' kebivo
```

After the backup succeeds, replace `0.7.1` below with the release tag you are upgrading to (shown here for a 0.7.0 install), then pull and start that image with the same named volume and your options:

```sh
docker pull ghcr.io/ocnai/kebivo:0.7.1
docker stop kebivo && docker rm kebivo
# Add your own -e / --env-file options, and change -p if yours differs.
docker run -d --name kebivo -p 127.0.0.1:8000:8000 \
  -v kebivo-data:/data ghcr.io/ocnai/kebivo:0.7.1
curl --retry 30 --retry-all-errors --retry-connrefused --retry-delay 1 -fsS http://127.0.0.1:8000/health/ready
docker exec kebivo python -m kebivo.cli version
```

The `kebivo-data` volume carries the database and key file into the new container. Store the key copy separately from the database backup. `docker volume rm kebivo-data` deletes that data; `docker compose down --volumes` deletes Compose volumes. To go back, restore the backup and start the previous image tag.

1. Read [`CHANGELOG.md`](../CHANGELOG.md) for configuration changes.
2. Take a backup (above) and keep `.env` or the one-command volume's key file separately.
3. Update the source and rebuild. `--pull --no-cache` fetches the current base image and Debian security updates instead of reusing cached layers:

   ```sh
   git pull
   docker compose build --pull --no-cache
   docker compose up -d --wait
   curl -fsS http://127.0.0.1:8000/health/ready
   ```

4. Check the version in **Settings** or with `docker compose exec app python -m kebivo.cli version`.

The data volume survives the rebuild. To go back, restore the backup you took and check out the matching source; migration downgrades can drop data and are not an upgrade path. Release maintainers verify each version with an image-to-image upgrade check on a populated volume (see [releasing](releasing.md)).

**Trusted proxies from 0.6.0:** Kebivo uses the rightmost `X-Forwarded-For` address that isn't in `TRUSTED_PROXY_IPS`. With two proxy hops, such as a CDN in front of Nginx, and only Nginx listed, clients that come through the same CDN edge now share its address for login and rate limits, and no warning appears. After upgrading behind a proxy, open **Settings** and check that **Your address as Kebivo sees it** is your own.

**Webhook payload 1.1 from 0.6.0 (breaking for strict receivers):** Webhook deliveries now send `schema_version` `"1.1"` with an optional top-level boolean `reopened` and two new optional `feedback` fields, `conversation_id` and `source_event_id`. A receiver that validates against the 0.5.x schema, which accepts only `"1.0"` and no extra fields, rejects every delivery, and those deliveries retry and then fail. Before you upgrade, make the receiver accept `"1.1"`, `reopened` and the two `feedback` fields, or validate with the new [payload schema](webhook-payload.schema.json), which accepts both versions. Your receiver also starts getting each report's `conversation_id` and `source_event_id` exactly as your app sent them, including on deliveries still pending from 0.5.x, so check what you put in them (a phone number or email address, for example) before you upgrade; there is no setting to leave them out.

**Browser login change from 0.3.0:** An install with `ALLOWED_ORIGINS` empty previously refused every browser login. It now permits a valid administrator login from an HTTP loopback origin only when the browser origin exactly matches the request host and port. Set `ALLOWED_ORIGINS` explicitly if you need access through a proxy; an empty value still rejects public origins and a different local port. With it empty, the origin check stops other websites, not other hosts, so keep the port bound to `127.0.0.1`.

## Rotate credentials

| Credential | How |
| --- | --- |
| **Project token** (leaked or no longer needed) | Revoke it in the admin UI (project → **Project tokens** → **Revoke**) or with `POST /api/v1/projects/{id}/tokens/{token_id}/revoke`. It stops working on the next request. Issue a new token and update the client first if you need continuity. Give each client its own token so you can revoke one without affecting others. |
| **Admin password** | `python -m kebivo.cli reset-password --email ...` (above). Every session is revoked. |
| **Webhook signing secret** | **Rotate** on the destination, or `POST /api/v1/destinations/{id}/rotate-signing-secret`. The new secret is shown once; update the receiver. |
| **Webhook headers, SMTP password, LLM API key** | Enter the new value in the destination or LLM provider form. Values are write-only and never shown again. |
| **`ENCRYPTION_KEY`** | Put the current key in `ENCRYPTION_KEY_PREVIOUS`, set a new `ENCRYPTION_KEY`, stop the app, run `docker compose run --rm --no-deps app python -m kebivo.cli reencrypt-secrets`, start the app, then remove `ENCRYPTION_KEY_PREVIOUS`. Startup refuses secrets that no configured key can decrypt. |
| **`SECRET_KEY`** | Changing it invalidates every project token and resets login throttling. Set the new key, restart, then issue new tokens to every client. Only do this if the key leaked. |

If the host or a backup may be compromised, rotate all of the above: tokens, admin password, both keys and every destination and provider secret.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Container exits at startup | `docker compose logs app` or `docker logs kebivo`. The message names the invalid variable (for example a short `SECRET_KEY` or missing `ENCRYPTION_KEY`) or the failed migration. For an existing database, restore its original key file or pass the matching keys; startup will not mint replacements. |
| `docker compose up` says `Set SECRET_KEY ...` | The variable is missing from `.env`. |
| Sign-in fails with a forbidden error | With `ALLOWED_ORIGINS` set, the URL must match an entry exactly, including scheme and port. When empty, use HTTP loopback with the same host and port as the request. From another machine, use an [HTTPS proxy](#reverse-proxy-and-tls) or an [SSH tunnel](#no-certificate-use-a-tunnel). |
| Setup link expired or missing | Check `docker logs kebivo`. A link prints only while no administrator exists; restart for a new 60-minute link. Change `8000` in it if you remapped the host port. |
| `/health/ready` returns `503` | `"database":"unavailable"`: the volume or file is not readable. `"search":"unavailable"`: the search index failed to start. `"worker":"stopped"`: the worker crashed; check the logs and restart. `"worker":"disabled"` with status `ok` only means `WORKER_ENABLED=false`. |
| `/health/ready` shows a rising `routing_backlog.pending_count` | Routing jobs are waiting. `oldest_pending_age_seconds` shows how long the oldest has waited. A growing queue with `worker: ok` means the worker is running but intake exceeds its processing rate; a stopped worker returns 503. Queued work alone does not fail readiness. Both backlog fields may be `null` if the short read-only metrics query fails; the separate database probe still determines database readiness. |
| Port 8000 is in use | Set `APP_PORT` in `.env` and use that port in your URLs and `ALLOWED_ORIGINS`. |
| Rate limits hit everyone at once behind a proxy | `TRUSTED_PROXY_IPS` is not set, so every request appears to come from the proxy. |
| Startup says `Production ALLOWED_ORIGINS must use HTTPS except loopback` | An `http://` origin other than loopback is listed. Use an [HTTPS proxy](#reverse-proxy-and-tls) or an [SSH tunnel](#no-certificate-use-a-tunnel). |
| MCP returns `421` | The `Host` the client uses is not in `ALLOWED_ORIGINS` or `MCP_ALLOWED_HOSTS`, or the proxy does not forward the original `Host`. |
| A webhook or provider is rejected as unsafe | Private, loopback and metadata addresses are blocked unless the destination or provider opts into private networks; metadata addresses are always blocked. |
| Deliveries stay `retry_scheduled` | Open `/deliveries` for the attempt error. Fix the receiver; retries continue on schedule, or use **Retry** after a final failure. |
| `database is locked` or corruption on a network share | Move the volume to local storage. |
| Group counts look wrong | `docker compose exec app python -m kebivo.cli check-groups`. |

Report security problems as described in [`SECURITY.md`](../SECURITY.md), not in a public issue.

### Startup stopped

The container exits and the log ends with a line that names the problem. For example:

- `SettingsError: DATABASE_URL must be a SQLite URL, such as sqlite:////data/app.sqlite3`: Kebivo stores data only in SQLite. Remove `DATABASE_URL` from your `docker run -e` options or env file, or set it to `sqlite:////data/app.sqlite3`. Compose already sets it.
- `Cannot write to /data as uid 10001. Fix: …`: see [Data directory not writable](#data-directory-not-writable).
- `Another Kebivo is already using /data; stop it first`: another container still runs on the same volume. Stop it (`docker ps` shows it), then start again.
- `This database was written by a newer Kebivo (revision …)`: you started an older image on a database a newer release migrated. Start that release again (best, since it keeps everything), or restore the `/data/pre-upgrade-*.sqlite3` copy the message names, which loses anything written since that upgrade. Without a copy it says to restore a backup. Startup changed nothing.
- `Permission denied: '/data/.kebivo.lock'`: Kebivo cannot open the instance lock on the data volume, usually because files in it belong to another user such as root. Give uid 10001 ownership of the volume and its files, for example `sudo chown -R 10001:10001 <host directory>`, and start again.
- `Not enough free space in /data to back up the database before updating it. Free space or enlarge the volume, then start again. The database was not changed.`: the volume filled up while startup saved its pre-upgrade copy. Free space on the volume, or give it more, and start again. Startup removes the partial copy.
- `Not enough free space in /data to update the database. Free space or enlarge the volume, then start again. The database was not changed.`: the volume filled up while startup created or migrated the database. SQLite rolled the whole migration back. Free space on the volume, or give it more, and start again.
- `Pre-upgrade backup failed, not migrating: …`: the container could not save the automatic copy before an upgrade for another reason. Check the error after the colon; nothing was migrated.

### Data directory not writable

Kebivo runs as uid 10001 and stores everything in `/data`. If it can't write there, the container exits with `Cannot write to /data as uid 10001. Fix: sudo chown -R 10001:10001 <host directory>, drop :ro from the volume, then restart`, whether the keys are generated or supplied. If the directory stops being writable while Kebivo runs, `/health/ready` returns 503 with `"database": "not_writable"` and the log shows the same line once. This usually means a bind mount owned by root, or a volume mounted read-only:

```sh
sudo chown -R 10001:10001 /srv/kebivo   # the host directory you mount at /data
docker run ... -v /srv/kebivo:/data ... # no :ro
```

Then start the container again.

## Intake capacity check

The 0.2.0 one-host observation used 4 CPU cores, 7.6 GiB RAM, 10,000 reports, 8 concurrent writers, and a load generator on the same host. It saw 9 SQLite lock HTTP 500s, p95 response time 1.1 seconds, and a 5.2-second maximum. A 12,000-job routing queue drained at roughly 24–30 jobs per second. These are observations from one host, not capacity guarantees. Keep the database on local storage and watch `routing_backlog` during bursts. Increase host capacity or reduce intake if the pending age keeps growing; SQLite still has one writer, and a sustained overload may return retryable 503s.

`/health/ready` is public. Its aggregate queue count and oldest age reveal approximate intake and routing activity; restrict access at your proxy if that information is sensitive. Under pool or writer contention, feedback requests return `503 storage_busy` with `Retry-After: 1` after a bounded wait. A `202` is the only acceptance confirmation. Retry `503` with the same idempotency key. Admin test events also return retryable `503` under storage contention, but they do not support idempotency keys, so a retry after an uncertain network result may create another test event. If the `/data` volume fills up, reports return `507 storage_full` and nothing is stored; earlier reports stay intact. Free space, then retry with the same key and take a backup.

In a disposable worker-enabled run with rate limits raised, 1,000 reports at 8 writers returned 1,000 `202` (p95 0.655 s, maximum 3.065 s). At 32 writers, 999 returned `202` and one returned retryable `503`; 999 persisted, p95 was 1.761 s, and the maximum was 3.459 s. There were no `500` or network errors. These are same-host observations, not capacity guarantees.

To reproduce a burst on a disposable instance with a project token, set `FEEDBACK_RATE_LIMIT_PER_TOKEN=20000` and `FEEDBACK_RATE_LIMIT_PER_IP=20000` before starting the server. Point the script at the same SQLite file used by that server; do not run it against production feedback:

The script accepts loopback targets by default. `--allow-remote` is required for any other host because it sends the project token to the chosen URL. It opens the database read-only and exits nonzero unless at least one response is `202`, every response is `202`, `429`, or `503`, and the number of `202` responses matches persisted rows. A retryable `429` or `503` can be an expected overload result.

```sh
export KEBIVO_BURST_TOKEN='<disposable project token>'
python3 scripts/feedback-burst.py --url http://127.0.0.1:8000 --database /path/to/app.sqlite3 --events 10000 --writers 8
curl -fsS http://127.0.0.1:8000/health/ready
```

The script prints counts by HTTP status (including 202, 429, and 503), persisted event count, p95, and maximum latency. On failure, it also prints counts for unexpected responses. Use the same settings and host for before/after comparisons; network and disk differences change the result.
