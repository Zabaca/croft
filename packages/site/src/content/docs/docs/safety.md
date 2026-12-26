---
title: "Safety: confirm, trash, restore"
description: Nothing implicit destroys ingested data. What needs a confirmation, what goes to the trash, and how to bring it back.
---

Ingested data may be impossible to fetch again: an API that keeps 90 days of history, a token that expired, an export that was deleted. So croft's rule is that nothing implicit destroys it.

## What croft never does on its own

- **Deleting an asset file** leaves its table in place, shown as "no asset file".
- **Renaming a file** outside croft is detected, and `croft rename <old> <new>` adopts the old table instead of refetching its history.
- **Columns** are never removed automatically, and **types** widen only when every stored value converts exactly.
- **Changing ingest code never refetches.** Changing an ingest's key, write mode or incremental field while it has data stops the run with `INGEST_CONFIG_CHANGED`, and asks how to go on.
- **A replace ingest that would lose more than half its rows** fails with `SHRINK_GUARD`. An expired token that returns `[]` must not wipe the table.
- **The scheduler runs only code a person has run.** An edited asset is held until it is run by hand once.

## What needs a confirmation

| Operation | Why |
|---|---|
| `croft run <ingest> --rebuild` | refetches; old history may be gone at the source |
| `croft run <transform> --rebuild` of an incremental TypeScript transform, or a large reprocessing | may spend money (one paid call per row) |
| `croft run <ingest> --allow-shrink` | removes most rows of an ingest |
| `croft delete <asset>`, `croft delete <asset> --where "…"` | removes a table or rows |
| `croft restore <asset>` | replaces the current table |
| a lossy type pin, or adding a key to an append ingest | rewrites stored values |

Each takes exact names only, with no globs. Each moves what it replaces or removes to the trash first.

These need no confirmation, because they can be recomputed or undone: a `--rebuild` of a SQL transform, `--from` backfills (an upsert), and `croft rename`.

## How a confirmation works

On a terminal, croft prints the impact and asks `Proceed? [y/N]`.

Off a terminal, which is how an agent runs it, the command stops with exit 5 and a confirmation in its JSON: a token, when it expires, the command, and the impact (the asset, the rows, where the trash copy goes, what downstream is affected). Then:

1. The agent shows the person the impact.
2. Only after the person says yes, it runs `croft confirm <token>`.
3. `croft confirm` counts the impact again, and refuses with `CONFIRMATION_STALE` if it changed in the meantime, for example because the scheduler added rows.

Tokens are single-use and expire after 15 minutes. No other command takes a token, and a destructive command never appears in any `next[]`. That is why one Claude Code rule, `"ask": ["Bash(croft confirm:*)"]`, gates every destructive step. See [Claude Code permissions](/docs/guides/claude-permissions/).

## The trash

A trashed version is a standalone DuckDB file in `.croft/trash/<asset>/`, holding the table (or the deleted rows) with its state, types preserved exactly.

```sh
croft restore                    # list the trash, newest first
croft restore orders             # bring back the newest version of orders
croft restore orders --at <time> # or another one
```

A restore puts the current table in the trash first, so a restore can itself be undone, and the transforms that read it rebuild. Versions are kept for 30 days, however few there are: the only copy of a table goes at 30 days too. What must be kept longer goes into a table of its own, or a [backup](#backups). croft 0.7.0 and older also kept each table's 5 newest versions, so the first time the 30 days would remove something, croft waits 7 days and says what goes, and from when, in `croft status`, `run`, `restore`, `maintain` and `doctor`. So on a new project too, the first clearing comes at about 37 days; after it each version goes at 30. croft says the same again when a lake takes in a machine's trash files, and, in a file warehouse, waits 7 days again when the clock is more than 30 days past where it last pruned; such a wait covers only what it said would go, so a warehouse used that seldom clears each version at the first use after its own wait. A lake restored from a backup into another folder waits 7 days again too.

A [lake](/docs/guides/lake/) keeps its trash in the lake itself, so what one machine deleted any machine restores. The destructive change writes the version in its own transaction: a table it throws away is set aside under another name, and rows it removes or rewrites are copied first. croft 0.7.0 and 0.6.0 go on using such a lake, but they neither list nor restore these versions, and their maintenance leaves them; upgrade every machine of a lake.

## Deleting is not erasing

`croft delete` keeps a copy for 30 days (with `--no-undo`, none), and croft has no command that erases data for good. 30 days is how long rows can be brought back, not when they are gone from the disk or the bucket. Say so before anyone deletes rows that must be gone, such as a person's data:

- The trash holds them for 30 days (up to 7 more the first time anything goes), as does every earlier copy of the table that a `--rebuild`, a shrink, a restore or a type or key change kept.
- In a lake they can be read from its history for at least 30 days. After that, rows removed by `delete --where` stay inside their file in the bucket while that file lives, which for a table that rarely changes is for good. The files of a whole table stay 30 days in the trash and then until the history lets them go: in the one case measured, a deleted table's file left the bucket between day 68 and 69. Later on a lake nobody writes.
- A lake's catalog keeps the smallest and largest value of each column, per file and per table. A table's can stay as long as the table does. A few rows written at once are kept inside the catalog until maintenance moves them into a file, and what Postgres keeps of a deleted row is Postgres's.
- In a file warehouse, DuckDB does not promise that a deleted row's bytes leave `warehouse.duckdb`.
- Backups made while the rows were there still have them (croft's, Postgres's own, a bucket's versioning), and so do tables built from them.

`.croft/` holds the trash and the backups croft makes before a DuckDB upgrade, so it is not a cache. Never delete it, and never run `git clean -X` in a croft project.

See [The trash](/docs/guides/trash/) for the details.

## Backups

The trash undoes a croft command; a backup survives losing the folder or the disk. `croft backup` copies the warehouse, the run history and the trash, as one consistent moment, to a new folder:

```sh
croft backup                     # a new folder in .croft/backups/
croft backup /Volumes/Backup     # or inside a folder on another disk
```

It takes the file the way a croft writer does, so it is safe while `croft serve` runs or a run is going: serve steps aside for the moment a checkpoint and a copy-on-write clone take. Never copy `warehouse.duckdb` by hand; a copy taken mid-write, or with commits still in its WAL, can miss rows. croft never overwrites or deletes a backup. Putting one back is a few manual steps, described in [Backups](/docs/guides/backup/).

A lake that has lost one of its files cannot be backed up whole. `croft backup --allow-missing`, asked for by hand, keeps a backup of everything else, marked incomplete in its folder's name and its record, and it is never counted as the project's newest backup. It does not bring the lost file back: a command that needs it fails (`LAKE_FILE_MISSING`), and a count of rows may still answer as if nothing were gone.

A project whose warehouse is a [lake](/docs/guides/lake/) is backed up the same way, as a dump of the catalog (with Postgres's `pg_dump`) and a mirror of the bucket folder (which hold the lake's trash), with the run history and this machine's trash files; writes wait only for the dump, and a later backup links the files an earlier one holds instead of copying them again. A lake also keeps itself short: `croft maintain` (which croft runs by itself once a day) expires the history older than 30 days, so everything inside it can still be read as it was.

A project that keeps a file moves into a lake with `croft move-to-lake`, which asks first (`croft confirm`), makes a backup first, copies the tables and croft's records of them in one step, proves the lake equal to the file from the read-only login, and only then switches `"lake.enabled"` on. The file is never touched and is the way back: `"lake.enabled": false` puts the project on it again, though what was written in the lake since is not carried back. See the [lake guide](/docs/guides/lake/).
