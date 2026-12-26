---
title: Install
description: croft needs Bun 1.3.14 or newer on macOS or Linux. One global launcher, and a pinned copy per project.
---

croft needs [Bun](https://bun.sh) 1.3.14 or newer, on macOS or Linux. Native Windows is not supported; WSL works, with the project inside the Linux filesystem rather than under `/mnt/c`.

```sh
bun --version                    # 1.3.14 or newer
bun add -g @zabaca/croft         # the croft launcher, in ~/.bun/bin
croft --version
```

If `bun --version` fails or prints an older version, install or upgrade Bun first:

```sh
curl -fsSL https://bun.sh/install | bash
```

## The launcher and the pinned copy

The global `croft` is only a launcher. Every project pins its own croft version in its `package.json`, and the launcher finds the nearest `croft.json`, changes into that project and runs the project's pinned copy. So the global and project versions can never disagree, and upgrading croft is a change to one project's `package.json`, not to your machine.

- Outside a project, only `init`, `doctor`, `docs`, `help` and `--version` work.
- After a `git clone`, the first command that can change data runs `bun install` for you.
- If `~/.bun/bin` is not on your `PATH`, `bunx croft` inside a project runs the same pinned copy.

## Upgrading from 0.7 to 0.8

Read this before you change the version a project pins. Coming from 0.6, read the next section too.

- **A `croft serve` of 0.7 or 0.6 shows deleted rows:** it answers reads, with the app token, of the tables that 0.8 set aside, the ones that were deleted or replaced. Upgrade or stop every older server before anyone deletes. Their `croft query` lists and reads those tables too.
- Upgrade every machine of a lake at the same time, and stop `croft serve` before and start it after. A 0.7 or 0.6 machine goes on using the lake, but it neither lists nor restores the lake's undo copies.
- Versions of the trash, and a lake's history, are now kept 30 days, however few there are: 0.7 also kept each table's 5 newest. Before croft first removes something it waits 7 days, and `croft status` says what goes and from when (`croft docs TRASH_RETENTION_CHANGE`). Restore what is wanted before that day, or copy it into a table of its own.
- A lake's trash is now in the lake, so any machine restores what another deleted. The copies a machine made before go into the lake with its next maintenance pass.
- croft now gives the lake's reader login what it lacks to read the catalog, so nothing has to be granted by hand. A lake login named `public` is refused.

```sh
bun add @zabaca/croft@0.8.0
```

Then `croft status`, and `croft run` once.

**Going back to 0.7.** In a lake on Postgres, first have whoever runs the Postgres run the two statements under [Upgrading from 0.6 to 0.7](#upgrading-from-06-to-07) for a reader granted by hand (`ALTER DEFAULT PRIVILEGES` and `GRANT SELECT ON ALL TABLES`), or a new table is closed to the reader and `croft backup` fails. Then pin 0.7.0 again: the state folder and the lake keep their formats. 0.7 cannot restore the undo copies in a lake, so restore what you need first.

## Upgrading from 0.6 to 0.7

Read this before you change the version a project pins.

### Before you upgrade

Stop `croft serve`, and start it again after. A 0.6 server left running stays up while its scheduled runs stop, and only its own log says why.

In a lake on Postgres:

- Every machine runs one croft version: upgrade every machine that writes the lake at the same time. 0.6 takes no turns, so beside 0.7 both can write at once.
- From 0.7 on, anyone with the lake's reader login can read what each machine's runs did: the command line, the errors (which can quote rows) and the last lines of a failed step's or `after` command's log. They stay at least 90 days, and each job's last 20 runs however old. `.env` values and what reads as a secret are taken out, by shape, which is not a promise (`croft docs lake`). Runs from before the upgrade stay on their machine.
- The writer's login needs to create tables in `public`: croft makes `public.croft_lease` there at its first 0.7 run, and DuckLake makes tables of its own there for the run history and for each new table. A login that may not is refused with `LAKE_ATTACH_FAILED`, and nothing runs. For such a login, whoever runs the Postgres runs this once, with the lake's two logins in place of `<writer>` and `<reader>`. The error prints it with the names filled in. The second line lets the reader read what the writer makes from then on, and a lake with one login needs the first line only. An admin who is not a superuser, as on many hosted databases, may be refused the second line, and sending both together then undoes the first: run them one at a time, the second with the writer's login. A croft newer than 0.7.0 prints and needs the first line only: it grants the reader the lake's tables itself, as it writes. Leave the second line out where the writer's login also makes tables that are not the lake's: it would give the reader those too.

```sql
GRANT CREATE ON SCHEMA public TO <writer>;
ALTER DEFAULT PRIVILEGES FOR ROLE <writer> IN SCHEMA public GRANT SELECT ON TABLES TO <reader>;
```

- A reader login that was granted `SELECT` by hand, without default privileges, cannot read the tables 0.7 makes for the run history. After the upgrade, runs and `croft query` still work, but `croft status` on another machine warns `LAKE_CONNECTION_LOST` and `croft backup` fails with `LAKE_BACKUP_FAILED`. Before the upgrade, whoever runs the Postgres runs the first line below. If you have upgraded already, both. A croft newer than 0.7.0 needs neither: it grants this itself, with the writer's login, the next time a command writes the lake or backs it up.

```sql
ALTER DEFAULT PRIVILEGES FOR ROLE <writer> IN SCHEMA public GRANT SELECT ON TABLES TO <reader>;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO <reader>;
```

### The order

croft first, then on each machine `croft status` and after it `croft run` once, then Bun. To upgrade croft, in the project folder:

```sh
bun add @zabaca/croft@0.7.0
```

Read `croft status` before that run. An asset it shows as edited runs with the code as it now is, and a full-refresh transform rebuilds its whole table, paid calls included. So look at its files first.

croft 0.7 records what each TypeScript asset's code hash was made from, so that a later move of Bun is not taken for an edit; a Bun moved together with croft, or before it, leaves nothing to compare with.

Two things can read differently after the upgrade. An asset that imports the project's own code by a `"#subpath"`, by the package's name or by a tsconfig `baseUrl` path reads as edited once (`croft docs EDITED_SINCE_LAST_RUN`), and a test with `@zabaca/croft/test` that sent through `node:http`, or read a secret it should not have, now fails (`croft docs testing`).

### Going back to 0.6

The first 0.7 command in a project upgrades its state folder, and croft 0.6 then refuses the folder with `DB_NEWER_FORMAT`. To go back, do this in the project folder, in this order, on every machine of a lake:

1. Stop what runs croft there: `croft schedule pause` if scheduling is on, stop `croft serve`, and let a run that is going end (`croft status`).
2. Remove `overdueAfterHours` from `croft.json` and `croft.server.json`, if a job sets it. 0.6 answers every command with `CONFIG_INVALID` while it is there.
3. Copy the history first, with its `-wal` and `-shm` files, into a folder of its own.
4. Pin the old version and set the schema number back.
5. Start again what you stopped (`croft schedule on`).

```sh
old=.croft/before-0.6-$(date +%Y%m%d-%H%M%S) &&
mkdir "$old" && cp .croft/runs.sqlite* "$old"/ &&
bun add @zabaca/croft@0.6.0 &&
bun -e 'try { new (require("bun:sqlite").Database)(".croft/runs.sqlite",
  {readwrite: true}).run("PRAGMA user_version = 4") }
  catch (e) { console.error(e.message); process.exit(1) }'
```

If `croft.json` sets `stateDir`, or `croft init` moved the state folder out of a synced folder, use that folder wherever these commands say `.croft`. 0.7 added columns that 0.6 does not read, so no data is lost.

Some assets read as edited after a move, though. The scheduler skips each until you run it by hand, and that run is a run of edited code: a full-refresh transform rebuilds, and pays again.

- An asset that imports the project's own code in one of the three ways above: after going back, and again after upgrading again.
- After a move of Bun since the upgrade, a TypeScript asset that the two Bun versions print differently: after going back.

## What it installs

croft has one runtime dependency, `@duckdb/node-api`, pinned exactly. It ships prebuilt DuckDB libraries for macOS and Linux (x64 and arm64), with the `json`, `parquet` and `icu` extensions built in, so croft never needs to download those. Server mode and lake mode load a few more of DuckDB's own signed extension files. croft publishes none of them: the first time a mode needs them it fetches them from DuckDB's extension servers, checks each against a checksum it pins, and keeps them in its cache folder (`croft fetch-extensions` does it ahead of time, and `croft docs extensions` has the rest). A project that turns no mode on fetches nothing. `bun.lock` is the whole environment.

## Check the machine

```sh
croft doctor
```

`croft doctor` checks Bun, the DuckDB binding, where the warehouse lives, whether the folder is writable, and whether the Claude files match the CLI. It never writes data. Each problem it finds comes with its code and a fix on the next line; [every code has a page](/docs/reference/errors/).

## Synced folders

iCloud (`~/Documents` and `~/Desktop` on many Macs), Dropbox, OneDrive and network drives can corrupt a DuckDB file mid-write and break its locks. When `croft init` sees such a folder, it puts the database and the `.croft/` state folder in `~/.local/share/croft/` instead, records the paths in `croft.json`, and says so. Your asset files stay where you created the project.

Next: the [Quickstart](/docs/quickstart/).
