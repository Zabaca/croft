# Machines take turns writing a lake, by a lease its commits check

Status: accepted. Decided 2026-12-23 (D215). Replaces the one-machine part of [0009](0009-a-lake-is-a-warehouse-with-one-writing-machine.md): a lake with a Postgres catalog may be written by any machine that has the writer's login and key, one at a time.

One project's pipeline is run by hand on a laptop and on a schedule on a server. Two runs at once would ask a paid API for the same pages twice and write over each other's run state. So a command that writes a Postgres lake holds a lease, a row of a table croft keeps beside the catalog (`public.croft_lease`), renewed while it runs and timed by the database's clock, and it takes it before it reads what is built.

A lease alone does not stop a holder that was away past its time (a laptop's lid) from committing. So each holder has a higher number than the last, and every commit reads and rewrites it in the lake (`_croft.meta`); a holder that follows one which did not give the lease up cleanly writes it there before it reads anything: an older holder sees a higher number, or DuckLake refuses its commit as a conflict.

Considered: a session-level advisory lock (a transaction pooler gives each statement another session, so it holds nothing there; and a dead holder's session can linger); a lease row with no number in the lake (a woken holder commits); refusing a second machine outright (the case is wanted); leases per asset in the catalog (two runs would still share run history and cursors read at their start).

## Consequences

- The reader's login gets SELECT on the lease table, so `pg_dump` with it keeps working.
- The lease is held by a small process of its own: croft's main thread blocks in DuckDB for long stretches, and a connection that is never made keeps Bun alive.
- A command that lost the lease does not take it again: a fresh number would pass the check at the commit, while what it read and what a person agreed to are from before another machine wrote. A command that cannot end after that (a database step that never returns) is ended by croft.
- A request a lost holder had in flight is paid twice. Nothing can take it back.
- A croft older than this takes no lease. `croft doctor` names a machine that wrote without one.
- A lake with a SQLite catalog has no lease and keeps one writing machine.
