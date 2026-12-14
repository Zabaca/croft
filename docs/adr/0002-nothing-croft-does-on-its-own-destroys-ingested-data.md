# Nothing croft does on its own destroys ingested data

Status: accepted. Decided 2026-09-22 (D10, D11, D22, D31 in `c9a51cc`); revised 2026-09-23 (D56, `292ad52`) and 2026-09-24 (D86 to D89, D95, `0ab6116`). Recorded after the fact, 2026-12-13.

An ingest's rows may be impossible to fetch again, or cost money to fetch, so croft never refetches or deletes them unprompted. A code change rebuilds a SQL transform because that is free and deterministic, but only forward-processes an incremental TypeScript transform and never refetches an ingest. Anything croft replaces or deletes (a rebuild, `delete`, a restore, a lossy pin change, a shrink past 50%) is copied first into a standalone DuckDB file in the trash, kept 30 days and each asset's 5 newest. A destructive step then needs a confirmation: off a terminal the command exits 5 with its impact and a one-use token, and only `croft confirm <token>` acts, after recounting the impact.

Considered: a trailing `--yes` (cannot be targeted by one permission rule, and is not tied to the impact that was shown), a human-only `approve` command, Parquet or `ALTER ... SET SCHEMA` for the trash (the DuckDB file is lossless for every type and restores in one transaction; the `ALTER` was not implemented).

## Consequences

- One Claude Code rule, `ask: Bash(croft confirm:*)`, gates every destructive path, and a destructive command never appears in `next[]`.
- Every write is paid for twice: the trash commit and then the change, two commits because one transaction cannot write two database files.
- A transform rebuilt in full keeps `_loaded_at` for unchanged rows, so rebuilding does not make downstream incremental transforms reprocess (and bill for) everything.
