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
croft delete --where removed. Versions are kept 30 days, however few there are: the only copy of a table goes at 30
days too. Each new version clears what is older for its table, and croft run and croft doctor for every table. What
must be kept longer goes into a table of its own, or into a croft backup.

croft 0.7.0 and older also kept each table's 5 newest versions whatever their age. So that nothing goes unsaid, the
first time the 30 days would remove something, on a machine or in a lake, it is removed 7 days later instead, and
croft status, run, restore, maintain and doctor say until then what goes and from when (TRASH_RETENTION_CHANGE). That
holds for a new project too: its first clearing comes at about 37 days, and after it each version goes at 30.

In a file warehouse, a clock more than 30 days past where croft last pruned (or one put back after that) would make
everything look old at once, so croft waits 7 days again and says so. A machine left unused that long waits the same,
once: a warehouse used less often than every 30 days is told, and at its next use after those days they go.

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

croft delete keeps a copy for 30 days (with --no-undo it keeps none), and croft has no command that erases data for
good. Say so before anyone deletes rows that must be gone, such as a person's data. 30 days is how long croft lets
rows be brought back; it is not when they are gone from the disk or the bucket. Where they still are:

- In the trash, for 30 days (up to 7 more the first time anything goes), and in every earlier copy of the
  table there: --rebuild, --allow-shrink, restore and a confirmed type or key change each keep one, for 30 days.
- In a file warehouse, possibly in warehouse.duckdb itself: DuckDB does not promise that a deleted row's bytes leave
  the file.
- In a lake, readable in its history for at least 30 days. After that they can stay, unread by croft:
  - rows a delete --where removed, or a shrink replaced, stay inside their file in the bucket while that file lives,
    since a pass rewrites a file only when nearly all of its rows are deleted. For a table that rarely changes that
    is for good.
  - the files of a whole table stay 30 days in the trash and then until the history lets them go: in the one case
    measured, a deleted table's file left the bucket between day 68 and 69. Later on a lake nobody writes.
  - the catalog keeps each file's smallest and largest value of each column, and each table's: a table's can stay as
    long as the table does, after the row and its file are gone. A few rows written at once are kept inside the
    catalog until a pass moves them into a file, and what Postgres keeps of a row it deleted is Postgres's.
- In backups made while they were there (croft's, Postgres's own, a bucket's versioning), and in tables built from
  them.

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
same versions everywhere. A version is made by the destructive change's own transaction, so there is no undo without
its change and no change without its undo. A change that throws a whole table away (delete, --rebuild, the table a
restore replaces) renames it _croft_trash__<table>__<n>, and nothing is copied. A change that removes or rewrites rows
(delete --where, a shrink, a type or key change) copies them into the schema _croft_trash first. croft serve refuses
these tables and croft query leaves them out of its listings. croft maintain says how much they hold.

- The same retention: 30 days, over all machines. A renamed table's versions go by its new name.
- Trash files a machine still has from before (a file warehouse moved into a lake, or an earlier croft) are moved into
  the lake by that machine's next maintenance pass: each is read back from the lake before its file is removed, and it
  is kept at least 30 days from then; croft says so, on every machine, while the lake holds them
  (TRASH_RETENTION_CHANGE). A file the lake cannot take stays where it is, by the file rule above: a column it cannot
  store (ENUM, UNION, VARINT, BIT or a fixed-size ARRAY) or would not keep exactly (HUGEINT, UHUGEINT, INTERVAL or
  TIME WITH TIME ZONE). croft move-to-lake names those in its question: restore such a version on the file before the
  move, or it will not restore into the lake as it is.
- croft delete --no-undo removes the lake's versions of the table and this machine's trash files. It does not reach a
  trash file another machine still keeps, which can bring rows back.
- A machine on croft 0.7.0 or 0.6.0 beside this one keeps using the lake. Its maintenance removes none of these
  versions, so they stay past 30 days until a pass of this croft; it neither lists nor restores them, and a rename it
  runs leaves them under the old name. Its own trash files follow its old rule (30 days, and 5 per table) until the
  machine is upgraded. A pass of this croft removes the history older than 30 days, what the older croft would have
  kept there too. Upgrade every machine of a lake.

The lake's history is a second way back: every snapshot of the last 30 days, and the state at their start, can be read
as it was (`SELECT ... FROM t AT (VERSION => <n>)` in DuckDB; croft docs lake).
