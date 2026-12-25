# The trash: what croft keeps before anything destructive, and how to delete or restore

Nothing destructive happens without a copy first. Before croft replaces or removes ingested rows, it moves them
to the trash, .croft/trash/<table>/<time>.duckdb, and only then makes the change. That covers run --allow-shrink,
run --rebuild, croft delete, croft restore (the table it replaces), lossy pin changes and key conversions. A
crash between the two steps leaves an extra copy in the trash, never a loss. A lake's trash is in the lake instead, and
is written in one step with the change (see "In a lake" below).

.croft/ holds the trash and the backups: never delete it, and never run git clean -X in the project.

## What the trash holds

  croft restore                      lists it, newest first: table, when, rows, size and why
  croft restore --json               the same as data.versions[] (times carry the project offset)

A version is either a whole table (with croft's state for it: its cursor, columns and history) or the rows a
croft delete --where removed. Versions are kept 30 days, and the 5 newest of each table are kept however old;
so a version goes only when it is older than 30 days and its table has 5 newer ones. Each new version clears
what is past that for its table, and croft doctor for every table.

## Deleting

  croft delete <table>                         the whole table and croft's state for it
  croft delete <table> --where "<condition>"   only the rows the condition matches

- Exact names only: no patterns, one table per command.
- --where is one SQL condition over the table's columns, as in a WHERE clause: --where "created_at < '2024-01-01'".
  It may read other tables of the project in a subquery; it may not call random(), sample rows (USING SAMPLE,
  TABLESAMPLE), read files or run a second statement. A condition that matches no rows deletes nothing and asks
  nothing. The rows deleted are exactly the rows that went to the trash, even if the condition would pick others
  by then.
- The asset file stays. After deleting a whole table, croft status shows it as deleted (croft restore <table>
  brings it back), and the scheduler leaves it alone: only croft run <table>, run by hand, builds it from scratch
  (an ingest fetches everything again, which may cost money: ask the user first). Assets that read it have no input
  until then.
- After deleting rows, what reads the table goes stale and rebuilds on the next croft run. An incremental TS
  transform keeps what it made from the deleted rows until croft run <transform> --rebuild (it asks first).

## Deleting is not erasing

croft delete always keeps a copy, and it has no command that erases data for good. Say so before anyone deletes rows
that must be gone, such as a person's data. Where they still are:

- In the trash of the machine that deleted, for at least 30 days, and for good while the copy is among its table's 5
  newest.
- In earlier copies of the whole table, on whichever machine ran `--rebuild`, `--allow-shrink`, `restore` or a
  confirmed type or key change on it.
- In a lake, deleted rows stay readable in its history for at least 30 days, and for good while any table's 5 newest
  versions, or any trash copy on a machine that runs maintenance, date from before the delete. After that they can
  still be in the bucket's files. croft has no command that erases them, and cannot tell you when they are gone.
- In backups made while they were there, and in tables built from them.

## Restoring

  croft restore <table>                   brings back its newest version
  croft restore <table> --at "<time>"     another one: the time as croft restore lists it, in the project zone

--at takes the list's minute ("2026-09-22 11:40"), a second or millisecond when two versions share a minute
("2026-09-22 11:40:05"), a full time with an offset, or the version's file name (20260922T184000.123Z).

- A whole-table version replaces the table, with its cursor and state: the table is as it was then. The table
  it replaces goes to the trash first, so a restore can be undone the same way.
- A version holding the rows of a delete --where puts those rows back into the table as it is now. With a key,
  rows whose key is in the table again (fetched since) are left out and counted.
- A delete --where that stopped halfway (a crash, or the table changed under it) leaves a copy of rows that were
  never deleted: croft restore lists it as "not applied: the delete did not finish", croft restore <table> skips
  it, and naming it with --at is refused while the table still has those rows.
- What reads the table goes stale: SQL transforms rebuild on the next croft run. An incremental TS transform
  processes new rows only, so rows it built before the restore keep their values; croft run <transform> --rebuild
  redoes them (it asks first).

## Asking first

croft delete and croft restore change nothing until a person agrees. On a terminal they print what would happen
and ask Proceed? [y/N]. Anywhere else (an agent's shell, --json) they exit 5 with the impact (rows, the trash
path, the assets that read the table) and a token:

  needs confirmation: delete orders, the whole table: 1,130 rows
    first: the 1,130 rows go to the trash (croft restore orders brings them back)
    then:  daily_orders read it: they keep their tables, and croft run skips them until orders is built again
           the scheduler leaves orders alone from now on: only croft run orders, by hand, builds it again, fetching its whole history from the source
    ask the user; if they agree: croft confirm c_7f3a9e    (valid 15 min)

Show the user the impact and run croft confirm <token> only after their explicit yes in this conversation. confirm
counts the impact again first: when it changed meanwhile (the scheduler added rows, say) it stops with
CONFIRMATION_STALE and changes nothing; run the command again for a new token. A token works once, for 15 minutes,
and consent is for one action: once one token carries a command out, every other token for the same command is
spent too, and a token minted before the table was written, rebuilt or restored is stale.

## Backups before an engine upgrade

When a croft upgrade brings a newer DuckDB, croft copies warehouse.duckdb (and warehouse.duckdb.wal, when there is
one) whole to .croft/backups/ before the newer engine opens it for the first time. A backup is a plain DuckDB file
of the warehouse as it was; ask the user before deleting one.

The trash and these backups live in .croft/, next to the warehouse. A copy of the whole project's data, on another
disk if you like, is croft backup (croft docs backup).

## In a lake

A lake keeps its own trash, so what one machine deleted any machine restores: croft restore lists and brings back the
same versions everywhere. A version is not a copy. It is written by the destructive change's own transaction, as a note
of the lake's snapshot just before it, and the lake's maintenance keeps every snapshot a version names. So there is no
undo without its change and no change without its undo, and nothing is uploaded or copied to make one.

- The same retention: 30 days, and the 5 newest of each table however old, counted over all machines. A renamed table's
  versions go by its new name.
- A change is refused (LAKE_EXPIRY_OPTION) while another tool's age-based expiry is set on the lake: a CHECKPOINT by
  anyone would take what the undo is made from.
- The first such version marks the lake, and a croft older than 0.7.0 then refuses to open it (DB_NEWER_FORMAT): it
  would expire what the trash keeps. That includes apps that read the lake with @zabaca/croft/read. Upgrade every
  machine and every reader before the first delete, rebuild or shrink on a shared lake.
- Trash files a machine still has from before (a file warehouse moved into a lake, or an earlier croft) are moved into
  the lake by that machine's next maintenance pass: each is read back from the lake before its file is removed, and it
  is kept at least 30 days from then. A file the lake cannot take (a column it cannot store, ENUM, UNION, VARINT, BIT
  or a fixed-size ARRAY) stays where it is, and croft move-to-lake names those in its question: restore such a version
  on the file before the move, or it will not restore into the lake as it is.
- Going back to an older croft: it cannot open a marked lake at all. To return, restore the lake's catalog from a backup
  made before the upgrade (croft docs backup); the versions made since are lost with everything else written since.

A lake's snapshots are also a second way back: every snapshot of the last 30 days and each table's 5 newest versions can
be read as they were (`SELECT ... FROM t AT (VERSION => <n>)` in DuckDB; croft docs lake).
