---
title: Webhook, Slack and email destinations
description: Configure Kebivo webhook, Slack and SMTP destinations, test delivery and inspect retries for routed feedback.
---

# Destinations

## Using the dashboard

Open **Destinations** at `/destinations`. The list shows each destination's type, enabled state and delivery mode. For webhook and Slack destinations, it shows the origin but hides the path. Create or edit webhook, Slack and SMTP settings here. Saved secrets are masked; you can replace or clear them, but the API will not return their values. Copy a signing secret before dismissing the panel because it appears only once after creation or rotation. **Test** works even when a destination is disabled. The built-in inbox can only be enabled or disabled.

Admin cookie sessions manage destinations through `GET/POST /api/v1/destinations` and `GET/PATCH/DELETE /api/v1/destinations/{id}`. Writes require `Origin` and `X-CSRF-Token`. Names are unique without regard to case. The built-in inbox is listed and can only be enabled or disabled. The inbox keeps every accepted event regardless of routing.

A destination has a `name`, `type` (`webhook`, `slack` or `smtp`), `enabled`, `delivery_mode` (`new_groups_only`, `every_occurrence` or `weekly_digest`, see [weekly digest](#weekly-digest)) and a type-specific `config` object. `new_groups_only` sends new and reopened groups, or the first non-failed delivery to that destination for a group; `every_occurrence` sends each routed event. See [deduplication](deduplication.md). Webhook and SMTP destinations also have `allow_private_network`, which defaults to false. Opt in only for a trusted private endpoint; the sender checks resolved addresses and pins the selected address for the connection. Slack requires it to remain false.

`POST /api/v1/destinations/{id}/test` sends a synthetic `test:true` message and records a `destination.tested` audit event with outcome and category, even when the destination is disabled. It creates no delivery or attempt row and is limited to ten calls per minute per admin session. Webhook sends use `X-Delivery-ID`; signing uses the Standard Webhooks headers described below. See [routing and delivery](routing.md) for retries and logs.

Webhook configuration: `url`, `auth` (`{"type":"none"}`, bearer with `token`, or header with `name` and `value`), optional `signing`, up to 10 `custom_headers`, and `timeout_seconds` from 1 to 30 (default 10). URLs require HTTPS unless private network access is enabled; userinfo and fragments are rejected. Literal metadata, link-local, and other always-blocked IP addresses are rejected when saving, even with `allow_private_network=true`. Trusted private addresses such as `10.0.0.1` remain available with the opt-in. Header names must be valid HTTP tokens. Hop-by-hop, Host, Content-Length, Content-Type, Authorization and `webhook-*` names are reserved.

SMTP configuration: `host`, `port`, `tls_mode` (`starttls` by default, `implicit_tls`, or `none`), optional `username` and `password`, `from`, 1 to 20 `to` addresses, and `timeout_seconds` from 1 to 30 (default 15). A password requires TLS.

Slack configuration: choose **New Slack** in Destinations and enter a Slack incoming-webhook URL under `https://hooks.slack.com/services/`; optional `timeout_seconds` is 1–30 (default 10). After saving, the full URL is hidden: the form and list show only `https://hooks.slack.com` and indicate that the path is hidden. Enter a replacement URL when editing to rotate it. Use **Test** to send a synthetic message and inspect the result. The URL is encrypted and returned only as `{ "set": true }`. Slack receives a Block Kit message with the question, project, tags and occurrence count. Set `PUBLIC_URL` to Kebivo's HTTPS origin to include a button linking to the group. Slack sends use the normal queue, retry schedule, delivery log, test send and checked-address HTTPS sender. The private-network opt-in is rejected for Slack.

The webhook and Slack URLs, bearer token, header values, signing secret and SMTP password are encrypted in the destination row. Responses show only `{ "set": true }` for a stored secret. The webhook and Slack responses also give `url_origin` and `url_has_path`, never the path itself. On PATCH, an omitted field keeps its value; `null` clears it and a string replaces it, subject to validation. A signing secret is returned once when signing is enabled or from `POST /api/v1/destinations/{id}/rotate-signing-secret`; save it immediately. A destination referenced by any rule, fallback or delivery cannot be deleted.

Set `ENCRYPTION_KEY` to 64 random hex characters (`openssl rand -hex 32`) in production and back it up with SQLite. Destination secret JSON uses AES-256-GCM, bound to the destination ID. To rotate the key, set a new `ENCRYPTION_KEY`, put the old key in `ENCRYPTION_KEY_PREVIOUS`, stop the application, run `python -m kebivo.cli reencrypt-secrets`, then remove the old key. Startup refuses a destination whose key is unavailable.

For `make dev`, export a stable `ENCRYPTION_KEY` before starting. Without one, each reload generates a fresh key and previously saved destination secrets become unreadable. A damaged secret row is still listed with `secrets_unavailable: true`; metadata can be edited, while secret or config edits return `409` until the secret is repaired.

## Weekly digest

Set **Delivery mode** to **Weekly digest** to get one short message a week instead of a message per group. Pick a day and an hour; the default is Monday at 09:00. The hour is in the server's time zone: the container's `TZ` setting, or UTC if it is unset. In the API, send `"delivery_mode": "weekly_digest"` with `digest_weekday` (0 is Monday, 6 is Sunday) and `digest_hour` (0–23). Webhook, Slack and SMTP destinations can send a digest; the built-in inbox cannot.

Routing works as before: rules and the fallback decide which events reach the destination. An event routed to a digest destination creates no delivery of its own; the routing record shows `digest_queued`. At the scheduled time Kebivo sends one digest per project that had routed events, covering the seven days before that time (longer after an outage, see below):

- the top five open groups by routed occurrences in the period, each with its representative question, the count, when it was last seen and a link to the group (the link needs `PUBLIC_URL`)
- how many open groups had occurrences in the period, so you know if there are more than five
- how many of the destination's groups were resolved and reopened in the period
- "No real reports from <project> since <date> (test events don't count)" when the project sent no reports at all in the period but did send reports routed to this destination in the 28 days before it. A token that was revoked, a changed Kebivo URL or a deploy that dropped the reporting call looks like a quiet week, so the digest says when the last report came in. Test events don't count, even if the digest lists one as a group, and neither do [imported](import.md) reports. Once the last report is more than 28 days older than the start of the period (35 days before a normal weekly digest), the line stops, so a project you no longer use doesn't come back every week.

A week with none of these sends nothing. Sample data is never included. The first digest goes out at the first scheduled time after you choose the mode or change the day or hour, never at once. If Kebivo is down at the scheduled time, it sends the digest once when it starts again; a restart never sends a period twice. If it was down for more than one scheduled time, you get one digest, not one per missed week: it covers everything since the last digest it handled, up to 28 days. Events older than that are not sent. The period in the message (`period.start` and `period.end` in a webhook, the date range in Slack and email) shows what it covers.

Digests use the same queue, retries, signing and delivery log as other deliveries. The delivery log shows them as **Weekly digest**. The message is built from current data each time it is sent, so a retry reflects groups resolved in the meantime. Nothing is generated by a model, and nothing is sent anywhere except the destination. **Test** on a digest destination sends a synthetic digest with `test: true`.

**When to pick it.** Use per-group delivery (`new_groups_only`) when someone acts on each new gap as it arrives, for example a support channel that triages questions. Use the weekly digest when you review gaps in batches, or when a busy bot would flood a Slack channel, especially if similar questions do not group (see [deduplication](deduplication.md)). You can use both: create two destinations for the same webhook or channel, one per mode.

Slack receives a header with the project name, a line with the counts, and one section per group with a **View group** button when `PUBLIC_URL` is set. Slack and email show the "No real reports" line under the counts. Email has the subject `[Weekly digest] <project> — <n> open groups`, or `[Weekly digest] <project> — no real reports since <date>` when the project sent none, and the same lines in plain text. A webhook receives JSON conforming to the [digest payload schema](webhook-digest-payload.schema.json); check `event_type` to tell it apart from an event delivery:

```json
{"schema_version":"1.1","delivery_id":"0c4d3d5e-2f55-4d2c-9a43-8c7f8a3b51a2","event_type":"weekly_digest","project":{"id":"35cad774-97bf-4dca-9e30-fcf44d407f06","name":"Example"},"period":{"start":"2026-11-09T09:00:00+00:00","end":"2026-11-16T09:00:00+00:00"},"top_groups":[{"group_id":"756bf342-124d-4bd2-af29-1ec986d49681","question":"How do I export my invoices?","occurrences":4,"last_seen_at":"2026-11-15T17:20:00+00:00","url":"https://kebivo.example.com/inbox/groups/756bf342-124d-4bd2-af29-1ec986d49681"}],"open_group_count":1,"resolved_count":2,"reopened_count":0,"no_reports_since":null,"test":false}
```

`url` is `null` without `PUBLIC_URL`. `no_reports_since` is the time of the project's last report when the digest has the "No real reports" line, and `null` otherwise. It was added in 1.1; a 1.0 digest doesn't have it, and the schema accepts both versions. A receiver that validates against a saved copy of the 1.0 schema rejects 1.1 digests: switch to this schema, or allow `"1.1"` and the optional `no_reports_since` in your copy. The [receiver example](../examples/webhook_receiver.py) checks event payloads by default; start it with `--schema docs/webhook-digest-payload.schema.json` for a digest endpoint.

## Webhook payload and verification

Webhook requests carry JSON conforming to [payload schema v1.1](webhook-payload.schema.json). A delivery contains the following fields; optional feedback values are JSON `null`:

```json
{"schema_version":"1.1","delivery_id":"8db7199a-8e08-4ac5-b67d-99a75ccfe3dd","event_id":"73082266-8ea0-4be6-9842-fca43c099730","group_id":"756bf342-124d-4bd2-af29-1ec986d49681","event_type":"knowledge_gap","project":{"id":"35cad774-97bf-4dca-9e30-fcf44d407f06","name":"Example"},"feedback":{"question":"How does this work?","correction":null,"context":null,"conversation_id":"conv_8f3a2c","source_event_id":null},"tags":["docs"],"occurrence_count":1,"reopened":false,"created_at":"2026-10-17T12:00:00+00:00","test":false}
```

`feedback.conversation_id` and `feedback.source_event_id` are the identifiers the report was sent with, unchanged, so a receiver can link back to the conversation in your own logs or tracing tool. They are sent unredacted to your receiver, so don't put emails or other personal identifiers in them. They were added in 1.1. The top-level `reopened` is `true` only for the report that reopened a resolved group; subsequent reports and test sends have `false`. A report from **Send test event** (tagged `kebivo-test`) has `test:true`, never reopens a resolved group, keeps its real IDs, and is delivered on every send, even in `new_groups_only` mode. A 1.0 payload has none of these fields, and the 1.1 schema accepts both versions. If your receiver validates against a saved copy of the 1.0 schema, which only allows `schema_version` `"1.0"`, it will reject 1.1 deliveries: switch to this schema, or add the two optional fields to `feedback`, add the optional top-level boolean `reopened`, and allow `"1.1"` in your copy. The payload excludes metadata, user references, token data and IP addresses. A destination **Test** send has `test:true` and synthetic IDs. The sender sets `Content-Type: application/json`, `X-Delivery-ID`, and `User-Agent: Kebivo-webhook/1`. Authentication can be absent, a bearer token in `Authorization`, or one configured static header. Up to ten other custom headers are supported.

When signing is enabled, `webhook-id` is the delivery ID and stays fixed across retries. `webhook-timestamp` is Unix seconds. `webhook-signature` is `v1,` followed by base64 of HMAC-SHA256 over `webhook-id + "." + webhook-timestamp + "." + raw_body`, using the base64-decoded part of the `whsec_` secret as key. Verify the raw request bytes before parsing JSON, compare signatures in constant time, and reject timestamps more than five minutes from your clock. Deduplicate accepted requests by `webhook-id` because retries can repeat a delivery.

Python reference:

```python
import base64, hashlib, hmac, time

def verify(headers, body, secret):
    stamp = headers["webhook-timestamp"]
    if abs(time.time() - int(stamp)) > 300:
        return False
    key = base64.b64decode(secret.removeprefix("whsec_"), validate=True)
    signed = f'{headers["webhook-id"]}.{stamp}.'.encode() + body
    expected = "v1," + base64.b64encode(hmac.new(key, signed, hashlib.sha256).digest()).decode()
    return hmac.compare_digest(expected, headers["webhook-signature"])
```

Node.js reference (raw request body as a `Buffer`):

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function verify(headers, body, secret) {
  const stamp = headers['webhook-timestamp'];
  if (Math.abs(Date.now() / 1000 - Number(stamp)) > 300) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const signed = Buffer.concat([Buffer.from(`${headers['webhook-id']}.${stamp}.`), body]);
  const expected = Buffer.from('v1,' + createHmac('sha256', key).update(signed).digest('base64'));
  const actual = Buffer.from(headers['webhook-signature'] || '');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
```

The sender resolves DNS again for every attempt, including test sends, and rejects the whole answer set if any address is blocked. It tries checked addresses in resolver order within the request timeout, pinning each connection while verifying HTTPS against the IDNA-encoded hostname. Unspecified, multicast, broadcast, reserved, link-local and metadata addresses are always blocked. Loopback, RFC 1918, shared carrier space, unique-local and site-local IPv6, and documentation and benchmark ranges require `allow_private_network=true`. The setting grants access to private services and should be used only for trusted endpoints. Redirects are never followed. DNS resolution and connection each have a five-second limit; total request timeout is the destination's `timeout_seconds` (1–30 seconds, default 10). Responses are read only up to 64 KiB and their bodies are discarded. Proxy environment variables are ignored.

## SMTP email

SMTP uses Python's standard library in a worker thread. Configure `host`, `port`, `tls_mode`, `from`, and `to` (an array of 1–20 email addresses). `timeout_seconds` covers connect and SMTP commands, accepts 1–30 seconds and defaults to 15. Add `username` and `password` together for a server that requires authentication; the password is encrypted at rest and never returned in an API response. The `from` and `to` fields accept plain email addresses, not display names.

| TLS mode | Typical port | Use |
| --- | --- | --- |
| `starttls` (default) | 587 | Submission server advertising STARTTLS. The adapter sends EHLO, requires STARTTLS, upgrades with certificate verification, sends EHLO again, then authenticates. It never falls back to plaintext. |
| `implicit_tls` | 465 | Submission server requiring TLS from connection start. The adapter verifies the server certificate. |
| `none` | Local relay port | Explicitly configured, unauthenticated plaintext relay. Both username and password are rejected, and the destination must have `allow_private_network: true`. Use only on a trusted local network. |

The container smoke test uses Mailpit with `tls_mode: "none"` on an isolated, internal Compose network. This is test-only configuration; production relays should use verified STARTTLS or implicit TLS where available.

For example, [Amazon SES supports STARTTLS on 587 and implicit TLS on 465](https://docs.aws.amazon.com/ses/latest/dg/smtp-connect.html): use your region's `email-smtp.<region>.amazonaws.com` host, SES SMTP credentials and a verified sender. [Google Workspace documents `smtp-relay.gmail.com` on 587 and 465](https://support.google.com/a/answer/176600); use the mode and authentication settings required by your Workspace relay policy. For an unauthenticated local relay, use its internal host, its configured port, `tls_mode: "none"`, `allow_private_network: true`, and omit both credentials.

SMTP follows the same outbound policy as webhooks:

- The host is resolved once per send. Every resolved address must pass the policy, and the connection goes to the checked address, so a DNS answer that changes after the check is never used. The configured host name is still used for EHLO and for TLS certificate verification.
- Metadata, link-local, multicast and unspecified addresses are always refused (`blocked_destination`).
- Loopback and private ranges (RFC 1918, CGNAT, unique-local IPv6, documentation ranges and IPv6 forms that embed them) are refused unless `allow_private_network` is true.
- Without `allow_private_network`, the port must be 25, 465, 587 or 2525, and `tls_mode: "none"` is rejected, so feedback text never crosses the internet in plaintext. Saving such a destination returns `422 validation_error` for `port` or `tls_mode`. Turning `allow_private_network` off is also rejected while the saved configuration still needs it.

Each mail has `From`, `To`, `Message-ID`, and `X-Feedback-Delivery-Id` headers. Its subject is `[Knowledge Gap]` or `[Knowledge Correction]`, followed by the project name, an em dash and at most 60 characters of the question. Control characters are removed from the subject. The plain-text body contains project, event type, question, correction when present, tags, UTC submission time and occurrence count (`1`). When `ALLOWED_ORIGINS` has an origin, it also links to the delivery dashboard. The HTML alternative escapes every user-supplied field. A **Test** send prefixes the subject with `[TEST]`, starts the body with “This is a test message”, and creates no feedback event.

Temporary connection failures, timeouts and 4xx SMTP replies are retried. 5xx and authentication failures are terminal, as are missing STARTTLS, certificate failures and invalid configuration. Delivery logs contain sanitized categories and a numeric SMTP reply code, never the reply text, recipient addresses or password.
