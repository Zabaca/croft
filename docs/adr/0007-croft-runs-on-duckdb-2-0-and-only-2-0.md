# croft runs on DuckDB 2.0 and only 2.0

Status: accepted. Decided 2026-10-28 (D111, `c95a88f` and `d1e3436`, croft 0.4.0). Recorded after the fact, 2026-12-13.

croft pins `@duckdb/node-api` 2.0.0-r.1 exactly and supports nothing for 1.5.5. The AST croft walks for its gate, dependencies and code hashes changed shape in 2.0 (function arguments, literals, casts, `SHOW`, byte positions), and two walkers would double the surface the gate's safety rests on. New files use DuckDB 2.0's own storage format; a file made by 1.5.5 stays in its format and still opens there. Going back to croft 0.3 is through the pre-upgrade backup croft makes before the first 2.0 write, which `doctor` names. A file a newer DuckDB made is refused as `DB_NEWER_FORMAT`.

Considered: supporting 1.5.5 and 2.0 side by side, writing new files with a 1.5 compatibility storage version (it would keep 2.0's newer encodings off every file for an older croft that cannot open the project anyway, because `runs.sqlite` goes to schema 4), and exporting for croft 0.3 to read.

## Consequences

- The first run after an engine upgrade rebuilds SQL assets once; that rebuild is not an edit and does not hold the scheduler (D114).
- The pinned extension checksums (ADR 0008) are per DuckDB version, so a new DuckDB means new pins and a new walk of the gate's AST.
- A project cannot stay on croft 0.3 once 0.4 has written it, except through the backup.
