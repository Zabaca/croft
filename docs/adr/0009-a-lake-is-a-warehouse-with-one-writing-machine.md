# A lake is a warehouse with one writing machine

Status: accepted. Decided 2026-11-02 (D138, D141, D143, D144; `21bf35b`, with review fixes in `c08b6b3` and `5dc0530`). Recorded after the fact, 2026-12-13. From 0.7.0 several machines may write a Postgres lake, taking turns by a lease (0011).

A `lake` block in `croft.json` makes the warehouse a DuckLake (a Postgres catalog and a bucket folder) instead of the file, and every command behaves the same on either: `main`, `_croft` and each asset's table resolve in it. A command opens one in-memory DuckDB instance, attaches the lake before the configuration lock (DuckDB cannot attach after it), and never re-attaches. Credentials are named secrets created before the lock, never in an `ATTACH` text, a log, `--json` or an error, with a separate read-only login and key for readers (D141). `croft serve` reads a lake with its own engine on the last committed snapshot: no lock, no stepping aside, never delayed by a run (D143).

A lake has one writing machine (D144). croft's own lock folder orders writers on this machine, and every write records which machine wrote inside its transaction, so a second machine writing is made visible. Considered: relying on the lake's commit conflicts alone, a lock row in the catalog (it would need the writer's login for a lock this machine's writers never contest), and recording only the last writer. Commit conflicts keep two machines from corrupting a lake, but not from running the same schedule twice and billing the same API twice.

## Consequences

- A project that names no lake is the file it was; none of this loads.
- A lake cannot store an ENUM, a UNION or a VARINT, and keeps some types inexactly, so croft refuses those columns by type before writing (D142, D174), and only widening type changes are `ALTER`s.
- A lake never forgets by itself: croft runs a named-step maintenance pass daily that keeps exactly what the trash promises (ADR 0002), and the lake's folder must hold nothing but this lake.
- Moving a file project into a lake is one confirmation and never writes the file, so `enabled: false` is the way back.
