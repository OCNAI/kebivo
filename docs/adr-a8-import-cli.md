# A8: Import historical reports through the CLI

Status: accepted for 0.7.0 (2026-12-21).

Existing chatbot logs need historical timestamps, but REST and MCP intake represent reports arriving now and can route them to destinations. Adding a client-supplied time to those endpoints would change their trust and delivery contract.

The import therefore runs only through `python -m kebivo.cli import`. It accepts a JSON Lines file, validates each line, and writes the valid reports in one transaction. Each report's `occurred_at` becomes `feedback_events.created_at` and its group membership's `added_at`; no `occurred_at` column is added. `submitted_via='import'` distinguishes these rows. The command uses exact question grouping and creates no processing job, routing match, or delivery. Historical repeats cannot reopen a group resolved after they occurred. Imports older than the retention cutoff are skipped.

This keeps the REST and MCP intake contract intact. The cost is that importing requires access to the application container or source installation and cannot be undone as a unit after commit. Back up before importing; use `--dry-run` to inspect counts and repeated questions first.
