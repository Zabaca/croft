# croft

croft is a TypeScript and Bun command-line tool that ingests data from APIs and files, transforms it, keeps it fresh on a schedule and serves it, with everything in one DuckDB warehouse that a person and a coding agent can both operate. This is the language of the CLI (`packages/croft`), its agent texts and the website that documents them (`packages/site`). [DESIGN.md](DESIGN.md) is the design and its decision log; [docs/adr/](docs/adr/README.md) records the few decisions that are hard to reverse.

## Language

### Project and assets

**Project**:
A folder holding `croft.json`, `assets/` and the tool-owned **State folder**. One project has one **Warehouse**.
_Avoid_: Repo, workspace, pipeline

**Asset**:
One file in `assets/` that makes one table with that file's name. It is an **Ingest** or a **Transform**.
_Avoid_: Model, source, job, DAG node

**Ingest**:
An asset that brings data in from an API or from files. Its data may be impossible to fetch again, so croft never refetches or deletes it on its own ([ADR 0002](docs/adr/0002-nothing-croft-does-on-its-own-destroys-ingested-data.md)).
_Avoid_: Source, extract job, loader

**Transform**:
An asset that computes a table from other assets, as one SELECT in a `.sql` file or as `transform()` in TypeScript. It can always be recomputed, so croft rebuilds it whenever its code or inputs change ([ADR 0005](docs/adr/0005-sql-transforms-are-rebuilt-in-full.md)).
_Avoid_: Model, view, materialization

**Table**:
What an asset makes: named for its file, flat in `main`, with no schema per folder. A table with no asset file is an **Orphan table**.

**Orphan table**:
A table whose asset file is gone. croft leaves it in place and reports it; deleting it is a destructive step.

**Warehouse**:
The one DuckDB file that holds every table and croft's own records, or a **Lake** when the project says so. Reads and writes go through croft; the file is never held open while user code or the network runs ([ADR 0003](docs/adr/0003-writers-open-the-file-per-step-and-readers-go-through-one-server.md)).
_Avoid_: Database (alone), data lake (for the warehouse file)

**State folder**:
The `.croft/` folder croft owns: run history, trash, staging, previews, leases and generated types. Never edited by hand.

**Overlay**:
`croft.server.json`, laid over `croft.json` when `CROFT_ENV=server` (another value names another file): only what differs on that machine, with `null` removing a key. Never the time zone, and another warehouse only with a **State folder** of its own. A command's settings are the two merged.
_Avoid_: Profile, environment (for the file), config override

**Bookkeeping**:
croft's own records of each asset, column, input position, file and write, kept in the warehouse's `_croft` schema so they commit atomically with the data they describe. A copy of part of it lives in **Run history**; in a **Lake** project that copy is filled from the lake before it is read, so every machine knows what any of them built, and a **Run** that cannot fill it does nothing.

**Run history**:
The local `runs.sqlite` in the **State folder**: runs, steps, leases, schedule state and settings. In a file project it stays on its machine. In a **Lake** project the runs, their steps, pending confirmations, **Request budget** counts and the maintenance clock are also in the **Lake history**.

**Lake history**:
The records of a **Lake** project's runs in the lake itself, one per run, written as the run ends, so that any machine can list a run, read its error and the last lines of its log, confirm what another asked and count the requests another made. The rest of a log and schedules stay on their machine, and so does a confirmation whose command holds a secret: the lake is sent none. A run whose end the lake was not told (its **After command** had not ended, or its machine stopped holding the lake first) is listed as that, never as good.
_Avoid_: Shared history, remote logs

**Overdue**:
A **Job** that is allowed only so long without a good run (`overdueAfterHours`) and has had none for longer. Said by the next run and by `status`; croft sends no message by itself.
_Avoid_: Stale (that is a table's), late

**Loaded-at**:
The `_loaded_at` column croft adds to every table, recording when each row last changed. Unchanged rows keep theirs, so replacing a table does not wake what reads it.

### Rows and loading

**Key**:
The column or columns that identify a row in a table. With a key, a row that arrives again replaces its old version. Not the **Access key** of **Server mode**.
_Avoid_: Primary key, id

**Write mode**:
How a run changes a table: replace, append or merge. It is inferred from whether the asset has a **Key** and is **Incremental**, and stated in plain words by `describe`.
_Avoid_: Write disposition, materialization

**Incremental**:
Handling only what is new. An API **Ingest** receives `since`, a file ingest loads new or changed files, a TypeScript transform reads `newRows()`. A SQL transform is never incremental.

**Cursor**:
The saved value of an incremental ingest's field (such as `updated_at`) that the next run receives as `since`. It never moves backwards.
_Avoid_: Watermark, bookmark

**Backfill**:
A run with `--from <when>`: fetch from an earlier point and upsert, leaving the **Cursor** where it was. Defined per asset type, and refused where it would duplicate rows.

**Check**:
A rule every row or the whole table must pass before a write commits. A failing check writes nothing and the table keeps its old data. A **Warning** check reports and does not block.
_Avoid_: Test, audit, assertion

**Pin**:
A column's type fixed by the asset (`columns:`) in place of croft's inference. A pin that rewrites stored values is a lossy pin change and goes through the **Trash** and a **Confirmation**.

**Cost guard**:
The stop (`LARGE_REPROCESS`) on an incremental TypeScript transform that makes requests and would process more than `confirmAbove` input rows in one run, because it may spend money.

**Shrink guard**:
The stop (`SHRINK_GUARD`) on an ingest whose new load would remove most of the table's rows.

**Allowed failure**:
The source's failure on an ingest with `allowFailure: true` whose table is its last good load: readers use that data, the run goes on, and the failure is the warning `SOURCE_FAILED`. A failed check or a mistake in the project is never one.
_Avoid_: Soft failure, optional source

**Last good load**:
The latest load of an ingest that ran to its end, since its table was last removed, rebuilt or restored. Its age is how old the data is that readers use while the source is down. A table with anything written after it (a later load saved only in part) is not its last good load, and its readers wait for one that finishes.

### Running and safety

**Run**:
`croft run`: updates the named assets, then everything that reads them, in dependency order. Off a terminal it runs detached so a shell timeout cannot kill it.

**Step**:
One asset's part of a run, recorded with its status, checks and timing.

**Lease**:
The record that one run is touching one asset, so a second run waits or fails with `ASSET_BUSY`. A **Write intent** is the separate, per-writer file that tells `croft serve` to step aside.

**Stale**:
An asset whose code or an input has changed since it was last built, so a run has work to do.

**Rebuild**:
`run --rebuild`: build an asset again from scratch. Free for a transform; for an ingest or an incremental transform it refetches or reprocesses, so it trashes first and asks.

**Preview**:
`croft preview`: run the code against snapshots of the live inputs in `.croft/preview.duckdb` and diff the result against the live table, changing nothing real. A successful preview counts as a human run.

**Test build**:
`build()` of `@zabaca/croft/test`: named assets built from made-up rows the test gives, in a warehouse of their own that is deleted afterwards, touching nothing of the project's.
_Avoid_: Fixture run, dry run (`run --dry-run` is a plan)

**Open table**:
What `croft validate` knows of an ingest or transform never built from its `columns` alone, and of SQL that passes those on with a star or an unnest: the built table may have more columns, so a column missing from it is no error.

**Trash**:
What keeps anything croft replaces or deletes undoable (but for a `delete --no-undo`, agreed to as such), a **Version** kept 30 days and each asset's 5 newest. In a file warehouse it is a standalone DuckDB file written first; in a **Lake** it is kept in the lake itself, by the change that replaces or deletes: a table it throws away is set aside under another name, and what it rewrites is copied first. `croft restore` brings one back ([ADR 0002](docs/adr/0002-nothing-croft-does-on-its-own-destroys-ingested-data.md)).
_Avoid_: Recycle bin, archive, snapshot

**Version** (of a table in the trash):
What one destructive change can be undone from: a whole table or the rows a `delete --where` removed.

**Confirmation**:
The one-use token a destructive command prints, with the impact it counted, when no person is at a terminal. Only `croft confirm <token>` carries it out, after recounting the impact; a changed impact is `CONFIRMATION_STALE`.
_Avoid_: Approval, `--yes`

**Gate**:
The check that user SQL, and every query a reader sends, is one SELECT over allowed tables, made on the parsed statement, with a **Lockdown** under it.

**Lockdown**:
A DuckDB instance's configuration locked after its **Mode** has loaded and attached what it needs, so SQL can reach nothing else.

**Out-of-band change**:
A write to the warehouse that croft did not make, found by comparing what it recorded with what is there.

### Scheduling

**Schedule**:
A plain-words phrase on an ingest (`"every hour"`, `"daily at 06:00"`) or a cron expression. Transforms have none: they follow their inputs.

**Scheduler job**:
The one per-user OS job (a LaunchAgent or a crontab line) that runs `croft tick` every minute for every registered project with scheduling on.

**Tick**:
One scheduler pass in a project: read the schedules, find what is **Due**, skip what is held, and spawn `croft run --due`. A tick with nothing due imports no asset code.

**Due**:
An ingest whose schedule has fired since it last ran, or any stale transform.

**Fire**:
One instant a schedule names. Fires are instants, so a daylight-saving change cannot drop or double one.

**Approved code**:
The code hash of an asset the last time a person (or their agent) ran or previewed it successfully. The scheduler runs only approved code ([ADR 0004](docs/adr/0004-the-scheduler-runs-only-code-a-person-has-run.md)).

**Source hash**:
The hash of the files a TypeScript asset's **code hash** was made from and of what each of their imports loaded. It does not depend on the Bun, so a code hash that differs only because Bun does is recognised and the stored one kept.
_Avoid_: File hash (that is the scheduler's cache key)

**Hold**:
A reason the tick skips an asset and keeps it due: paused, `SCHEDULE_HELD` (code not yet run by a person), `LARGE_REPROCESS`, leased, or backoff. `SCHEDULE_HELD` is a warning, never a failure.
_Avoid_: Block, lock

**Unattended run**:
A **Run** started by something else and watched by nobody (`croft run --unattended`, for cron and containers). It asks nothing, approves no code, and tells its end through an **Alert**, a **Ping** and the **After command**. It is not a scheduled run: no **Tick** is involved.

**Alert**:
The one post to the webhook that says an **Unattended run** was not good, including one that never got as far as a run id. A good one that went on with older data posts a notice instead, which is not an alert: it says which source or held transform is old and since when.
_Avoid_: Notification (that is the desktop's, for a scheduled run)

**Ping**:
The empty request after each good **Unattended run**, to a service that alerts when none arrives.

**After command**:
The one command of croft.json that runs after a good **Unattended run**, with no lock held. One that fails makes the run not good; the data stays.
_Avoid_: Hook, post-run step

**Job**:
A named entry of croft.json's `jobs`, picked with `--job`: which **After command** an **Unattended run** has, and what its **Alert** calls it.
_Avoid_: Scheduler job (the machine-wide entry `croft schedule` installs)

### Serving

**croft serve**:
The optional long-running process that answers read queries over HTTP and runs the scheduler loop. It runs no user code and never writes.

**Read copy**:
A clone of the warehouse file, refreshed after a run that changed data, for readers that must not hold the live file: GUIs, and **Server mode**.

**Server mode**:
The `serverMode` setting: `croft serve` holds only the **Read copy**, in a **Readers' process** that never opens the live file ([ADR 0003](docs/adr/0003-writers-open-the-file-per-step-and-readers-go-through-one-server.md)). Not the same as reading through `croft serve` without it.

**Readers' process**:
The child process of `croft serve` that holds the read copy attached read-only, under a **Lockdown**, and answers every reader.

**Access key**:
A key given to one person for **Server mode**, limiting which tables they may read. Works only in server mode.
_Avoid_: Key (alone; it means the row **Key**), token, password

**Quack**:
The DuckDB extension through which a person connects their own DuckDB to a server-mode warehouse.

### Modes, extensions and lakes

**Mode**:
A way a DuckDB instance is opened beyond the plain file, each with its own extensions, attachments and **Lockdown**: `readers`, `lake`, `lake-readers` and `lake-local`.

**Pinned extension**:
A DuckDB extension file whose size and sha256 croft knows. croft fetches it from DuckDB's own servers on first need, checks it, and loads it by absolute path; it never runs `INSTALL` ([ADR 0008](docs/adr/0008-duckdb-extensions-are-pinned-checked-and-loaded-by-path.md)).

**Lake**:
A warehouse kept in a DuckLake instead of a file: a Postgres **Catalog** and a bucket folder, named by a `lake` block in `croft.json`. A lake has one **Writing machine** at a time ([ADR 0009](docs/adr/0009-a-lake-is-a-warehouse-with-one-writing-machine.md), [ADR 0011](docs/adr/0011-machines-take-turns-writing-a-lake-by-a-lease-its-commits-check.md)).
_Avoid_: Data lake, cloud warehouse

**Catalog**:
The Postgres database that holds a **Lake**'s table definitions, snapshots and (as logs) croft's **Bookkeeping**.

**Writing machine**:
The machine that is writing a **Lake** now: the holder of its **Lake lease**, or, for a lake with a SQLite catalog, the one machine that ever writes it. croft's own lock orders writers on that machine.

**Lake lease**:
One machine's claim to write a Postgres **Lake**, a row beside the **Catalog** that its holder renews and that runs out when it stops. Its number goes up with every holder, the lake carries the newest (the **Fence**), and a commit of an older holder is refused. A command that lost it does not take it again. Not the **Lease** of an asset.
_Avoid_: Lock, leader

**Fence**:
The **Lake lease**'s number as the **Lake** records it. Every commit reads and rewrites it.

**Maintenance pass**:
The once-a-day, named-step cleanup of a lake (`croft maintain`): expire old snapshots outside the **Trash**'s promise, flush small inserts into files, prune the bookkeeping log. It never calls `CHECKPOINT`.

**Move**:
`croft move-to-lake`: copy a file warehouse into a lake from a backup, prove the copy equal as a reader sees it, then set `enabled` to true. The file is never written, and setting `enabled` back to false is the way back.

### Agents

**Envelope**:
The one JSON object every command prints with `--json` (and `croft serve` answers with): `ok`, `data`, `problems[]`, `next[]` and, for a destructive step, a **Confirmation**.

**Problem**:
A finding with a stable `code`, a message, a hint and a docs page, and often a **Fix** an agent can apply as is.
_Avoid_: Error (a problem can be a warning or info)

**Fix**:
What to do about a **Problem**: an `edit` to a file, a `command`, or a `manual` step, with `requiresHuman` where only a person may do it.

**Skill** and **Agent** (croft's own):
The texts `croft init` writes into a project (`.claude/skills/croft`, `.claude/agents/croft.md` and a `CLAUDE.md` block), stamped with the croft version, so the agent that works in the project has the tool's rules at the same version as the tool ([ADR 0010](docs/adr/0010-croft-writes-its-own-skill-and-agent-into-the-project.md)).

## Flagged ambiguities

- **Key** is the row **Key**; a person's credential for **Server mode** is an **Access key**.
- **Server mode** is the setting, not "an app reading through croft serve" (the two were one word before 2026-11-01, [ADR 0003](docs/adr/0003-writers-open-the-file-per-step-and-readers-go-through-one-server.md)).
- **Lake** is a DuckLake warehouse, never a data lake in the general sense, and never the "lake" of any project that merely uses croft.
- **Hold** is the scheduler's skip; a **Lease** is a run's claim on an asset; neither is a file lock on the **Warehouse**.
