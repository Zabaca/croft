// Filling the catalog mirror from the lake (DESIGN.md D212). In a lake project the mirror in runs.sqlite is one
// machine's copy of what any machine wrote: a machine that starts with an empty state folder has none, and one that
// takes turns with another has an old one. So before anything reads the mirror, a command calls fillMirror(), which
// reads every asset's entry from the lake's `_croft` tables and makes the mirror say the same.
//
// The lake wins. An asset it records replaces the mirror's entry, and an entry of an asset it no longer records goes
// (a preview's columns and pins stay: they are no build). What the lake does not hold is kept from the entry that was
// there: the behavior words, the cursor field, JSON keys and gone files.
//
// It is read in one read lease, so as one snapshot, from the lake's Postgres alone: the `_croft` tables' rows are in
// the catalog, so the bucket is not asked. A file project has no lake and nothing here runs: the mirror is its own
// record.
//
// A caller places the call, after whatever it must do first and before it plans; nothing reading the mirror fills it.
// It never fails the command: a lake that cannot be read is a warning, and a command that needs the lake opens it next
// and fails there as it always has (a run with its record and a failed step for each asset).
//
// Commands that must load without the DuckDB binding import this file, so the catalog (and DuckDB with it) is
// imported only once a project is known to have a lake.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CroftError } from "../core/errors.ts";
import { parseInstant } from "../core/time.ts";
import type { Problem, Sql } from "../core/types.ts";
import type { DuckWarehouse } from "../db/warehouse.ts";
import type { ProjectEnv } from "../project/env.ts";
import type { Project } from "../project/root.ts";
import type { CatalogAsset } from "./catalog.ts";
import { RUNS_DB_FILE, RunsDb } from "./runs-db.ts";

export interface MirrorFill {
  /** Whether the mirror now says what the lake said a moment ago. False in a file project, and when the lake could
   *  not be read. */
  filled: boolean;
  /** Why the lake could not be read, as a warning: the mirror is what this machine last saw. */
  problem?: Problem;
}

export interface FillOptions {
  /** The command writes the warehouse (a run, a rename): where the reader's login does not work, it reads with the
   *  writer's, which the command needs anyway. */
  writes?: boolean;
  /** A warehouse the command has open already, so that the lake is attached once. It is left open. */
  warehouse?: DuckWarehouse;
}

export async function fillMirror(project: Project, env: () => ProjectEnv, o: FillOptions = {}): Promise<MirrorFill> {
  if (!project.config.lake) return { filled: false };
  const stateDir = project.paths.stateDir;
  // Entries written after this moment (a run of this machine, meanwhile) are newer than what is about to be read.
  const startedAt = new Date().toISOString();
  const catalog = await import("./catalog.ts");
  try {
    let entries: CatalogAsset[];
    try {
      entries = await readLake(catalog, project, env, o.warehouse ?? "read");
    } catch (e) {
      // A command that writes needs no reader login: a machine that only ever writes may have none, or a stale one.
      if (!(o.writes && !o.warehouse && e instanceof CroftError)) throw e;
      entries = await readLake(catalog, project, env, "write");
    }
    apply(catalog, stateDir, entries, startedAt);
    return { filled: true };
  } catch (e) {
    if (!(e instanceof CroftError)) throw e;
    return { filled: false, problem: staleProblem(e.problem) };
  }
}

type Catalog = typeof import("./catalog.ts");

/** The entries the lake records, [] when nothing has written the lake yet. */
async function readLake(catalog: Catalog, project: Project, env: () => ProjectEnv, from: DuckWarehouse | "read" | "write"): Promise<CatalogAsset[]> {
  const body = async (sql: Sql) => {
    const entries = await catalog.readLakeEntries(sql);
    await addPendingWrites(catalog, sql, entries);
    return entries;
  };
  const read = { purpose: "read what the lake records" };
  try {
    if (typeof from !== "string") return await from.read(body, read);
    const { DuckWarehouse } = await import("../db/warehouse.ts");
    const { lakeOption } = await import("../db/lake.ts");
    const warehouse = new DuckWarehouse({
      // A lake has no file: the path only tells warehouses of one process apart, and this one is its own.
      path: join(project.paths.stateDir, `lake-mirror-${from}`), mode: from === "read" ? "read_only" : "read_write",
      timezone: project.timezone, root: project.root, stateDir: project.paths.stateDir, ...lakeOption(project, env()), isTTY: false, register: false,
    });
    try {
      return await warehouse.read(body, read);
    } finally {
      await warehouse.close();
    }
  } catch (e) {
    // Nothing has written the lake: it records nothing.
    if (e instanceof CroftError && e.code === "DB_NOT_FOUND") return [];
    throw e;
  }
}

/**
 * For the dry run's count of pending rows: the writes to a table that a transform reading it has not processed yet.
 * The run history of this machine has only its own writes. Asked only when some reader is behind.
 */
async function addPendingWrites(catalog: Catalog, sql: Sql, entries: CatalogAsset[]): Promise<void> {
  const byName = new Map(entries.map((e) => [e.asset, e]));
  const behind = new Set<string>();
  let since: string | null = null;
  for (const reader of entries) {
    if (reader.kind !== "ts") continue;
    for (const [name, seen] of Object.entries(reader.inputsSeen ?? {})) {
      const input = byName.get(name);
      if (!seen.seenLoadedAt || !input?.lastLoadedAt || !later(input.lastLoadedAt, seen.seenLoadedAt)) continue;
      behind.add(name);
      if (since === null || later(since, seen.seenLoadedAt)) since = seen.seenLoadedAt;
    }
  }
  if (since === null) return;
  const writes = await catalog.readLakeWrites(sql, [...behind].sort(), since);
  for (const name of behind) byName.get(name)!.lake!.writes = writes.get(name) ?? [];
}

/** Make the mirror say what `entries` say, in one transaction of runs.sqlite. */
function apply({ allCatalog, getCatalog, putCatalog }: Catalog, stateDir: string, entries: readonly CatalogAsset[], startedAt: string): void {
  // A read-only command in a project with no history and an empty lake creates nothing.
  if (entries.length === 0 && !existsSync(join(stateDir, RUNS_DB_FILE))) return;
  const db = RunsDb.open(stateDir);
  try {
    db.transaction(() => {
      const there = new Map(db.catalogAll<CatalogAsset>().map((e) => [e.asset, e]));
      for (const entry of entries) {
        const row = there.get(entry.asset);
        if (row && row.refreshedAt > startedAt) continue;
        const prev = getCatalog(db, entry.asset);
        const next = merged(prev, entry);
        if (JSON.stringify(prev) !== JSON.stringify(next)) putCatalog(db, next, "run");
      }
      const recorded = new Set(entries.map((e) => e.asset));
      for (const { asset } of allCatalog(db)) {
        const row = there.get(asset);
        if (!recorded.has(asset) && row?.source === "run" && row.refreshedAt <= startedAt) db.catalogDelete(asset);
      }
    });
  } finally {
    db.close();
  }
}

/**
 * The lake's entry with what only this machine knows. The run that wrote the table is known here only while the table
 * is as that run left it; a write from elsewhere means this machine's checks no longer vouch for every row
 * (runs-db.ts lastStepChecks).
 */
function merged(prev: CatalogAsset | null, lake: CatalogAsset): CatalogAsset {
  const record = { ...lake.lake! };
  if (!prev || prev.kind !== lake.kind) return { ...lake, lake: { ...record, elsewhere: true } };
  const untouched = prev.lastLoadedAt === lake.lastLoadedAt && prev.lastReplacedAt === lake.lastReplacedAt;
  if (!untouched || prev.lake?.elsewhere) record.elsewhere = true;
  const sameShape = prev.write === lake.write && JSON.stringify(prev.key) === JSON.stringify(lake.key);
  const out: CatalogAsset = {
    ...lake,
    behavior: sameShape ? prev.behavior : "",
    cursor: prev.cursor && sameShape
      ? { field: prev.cursor.field, value: record.cursorValue, type: record.cursorType, unit: record.cursorUnit ?? prev.cursor.unit }
      : null,
    lastRunId: untouched ? prev.lastRunId : null,
    columns: lake.columns.map((c) => {
      const keys = prev.columns.find((x) => x.name === c.name)?.jsonKeys;
      return keys ? { ...c, jsonKeys: keys } : c;
    }),
    lake: record,
  };
  if (prev.filesGone) out.filesGone = prev.filesGone;
  if (!out.reads && prev.reads && lake.kind === "ts") out.reads = prev.reads;
  return out;
}

function later(a: string, b: string): boolean {
  return parseInstant(a) > parseInstant(b);
}

/** The lake's own error as the warning of a command that went on without it: the code says what is wrong, the message
 *  that what is shown is old. */
function staleProblem(p: Problem): Problem {
  return { ...p, severity: "warning", message: `the lake could not be read, so this is what this machine last saw of it, which may be old: ${p.message}` };
}
