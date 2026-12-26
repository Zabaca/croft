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
// What a lake that cannot be read means is the caller's (FillOptions.required): a command that decides what to do from
// the mirror (a run, a delete, a rename, a preview) fails, and one that only shows it goes on with what this machine
// last saw, and says how old that is.
//
// A Postgres lake is first asked which state it is in (lake-mark.ts), for the price of a connection: when nothing was
// written since the last fill, there is nothing to read; and when nothing answers, a command that only reads gives up
// in seconds instead of waiting on an attach.
//
// Commands that must load without the DuckDB binding import this file, so the catalog (and DuckDB with it) is
// imported only when the lake is to be read.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CroftError } from "../core/errors.ts";
import { now as clockNow, parseInstant, spanText } from "../core/time.ts";
import type { Problem, Sql } from "../core/types.ts";
import type { DuckWarehouse } from "../db/warehouse.ts";
import type { ProjectEnv } from "../project/env.ts";
import type { Project } from "../project/root.ts";
import { adoptLakeSources, bunEngine } from "../project/source-hash.ts";
import { type LakeTrashRow, mirrorRows } from "../safety/lake-trash-mirror.ts";
import { type LakeWait, setLakeRetention } from "../safety/trash.ts";
import type { CatalogAsset } from "./catalog.ts";
import { applyHistory, type LakeHistory, machineClock, readHistory, type Seen, SEEN_SETTING } from "./lake-history.ts";
import type { Lease } from "../db/lake-lease.ts";
import { probeLake } from "./lake-mark.ts";
import { type CatalogEntry, RUNS_DB_FILE, RunsDb } from "./runs-db.ts";

/** runs.sqlite's record of the last fill (RunsDb setting): when, and the state of the lake it was filled from. */
const FILLED_SETTING = "lake.filled";
/** `sources`: the Bun whose fill last read the lake's source records. Another Bun, or croft before 0.7.0, leaves the
 *  records to be read again though nothing was written since. */
interface Filled { at: string; mark: string | null; sources?: string; reads?: number }
/** Raised when a fill takes in more than it did, so that a lake that has not changed is read once more: 2 is the trash. */
const READS = 2;

export interface MirrorFill {
  /** Whether the mirror now says what the lake said a moment ago. False in a file project, and when the lake could
   *  not be read. */
  filled: boolean;
  /** Why the lake could not be read, as a warning (`details.unread`): the mirror is what this machine last saw. */
  problem?: Problem;
  /** The lake could not be read and this machine never has: what the mirror lacks is unknown, not unbuilt. */
  never?: boolean;
}

export interface FillOptions {
  /** The command writes the warehouse (a run, a rename): it asks with the writer's login, and where the reader's does
   *  not work it reads with the writer's, which the command needs anyway. */
  writes?: boolean;
  /** A warehouse the command has open already, so that the lake is attached once. It is left open. */
  warehouse?: DuckWarehouse;
  /** The lease the command holds on the lake: the database's clock came with it. */
  lease?: Lease;
  /** The command decides what to do from the mirror: a lake that cannot be read is its error, thrown. */
  required?: boolean;
  /** Read the lake even when nothing was written since the last fill (a run, which opens it either way, and must not
   *  plan before it has). */
  always?: boolean;
  /** A run's stop, which ends the read of a lake that does not answer. */
  signal?: AbortSignal;
}

export async function fillMirror(project: Project, env: () => ProjectEnv, o: FillOptions = {}): Promise<MirrorFill> {
  if (!project.config.lake) return { filled: false };
  const stateDir = project.paths.stateDir;
  let before: Before = { rows: new Map(), runs: new Map(), filled: null, seen: null };
  try {
    // What the mirror says before the lake is read: an entry that changes meanwhile (a run of this machine) is newer
    // than what was read.
    before = mirrorNow(stateDir);
    const probe = await probeLake(project, env(), o.writes ? "write" : "read");
    const mark = probe.kind === "mark" ? probe.mark : null;
    if (mark !== null && !o.always && before.filled?.mark === mark && before.filled.sources === bunEngine() && before.filled.reads === READS) {
      noteFilled(stateDir, mark);
      return { filled: true };
    }
    if (probe.kind === "unreached" && !o.required) return unread(probe.error.problem, before.filled);
    const catalog = await import("./catalog.ts");
    let read: Read;
    try {
      read = await readLake(catalog, project, env, o.warehouse ?? "read", o, before);
    } catch (e) {
      // A command that writes needs no reader login: a machine that only ever writes may have none, or a stale one.
      if (!(o.writes && !o.warehouse && e instanceof CroftError)) throw e;
      read = await readLake(catalog, project, env, "write", o, before);
    }
    // The command's clock ($CROFT_NOW where that is set): what the lake holds is judged against it.
    apply(catalog, stateDir, read, before.rows, mark, clockNow({ CROFT_NOW: env().lookup("CROFT_NOW")?.value }));
    // The lake's trash and its wait, which any command then tells of (D224).
    keepTrash(stateDir, read.trash);
    return { filled: true };
  } catch (e) {
    if (o.required) throw e;
    if (e instanceof CroftError) return unread(e.problem, before.filled);
    // A state folder that cannot be written (read-only, another user's): the command shows what it can.
    if ((e as { name?: unknown } | null)?.name !== "SQLiteError") throw e;
    return unread(new CroftError("LAKE_UNREAD", {
      message: `what the lake records could not be kept in ${stateDir}: ${(e as Error).message}`,
      hint: "check that the state folder can be written by this user",
    }).problem, before.filled);
  }
}

interface Before { rows: Map<string, string>; runs: Map<string, string | null>; filled: Filled | null; seen: Seen | null }
interface Read { entries: CatalogAsset[]; history: LakeHistory; trash: LakeTrash }
interface LakeTrash { rows: LakeTrashRow[]; wait: LakeWait | null }
const NO_TRASH: LakeTrash = { rows: [], wait: null };
const NOTHING: Read = { entries: [], history: { runs: [], confirmations: [], clock: null }, trash: NO_TRASH };

async function readTrash(sql: Sql): Promise<LakeTrash> {
  return { rows: await (await import("../safety/lake-trash.ts")).readLakeTrash(sql), wait: await (await import("../db/lake-maintenance.ts")).readLakeWait(sql) };
}

/** Make this machine's copy of the lake's trash, and of its wait, say what was read. */
function keepTrash(stateDir: string, { rows, wait }: LakeTrash): void {
  mirrorRows(stateDir, rows);
  if (wait) setLakeRetention(stateDir, wait);
}

function mirrorNow(stateDir: string): Before {
  if (!existsSync(join(stateDir, RUNS_DB_FILE))) return { rows: new Map(), runs: new Map(), filled: null, seen: null };
  const db = RunsDb.open(stateDir);
  try {
    return {
      rows: new Map(db.catalogAll().map((row) => [row.asset, JSON.stringify(row)])), runs: db.lakeRevisions(),
      filled: db.getSetting<Filled>(FILLED_SETTING), seen: db.getSetting<Seen>(SEEN_SETTING),
    };
  } finally {
    db.close();
  }
}

/** Whether the mirror was filled from the lake, or found current, within `ms` of `now`. */
export function readWithin(stateDir: string, ms: number, now: Date): boolean {
  const at = mirrorNow(stateDir).filled?.at;
  // Either side of now: a stamp of a clock that was ahead must not count as recent for good.
  return at !== undefined && Math.abs(now.getTime() - Date.parse(at)) < ms;
}

/** Nothing was written since the last fill: the mirror is as current now. */
function noteFilled(stateDir: string, mark: string): void {
  const db = RunsDb.open(stateDir);
  try {
    db.setSetting(FILLED_SETTING, { at: new Date().toISOString(), mark, sources: bunEngine(), reads: READS } satisfies Filled);
  } finally {
    db.close();
  }
}

/** The lake's own error as the warning of a command that went on without it: the code says what is wrong, the message
 *  in one line that the lake was not read and how old what is shown is. */
function unread(p: Problem, filled: Filled | null): MirrorFill {
  const why = p.message.split("\n")[0]!.slice(0, 300);
  const age = filled
    ? `this is what this machine saw of it ${spanText(Math.max(0, Date.now() - Date.parse(filled.at)))} ago (${filled.at})`
    : "this machine has never read it, so what was built elsewhere is unknown";
  return {
    filled: false, ...(filled ? {} : { never: true }),
    problem: { ...p, severity: "warning", message: `the lake was not read; ${age}: ${why}`, details: { ...p.details, unread: true } },
  };
}

type Catalog = typeof import("./catalog.ts");

/** The entries the lake records and the history this machine lacks, nothing when nothing has written the lake yet. */
async function readLake(catalog: Catalog, project: Project, env: () => ProjectEnv, from: DuckWarehouse | "read" | "write",
  o: FillOptions, before: Before): Promise<Read> {
  const body = async (sql: Sql): Promise<Read> => {
    const entries = await catalog.readLakeEntries(sql);
    await addPendingWrites(catalog, sql, entries);
    // What the lake's code hashes were made from (project/source-hash.ts).
    await adoptLakeSources(sql, project.paths.stateDir, entries);
    return {
      entries,
      trash: await readTrash(sql),
      history: await readHistory(sql, before.runs, {
        postgres: project.config.lake?.kind === "postgres", machine: () => machineClock(env()), lake: project.databaseLabel, seen: before.seen,
        ...(o.lease ? { dbAheadMs: o.lease.dbAheadMs } : {}),
      }),
    };
  };
  return onLake(project, env, from, o, body, "read what the lake records", NOTHING);
}

/** `body` on a connection to the lake of its own (or on `from`); `nothing` for a lake nothing has written. */
async function onLake<T>(project: Project, env: () => ProjectEnv, from: DuckWarehouse | "read" | "write", o: FillOptions,
  body: (sql: Sql) => Promise<T>, purpose: string, nothing: T): Promise<T> {
  const read = { purpose, ...(o.signal ? { signal: o.signal } : {}) };
  try {
    if (typeof from !== "string") return await from.read(body, read);
    const { DuckWarehouse } = await import("../db/warehouse.ts");
    const { lakeOption } = await import("../db/lake.ts");
    const warehouse = new DuckWarehouse({
      // A lake has no file: the path only tells warehouses of one process apart, and this one is its own.
      path: join(project.paths.stateDir, `lake-mirror-${from}`), mode: from === "read" ? "read_only" : "read_write",
      timezone: project.timezone, root: project.root, stateDir: project.paths.stateDir, ...lakeOption(project, env()), isTTY: false, register: false,
      // A command that only shows the mirror attaches once: it has something to show without the lake.
      ...(o.required === true ? {} : { connectRetries: 0 }),
    });
    try {
      return await warehouse.read(body, read);
    } finally {
      await warehouse.close();
    }
  } catch (e) {
    // Nothing has written the lake: it records nothing.
    if (e instanceof CroftError && e.code === "DB_NOT_FOUND") return nothing;
    throw e;
  }
}

/**
 * The lake's trash into this machine's copy (safety/lake-trash-mirror.ts), for `croft restore`: what any machine deleted is
 * listed and restored here (D222). Read from the lake every time, this machine's own deletes among them. The warning when
 * the lake could not be read: the copy is then what was last seen.
 */
export async function fillTrashMirror(project: Project, env: () => ProjectEnv): Promise<Problem | null> {
  if (!project.config.lake) return null;
  const read = (from: "read" | "write") => onLake(project, env, from, {}, readTrash, "read the lake's trash", NO_TRASH);
  try {
    // A machine that only ever writes may have no reader login, or a stale one.
    keepTrash(project.paths.stateDir, await read("read").catch((e) => {
      if (e instanceof CroftError) return read("write");
      throw e;
    }));
    return null;
  } catch (e) {
    if (!(e instanceof CroftError)) throw e;
    return { ...e.problem, severity: "warning", message: `the lake's trash was not read; these are the versions this machine last saw: ${e.problem.message.split("\n")[0]!.slice(0, 300)}` };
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

/** Make the mirror say what `entries` say, in one transaction of runs.sqlite. `before`: the mirror as it was when the
 *  lake was about to be read; an entry that changed since is left as it is. */
function apply({ allCatalog, getCatalog, putCatalog }: Catalog, stateDir: string, { entries, history }: Read,
  before: ReadonlyMap<string, string>, mark: string | null, now: Date): void {
  // A read-only command in a project with no history and an empty lake creates nothing.
  if (entries.length === 0 && history.runs.length === 0 && !existsSync(join(stateDir, RUNS_DB_FILE))) return;
  const db = RunsDb.open(stateDir);
  try {
    // First the history: an entry names the run that wrote its table only where that run is in it.
    applyHistory(db, stateDir, history, now);
    const built = (runId: string, asset: string) => db.stepsFor(runId).some((s) => s.asset === asset && s.status === "ok");
    db.transaction(() => {
      const there = new Map<string, CatalogEntry>(db.catalogAll().map((row) => [row.asset, row]));
      const changed = (asset: string): boolean => {
        const row = there.get(asset);
        return (row && JSON.stringify(row)) !== before.get(asset);
      };
      for (const entry of entries) {
        if (changed(entry.asset)) continue;
        const prev = getCatalog(db, entry.asset);
        const next = merged(prev, entry, built);
        if (JSON.stringify(prev) !== JSON.stringify(next)) putCatalog(db, next, "run");
      }
      const recorded = new Set(entries.map((e) => e.asset));
      for (const { asset } of allCatalog(db)) {
        if (!recorded.has(asset) && there.get(asset)?.source === "run" && !changed(asset)) db.catalogDelete(asset);
      }
      db.setSetting(FILLED_SETTING, { at: new Date().toISOString(), mark, sources: bunEngine(), reads: READS } satisfies Filled);
    });
  } finally {
    db.close();
  }
}

/**
 * The lake's entry with what only this machine knows. The run that wrote the table is the one the lake names, when the
 * history has its step (`built`), or else the one known here while the table is as that run left it. A write no run of
 * the history made means its checks no longer vouch for every row (runs-db.ts lastStepChecks).
 */
function merged(prev: CatalogAsset | null, lake: CatalogAsset, built: (runId: string, asset: string) => boolean): CatalogAsset {
  const record = { ...lake.lake! };
  /** The run that wrote what the table holds, when the history has its step, whichever machine ran it. */
  const writer = record.writer !== undefined && built(record.writer, lake.asset) ? record.writer : null;
  if (!prev || prev.kind !== lake.kind) return writer ? { ...lake, lastRunId: writer, lake: record } : { ...lake, lake: { ...record, elsewhere: true } };
  const untouched = prev.lastLoadedAt === lake.lastLoadedAt && prev.lastReplacedAt === lake.lastReplacedAt;
  if (!writer && (!untouched || prev.lake?.elsewhere)) record.elsewhere = true;
  const sameShape = prev.write === lake.write && JSON.stringify(prev.key) === JSON.stringify(lake.key);
  const out: CatalogAsset = {
    ...lake,
    behavior: sameShape ? prev.behavior : "",
    cursor: prev.cursor && sameShape
      ? { field: prev.cursor.field, value: record.cursorValue, type: record.cursorType, unit: record.cursorUnit ?? prev.cursor.unit }
      : null,
    lastRunId: writer ?? (untouched ? prev.lastRunId : null),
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
