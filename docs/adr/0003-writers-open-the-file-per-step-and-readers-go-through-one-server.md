# Writers open the file per step, and readers go through one server

Status: accepted. Decided 2026-09-22 (D1, `c9a51cc`; D53, `90347ef`); amended 2026-11-01 (D119, `b230682` and `962c0b1`). Recorded after the fact, 2026-12-13.

There is no write daemon. Every write is a short-lived process that opens `warehouse.duckdb` only while DuckDB itself is working, never while user code or the network runs: opening costs 3 to 6 ms, and a daemon would run stale asset code, add an IPC path to debug and keep the file locked away from the person's own tools. Apps and GUIs that read are served by one cooperative reader, `croft serve`, which runs no user code and closes the file for every write; each writer announces itself with its own intent file so the server can step aside. Many independent readers on the live file delayed writers by seconds.

Amendment (D119): with `serverMode.enabled`, `croft serve` never opens the live file at all. It holds a read copy in a separate readers' process, so nothing remote can reach a database that writes and a runaway query is killed without touching a write. The cost is freshness: an answer is as of the end of the last run that changed data, and says so. Considered and rejected there: one long-running process that owns the file and takes every read and write, which needed a writer password any local program could read.

## Consequences

- The warehouse file must never be touched another way inside a writing process: DuckDB's lock is a POSIX lock per process, and closing any descriptor on the file (a hash, a `realpath` on macOS) releases it. croft resolves paths with `lstat` and `readlink` for this reason.
- A lake has no file to own and no read copy (ADR 0009), so `croft serve` reads it with its own engine.
- "Server mode" names only the `serverMode` setting; reading through `croft serve` without it is a different thing (CONTEXT.md).
