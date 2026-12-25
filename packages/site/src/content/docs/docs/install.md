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

## Upgrading from 0.6 to 0.7

Read this before you change the version a project pins.

The first 0.7 command in a project upgrades its state folder, and croft 0.6 then refuses the folder with `DB_NEWER_FORMAT`. To go back to 0.6, do this in the project folder, in this order:

1. Stop what runs croft there: `croft schedule pause` if scheduling is on, stop `croft serve`, and let a run that is going end (`croft status`).
2. Copy the history first, with its `-wal` and `-shm` files.
3. Pin the old version and set the schema number back.
4. Start again what you stopped (`croft schedule on`).

```sh
mkdir .croft/before-0.6 && cp .croft/runs.sqlite* .croft/before-0.6/
bun add @zabaca/croft@0.6.0
bun -e 'try { new (require("bun:sqlite").Database)(".croft/runs.sqlite",
  {readwrite: true}).run("PRAGMA user_version = 4") }
  catch (e) { console.error(e.message); process.exit(1) }'
```

If `croft.json` sets `stateDir`, or `croft init` moved the state folder out of a synced folder, use that folder in place of `.croft` in both commands. 0.7 added columns that 0.6 does not read, so nothing is lost, and upgrading again needs nothing.

Upgrade in this order: croft first, then `croft run` once on each machine, then Bun. croft 0.7 records what each TypeScript asset's code hash was made from, so that a later move of Bun is not taken for an edit; a Bun moved together with croft, or before it, leaves nothing to compare with.

In a lake on Postgres, every machine runs one croft version: upgrade every machine that writes it at the same time, and go back on all of them together. 0.6 takes no turns, so beside 0.7 both can write at once.

Two things can read differently after the upgrade. An asset that imports the project's own code by a `"#subpath"`, by the package's name or by a tsconfig `baseUrl` path reads as edited once (`croft docs EDITED_SINCE_LAST_RUN`), and a test with `@zabaca/croft/test` that sent through `node:http`, or read a secret it should not have, now fails (`croft docs testing`).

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
