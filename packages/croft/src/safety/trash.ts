// The trash (DESIGN.md §6 "Trash, restore and delete"). Every destructive change (run --allow-shrink or
// --rebuild, delete, restore, a lossy pin, a key conversion) moves what it would lose here first, then commits.
//
// - A trashed version is a standalone DuckDB file, <state>/trash/<asset>/<time>.duckdb, holding the table as
//   main.<asset> and its _croft rows (assets, columns, files, inputs, writes) under _croft, plus
//   _croft.trash (why, when, which run). It is written through ATTACH from the warehouse's own connection,
//   which keeps HUGEINT, JSON, TIMESTAMPTZ and DECIMAL exact [V, safety/trash.test.ts]; the warehouse file
//   itself is never opened a second way.
// - Two commits: one transaction cannot write to two database files, so the trash commits first and the
//   destructive change second. A crash in between only leaves an extra trash file.
// - A small <time>.json next to each file lets listTrash() work without opening DuckDB.
// - A version holds the whole table (kind "table": --allow-shrink, --rebuild, delete, restore) or the rows a
//   predicate matched (kind "rows": delete --where), recorded in the sidecar and in the file's _croft.trash.
// - A "rows" version is written `pending`: its sidecar says `applied: false` until the delete that follows has
//   committed and marks it (markApplied). One whose delete stopped (a crash between the commits, or a delete refused
//   because the table changed) still says so, and listTrash reports `applied: false`: restore does not offer it as
//   rows to put back, since they were most likely never deleted (safety/restore.ts checks the table).
// - Retention (§6, D222): a version is kept for 30 days, however few there are. trashTable prunes the asset it
//   trashed, once the new version is safe; a run and croft doctor prune every asset. None prunes the version just
//   written, nor what the caller names in `keep` (the version a restore is about to read). croft before this also
//   kept each asset's 5 newest: the first time the 30 days would remove something, nothing goes for 7 days more
//   (retentionNotice).
// - All of this is a file warehouse's. A lake's version is a row in the lake, written with the change itself
//   (safety/lake-trash.ts, D222); listTrash reads this machine's copy of those rows beside its own files.
// Restore and delete are safety/restore.ts and safety/delete.ts. Listing and pruning load no DuckDB binding.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CroftError, problem } from "../core/errors.ts";
import { formatInstant, now as clockNow } from "../core/time.ts";
import type { Problem, Sql } from "../core/types.ts";
import { ASSET_TABLES, assetColumn, stateObjects } from "../db/bookkeeping.ts";
import { CROFT_VERSION, hasState } from "../db/state.ts";
import { testPause } from "../db/test-pause.ts";
import type { DuckWarehouse } from "../db/warehouse.ts";
import type { RunsDb } from "../history/runs-db.ts";
import { currentDatabase, quoteIdent, quoteLiteral, readTableSchema } from "../load/evolve.ts";
import { LAST_GOOD_KEY } from "../run/last-good.ts";
import { isLakeVersion, lakeNote, lakeVersions, mirroredRows, versionPath } from "./lake-trash-mirror.ts";

export const TRASH_DIR = "trash";

/** How long croft keeps what a change replaced or deleted (§6, D222): 30 days, however few versions there are. A lake's
 *  history goes by the same days (db/lake-maintenance.ts). */
export const TRASH_RETENTION = { days: 30 } as const;
/** The first time the 30 days would remove something, on a machine or in a lake, nothing is removed for this long (D224). */
export const RETENTION_WAIT_DAYS = 7;
const DAY_MS = 86_400_000;

/** What a version holds: the whole table, or the rows a predicate matched (delete --where). */
export type TrashKind = "table" | "rows";

export interface TrashEntry {
  asset: string;
  /** The trash file. */
  path: string;
  /** ISO-8601 UTC. */
  trashedAt: string;
  reason: string;
  runId: string | null;
  rows: number;
  bytes: number;
  croftVersion: string;
  /** A trash file a lake's machine wrote before the trash was in the lake (0.7.0): the snapshot it was taken from, which
   *  the lake's maintenance keeps for as long as the file is there. */
  lakeSnapshot?: number;
  /** "table" for a whole table; "rows" for the rows of a delete --where. A sidecar from before kinds reads as
   *  "table" (restore reads the file's own _croft.trash, which is authoritative). */
  kind: TrashKind;
  /** The predicate of a "rows" version; null for a whole table. */
  where: string | null;
  /** false: a "rows" version whose delete was never recorded as done (it stopped between the two commits, or was
   *  refused), or a version with no sidecar (a crash right after the trash commit). Absent otherwise. */
  applied?: false;
}

export function trashDir(stateDir: string, asset?: string): string {
  return asset ? join(stateDir, TRASH_DIR, asset) : join(stateDir, TRASH_DIR);
}

/** A file name that sorts by time and is safe on every file system: 20260922T184000.123Z. */
export function trashStamp(at: Date): string {
  return at.toISOString().replace(/[-:]/g, "");
}

let attachSeq = 0;

export interface TrashOptions {
  runId?: string;
  now?: Date;
  signal?: AbortSignal;
  /** What a restore needs beside the tables, kept with a lake's version (a trash file has annotateVersion). */
  note?: Record<string, unknown>;
  /** Keep only the rows this predicate matches (a "rows" version). The caller has vetted it as one expression over
   *  the table (safety/delete.ts countWhere); it goes into the statement as written. */
  where?: string;
  /** Versions the retention pass after the trash must not prune (the one a restore is about to read). */
  keep?: readonly string[];
  /** The destructive change that follows has not happened yet: the sidecar says `applied: false` until the caller
   *  marks the version done (markApplied) after its own commit. */
  pending?: boolean;
}

/**
 * Copy an asset's table (or, with `where`, the rows it matches) and its _croft rows into a new trash file and
 * commit it. Returns null when the table does not exist (nothing to keep). Runs as its own write lease, before
 * the destructive change. Then it prunes the asset's expired versions, never the new one; a prune that fails is
 * left for the next trash or croft doctor, since the new version is already safe.
 */
export async function trashTable(warehouse: DuckWarehouse, asset: string, reason: string,
  o: TrashOptions = {}): Promise<TrashEntry | null> {
  // In a lake nothing is copied: the change's own transaction writes the version (safety/lake-trash.ts keepVersion).
  if (warehouse.isLake) {
    const { askVersion } = await import("./lake-trash.ts");
    // The same two pauses a file warehouse's copy has: between here and the change's transaction, another machine may write.
    await testPause("trash", warehouse);
    const version = await warehouse.read((sql) => askVersion(sql, {
      asset, reason, ...(o.runId ? { runId: o.runId } : {}), ...(o.where !== undefined ? { where: o.where } : {}),
      ...(o.now ? { now: o.now } : {}), ...(o.note ? { note: o.note } : {}),
    }), { purpose: `trash ${asset}`, ...(o.signal ? { signal: o.signal } : {}) });
    await testPause("trashed", warehouse);
    return version;
  }
  // db/connect.ts loads the DuckDB binding: imported here, so listing and pruning (croft doctor) never need it.
  const { canonicalPath } = await import("../db/connect.ts");
  const stateDir = canonicalPath(warehouse.options.stateDir);
  const dir = trashDir(stateDir, asset);
  mkdirSync(dir, { recursive: true });
  const at = o.now ?? clockNow();
  let stamp = trashStamp(at);
  for (let n = 2; existsSync(join(dir, `${stamp}.duckdb`)); n++) stamp = `${trashStamp(at)}-${n}`;
  const path = join(dir, `${stamp}.duckdb`);
  const alias = `croft_trash_${process.pid}_${++attachSeq}`;
  const kind: TrashKind = o.where !== undefined ? "rows" : "table";
  const where = o.where ?? null;
  await testPause("trash", warehouse);
  const entry = await warehouse.write(`trash ${asset}`, async (sql) => {
    const db = await currentDatabase(sql);
    const columns = await readTableSchema(sql, asset, db);
    if (!columns) return null;
    await sql.exec(`ATTACH ${quoteLiteral(path)} AS ${quoteIdent(alias)}`);
    try {
      await sql.exec("BEGIN TRANSACTION");
      try {
        const t = quoteIdent(alias);
        // The predicate on lines of its own, so a trailing `--` comment in it ends there.
        const filter = where === null ? "" : ` WHERE (\n${where}\n)`;
        await sql.exec(`CREATE TABLE ${t}.main.${quoteIdent(asset)} AS SELECT * FROM ${quoteIdent(db)}.main.${quoteIdent(asset)}${filter}`);
        await sql.exec(`CREATE SCHEMA ${t}._croft`);
        const have = await stateObjects(sql);
        for (const table of ASSET_TABLES) {
          if (!have.has(table)) continue;
          const col = assetColumn(table);
          await sql.exec(`CREATE TABLE ${t}._croft.${table} AS SELECT * FROM ${quoteIdent(db)}._croft.${table} WHERE ${col} = $1`, [asset]);
        }
        // Whether the table was a whole load (run/last-good.ts) goes with it, for a restore.
        if (await hasState(sql)) {
          await sql.exec(`CREATE TABLE ${t}._croft.meta AS SELECT key, value FROM ${quoteIdent(db)}._croft.meta WHERE key = $1`, [`${LAST_GOOD_KEY}${asset}`]);
        }
        await sql.exec(`CREATE TABLE ${t}._croft.trash AS SELECT $1::VARCHAR AS asset, $2::VARCHAR AS reason, $3::VARCHAR AS run_id,
          $4::TIMESTAMPTZ AS trashed_at, $5::VARCHAR AS croft_version, $6::VARCHAR AS kind, $7::VARCHAR AS where_sql`,
        [asset, reason, o.runId ?? null, at.toISOString(), CROFT_VERSION, kind, where]);
        const [row] = await sql.all<{ n: number | bigint }>(`SELECT count(*) AS n FROM ${t}.main.${quoteIdent(asset)}`);
        await sql.exec("COMMIT");
        return { rows: Number(row?.n ?? 0) };
      } catch (e) {
        try {
          await sql.exec("ROLLBACK");
        } catch {}
        throw e;
      }
    } finally {
      await sql.exec(`DETACH ${quoteIdent(alias)}`).catch(() => {});
    }
  }, { runId: o.runId ?? "trash", asset, transaction: false, touchesLake: false, ...(o.signal ? { signal: o.signal } : {}) });
  if (!entry) return null;
  const out: TrashEntry = {
    asset, path, trashedAt: at.toISOString(), reason, runId: o.runId ?? null, rows: entry.rows,
    bytes: fileSize(path), croftVersion: CROFT_VERSION, kind, where,
    ...(o.pending ? { applied: false as const } : {}),
  };
  const meta = join(dir, `${stamp}.json`);
  writeFileSync(`${meta}.tmp`, JSON.stringify(out, null, 1));
  renameSync(`${meta}.tmp`, meta);
  await testPause("trashed", warehouse);
  try {
    pruneTrash(stateDir, { asset, now: at, keep: [path, ...(o.keep ?? [])] });
  } catch {
    // Housekeeping only: croft doctor or the next trash of this asset tries again.
  }
  return out;
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** Trashed versions, newest first; one asset's or every asset's. */
export function listTrash(stateDir: string, asset?: string): TrashEntry[] {
  const root = trashDir(stateDir);
  if (!existsSync(root)) return [];
  const inLake = lakeVersions(stateDir, asset);
  const assets = asset ? [asset] : readdirSync(root).filter((d) => {
    try {
      return statSync(join(root, d)).isDirectory();
    } catch {
      return false;
    }
  });
  const out: TrashEntry[] = [];
  for (const a of assets) {
    const dir = join(root, a);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".duckdb")) continue;
      const path = join(dir, f);
      const stamp = f.slice(0, -".duckdb".length);
      let meta: Partial<Omit<TrashEntry, "applied">> & { applied?: unknown } = {};
      let sidecar = true;
      try {
        meta = JSON.parse(readFileSync(join(dir, `${stamp}.json`), "utf8")) as typeof meta;
      } catch {
        // A crash between the trash commit and its sidecar: the file is still a valid trashed version, but what
        // was to follow it (a delete of its rows) never ran.
        sidecar = false;
      }
      out.push({
        asset: a, path, trashedAt: meta.trashedAt ?? stampTime(stamp) ?? new Date(statSync(path).mtimeMs).toISOString(),
        reason: meta.reason ?? "unknown", runId: meta.runId ?? null, rows: meta.rows ?? 0, bytes: fileSize(path),
        croftVersion: meta.croftVersion ?? "unknown", kind: meta.kind === "rows" ? "rows" : "table",
        where: meta.kind === "rows" && typeof meta.where === "string" ? meta.where : null,
        ...(typeof meta.lakeSnapshot === "number" ? { lakeSnapshot: meta.lakeSnapshot } : {}),
        ...(!sidecar || meta.applied === false ? { applied: false as const } : {}),
      });
    }
  }
  return [...out, ...inLake].sort((x, y) => (x.trashedAt < y.trashedAt ? 1 : x.trashedAt > y.trashedAt ? -1 : 0));
}

function stampTime(stamp: string): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\.\d+)?Z/.exec(stamp);
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${m[7] ?? ""}Z`;
}

/** Add fields to a version's sidecar (croft delete keeps the asset's catalog entry there, for a later restore). */
export function annotateVersion(path: string, extra: Record<string, unknown>): void {
  if (isLakeVersion({ path })) return; // a lake's version is written with what it needs (TrashOptions.note)
  const meta = path.replace(/\.duckdb$/, ".json");
  let current: Record<string, unknown> = {};
  try {
    current = JSON.parse(readFileSync(meta, "utf8")) as Record<string, unknown>;
  } catch {
    return; // no sidecar: listTrash reads the file's name
  }
  writeFileSync(`${meta}.tmp`, JSON.stringify({ ...current, ...extra }, null, 1));
  renameSync(`${meta}.tmp`, meta);
}

/** The destructive change a `pending` version was written for has committed: its sidecar says `applied: true`. */
export function markApplied(path: string): void {
  annotateVersion(path, { applied: true });
}

/**
 * Run `fn` with the trash file at `path` ATTACHed read-only under a fresh alias, and DETACH it after (also when `fn`
 * throws). The warehouse's own connection reads it; the file is never opened a second way. ATTACH must run outside
 * a transaction: `fn` begins its own.
 */
export async function withTrashFile<T>(sql: Sql, path: string, fn: (alias: string) => Promise<T>): Promise<T> {
  const { canonicalPath } = await import("../db/connect.ts");
  const alias = `croft_trash_ro_${process.pid}_${++attachSeq}`;
  // The sandbox allows the state folder by its canonical path.
  const { newerStorage } = await import("../db/connect.ts");
  await sql.exec(`ATTACH ${quoteLiteral(canonicalPath(path))} AS ${quoteIdent(alias)} (READ_ONLY)`).catch((e: unknown) => {
    // A trash file a newer DuckDB made: DB_NEWER_FORMAT, not a raw IO error.
    throw newerStorage(e, { database: path }) ?? e;
  });
  try {
    return await fn(alias);
  } finally {
    await sql.exec(`DETACH ${quoteIdent(alias)}`).catch(() => {});
  }
}

/** A field croft kept in a version's sidecar (annotateVersion), or undefined. */
export function versionNote(stateDir: string, path: string, key: string): unknown {
  if (isLakeVersion({ path })) return lakeNote(stateDir, path, key);
  try {
    return (JSON.parse(readFileSync(path.replace(/\.duckdb$/, ".json"), "utf8")) as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

// ---- The first 30 days ------------------------------------------------------------------------------------------------

/** A lake's: nothing is removed by age before `from`, and whether its older history goes then too (_croft.meta, D222). */
export interface LakeWait {
  from: string;
  history: boolean;
  /** The lake's folder it was started in: a lake restored into another waits again. */
  folder?: string;
}
/** <state>/trash/30-days.json: from when this machine's trash files go by age, and its lake's wait as last read. Two, since a
 *  machine that comes to the lake late has files of its own, and its own week to be told. `seen`: the clock when the files
 *  were last pruned; `told`: the end of the last wait a long gap started, whose warning named what goes at a later one
 *  (namedBy); the first wait sets none, and a clock put back clears it. `clock`: the files' wait was started for the
 *  clock, which the warning says. */
interface Waits { files?: string; seen?: string; told?: string; clock?: boolean; lake?: LakeWait }

const waitFile = (stateDir: string) => join(stateDir, TRASH_DIR, "30-days.json");

function readWaits(stateDir: string): Waits {
  try {
    const w = JSON.parse(readFileSync(waitFile(stateDir), "utf8")) as Waits;
    const time = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));
    return {
      ...(time(w.files) ? { files: w.files } : {}), ...(time(w.seen) ? { seen: w.seen } : {}), ...(time(w.told) ? { told: w.told } : {}),
      ...(w.clock === true ? { clock: true } : {}),
      ...(w.lake && time(w.lake.from) ? { lake: { from: w.lake.from, history: w.lake.history === true } } : {}),
    };
  } catch {
    return {};
  }
}

function writeWaits(stateDir: string, waits: Waits): void {
  mkdirSync(join(stateDir, TRASH_DIR), { recursive: true });
  const tmp = `${waitFile(stateDir)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(waits));
  renameSync(tmp, waitFile(stateDir));
}

/** When a wait that starts `now` ends. It starts only when something would be removed, once: not at a first look, so that
 *  what an older croft kept and is not 30 days old yet is said before it goes too. */
export const retentionEnd = (now: Date): string => new Date(now.getTime() + RETENTION_WAIT_DAYS * DAY_MS).toISOString();

/** The clock is more than the retention's days past where the files were last pruned. */
const longSince = (waits: Waits, now: Date): boolean =>
  waits.seen !== undefined && now.getTime() - Date.parse(waits.seen) > TRASH_RETENTION.days * DAY_MS;

/** The wait ends later than one started now would: the clock was put back. */
const putBack = (waits: Waits, now: Date): boolean =>
  waits.files !== undefined && Date.parse(waits.files) - now.getTime() > RETENTION_WAIT_DAYS * DAY_MS;

/** Whether a wait that has run out said this version would go: one that was old enough by the wait's end. */
const namedBy = (waits: Waits, now: Date, e: TrashEntry): boolean => waits.told !== undefined && now.getTime() >= Date.parse(waits.told)
  && Date.parse(e.trashedAt) < Date.parse(waits.told) - TRASH_RETENTION.days * DAY_MS;

/** Keep the lake's wait, as read from it, for what lists this machine's copy of the trash. */
export function setLakeRetention(stateDir: string, lake: LakeWait): void {
  writeWaits(stateDir, { ...readWaits(stateDir), lake });
}

/** What goes, and from when: what the waits that run now name, and what came into a lake from trash files. */
export interface RetentionNotice {
  from: string;
  versions: Record<string, number>;
  history: boolean;
  /** The files' wait was started for the clock: far past the last pruning, or put back. */
  clock?: true;
  /** Versions a lake took from a machine's trash files, which no wait above counts: from when they go. */
  imported?: { from: string; versions: Record<string, number> };
}

/** The warning of every command that lists or prunes the trash, while there is something to tell (retentionNotice). */
export function retentionProblem(stateDir: string, now: Date, timezone: string): Problem | null {
  const n = retentionNotice(stateDir, now);
  if (!n) return null;
  const counted = (versions: Record<string, number>) => Object.entries(versions).sort().map(([asset, k]) => `${k} ${k === 1 ? "version" : "versions"} of ${asset}`).join(", ");
  const day = (at: string) => formatInstant(at, timezone).slice(0, 10);
  const waiting = [counted(n.versions), ...(n.history ? ["the lake's history older than 30 days"] : [])].filter(Boolean).join(", and ");
  const why = n.clock
    ? `this machine's clock is more than ${TRASH_RETENTION.days} days past where croft last pruned the trash, or was put back (a clock that jumped, or a machine left that long), so it waits ${RETENTION_WAIT_DAYS} days again`
    : `0.7.0 and older also kept each table's 5 newest: the first time that removes something it waits ${RETENTION_WAIT_DAYS} days`;
  const said = [
    ...(waiting ? [`${why}, and from ${day(n.from)} it removes ${waiting}`] : []),
    ...(n.imported ? [`${counted(n.imported.versions)} came into the lake from a machine's trash files, which kept them however old: from ${day(n.imported.from)} they are removed, ${TRASH_RETENTION.days} days after they came in`] : []),
  ];
  return problem("TRASH_RETENTION_CHANGE", {
    message: `croft keeps what was deleted or replaced ${TRASH_RETENTION.days} days, however few versions there are. ${said.join(". ")}`,
    hint: "bring a version back before then with croft restore; to keep data longer, copy it into a table of your own (croft docs TRASH_RETENTION_CHANGE)",
    fix: { kind: "command", description: "list what the trash holds", command: "croft restore" },
    details: { from: n.from, versions: n.versions, history: n.history, ...(n.imported ? { imported: n.imported } : {}) },
  });
}

/**
 * What the trash says will go: how many versions of each asset, and a lake's older history, while a wait runs; and the
 * versions a lake took from trash files, as long as it holds them, since no wait ran for those. Null when neither.
 */
export function retentionNotice(stateDir: string, now: Date): RetentionNotice | null {
  const waits = readWaits(stateDir);
  const pending = (from: string | undefined): from is string => from !== undefined && now.getTime() < Date.parse(from);
  const versions: Record<string, number> = {};
  const count = (into: Record<string, number>, asset: string) => (into[asset] = (into[asset] ?? 0) + 1);
  const goesWith = (from: string, at: string) => Date.parse(at) < Date.parse(from) - TRASH_RETENTION.days * DAY_MS;
  if (pending(waits.files)) for (const e of listTrash(stateDir)) if (!isLakeVersion(e) && goesWith(waits.files, e.trashedAt)) count(versions, e.asset);
  const imported: Record<string, number> = {};
  let first = Number.POSITIVE_INFINITY;
  for (const r of mirroredRows(stateDir)) {
    // A lake's version is aged from when it came into the lake.
    if (pending(waits.lake?.from) && goesWith(waits.lake!.from, r.added_at)) count(versions, r.asset);
    // One from a trash file: it came in at another time than it was made (keepVersion writes the two alike).
    else if (r.added_at !== r.trashed_at) {
      count(imported, r.asset);
      // Never before a wait that runs.
      first = Math.min(first, Math.max(Date.parse(r.added_at) + TRASH_RETENTION.days * DAY_MS, pending(waits.lake?.from) ? Date.parse(waits.lake!.from) : 0));
    }
  }
  const history = pending(waits.lake?.from) && waits.lake!.history;
  const waiting = history || Object.keys(versions).length > 0;
  const came = Object.keys(imported).length ? { from: new Date(first).toISOString(), versions: imported } : null;
  if (!waiting && !came) return null;
  const from = (waiting ? [waits.files, waits.lake?.from].filter(pending).sort()[0] : undefined) ?? came!.from;
  return { from, versions, history, ...(waiting && waits.clock && pending(waits.files) ? { clock: true as const } : {}), ...(came ? { imported: came } : {}) };
}

/**
 * Delete expired versions (TRASH_RETENTION): those older than 30 days, once the first look's wait is over.
 * One asset's, or every asset's; never a path in `keep`. Returns what was deleted. A version is its .duckdb file,
 * its sidecar and any WAL DuckDB left next to it; an asset folder left empty goes too.
 */
export function pruneTrash(stateDir: string, o: { asset?: string; now?: Date; keep?: readonly string[] } = {}): TrashEntry[] {
  const now = o.now ?? clockNow();
  // By the waits as they were: what this look starts a wait for does not go with it.
  const pruned = expiredVersions(stateDir, { ...o, now });
  let waits = readWaits(stateDir);
  const old = olderThanDays(stateDir, now);
  const end = retentionEnd(now);
  // A clock put back proves that it was wrong: what was told by it is told again.
  if (putBack(waits, now)) waits = { ...waits, files: end, told: undefined, clock: true };
  else if (longSince(waits, now) && old.some((e) => !namedBy(waits, now, e))) waits = { ...waits, files: end, told: end, clock: true };
  else if (!waits.files && old.length) waits = { ...waits, files: end };
  // The clock is noted from when the wait is started: before that, the first wait is still to come.
  if (waits.files) writeWaits(stateDir, { ...waits, seen: now.toISOString() });
  for (const e of pruned) for (const f of [e.path, `${e.path}.wal`, e.path.replace(/\.duckdb$/, ".json")]) rmSync(f, { force: true });
  for (const asset of new Set(pruned.map((e) => e.asset))) {
    try {
      const dir = trashDir(stateDir, asset);
      if (readdirSync(dir).length === 0) rmdirSync(dir);
    } catch {
      // Gone already.
    }
  }
  return pruned;
}


/** The lake snapshots this machine's trash files pin (TrashEntry.lakeSnapshot). A version the pruning has removed, or
 *  would remove at `now`, pins nothing, so the lake lets a snapshot go with the version. */
export function pinnedSnapshots(stateDir: string, o: { now?: Date } = {}): number[] {
  const gone = new Set(expiredVersions(stateDir, o.now ? { now: o.now } : {}).map((e) => e.path));
  return [...new Set(listTrash(stateDir).flatMap((e) => (e.lakeSnapshot !== undefined && !gone.has(e.path) ? [e.lakeSnapshot] : [])))].sort((a, b) => a - b);
}

/** This machine's trash files older than the retention's days. A lake's versions are let go by its maintenance, on any
 *  machine (safety/lake-trash.ts). */
function olderThanDays(stateDir: string, now: Date, asset?: string): TrashEntry[] {
  const cutoff = now.getTime() - TRASH_RETENTION.days * DAY_MS;
  return listTrash(stateDir, asset).filter((e) => !isLakeVersion(e) && Date.parse(e.trashedAt) < cutoff);
}

/** The versions pruneTrash would remove now, without removing any: older than the retention's days and not in `keep`;
 *  none before the wait has started, or while it runs. After a long gap (the clock jumped, or the machine was left that
 *  long: either way everything looks old at once) only what a wait that has run out named; the rest waits again. */
export function expiredVersions(stateDir: string, o: { asset?: string; now?: Date; keep?: readonly string[] } = {}): TrashEntry[] {
  const now = o.now ?? clockNow();
  const waits = readWaits(stateDir);
  if (!waits.files || putBack(waits, now)) return [];
  const gap = longSince(waits, now);
  if (!gap && now.getTime() < Date.parse(waits.files)) return [];
  const keep = new Set(o.keep ?? []);
  return olderThanDays(stateDir, now, o.asset).filter((e) => !keep.has(e.path) && (!gap || namedBy(waits, now, e)));
}

/** Where the next version of an asset would go (for a confirmation's impact; the stamp is a guess). A lake keeps it itself. */
export function plannedTrashPath(stateDir: string, asset: string, o: { at?: Date; lake?: boolean } = {}): string {
  const at = o.at ?? clockNow();
  if (o.lake) return versionPath(asset, trashStamp(at));
  return join(trashDir(stateDir, asset), `${trashStamp(at)}.duckdb`);
}

/**
 * Whether `croft delete` removed the asset's whole table and nothing has built it since: the latest step that ran
 * (a step skipped for a hold did not) is the delete's, reason "deleted", and its catalog mirror entry is gone
 * (cli/commands/delete.ts). Such an asset is held from the scheduler until a person acts, and status, describe and
 * the hold say so: `croft restore <asset>` brings it back, and only `croft run <asset>` by hand builds it again from
 * scratch. Reads runs.sqlite only (no DuckDB), so the tick can ask.
 */
export function deletedByCroft(runs: Pick<RunsDb, "sqlite" | "catalogGet">, asset: string): boolean {
  const ran = runs.sqlite.query(`SELECT reason FROM steps WHERE asset = ? AND attempt >= 1 AND status <> 'skipped'
    ORDER BY started_at DESC, attempt DESC LIMIT 1`).get(asset) as { reason: string | null } | null;
  return ran?.reason === "deleted" && runs.catalogGet(asset) === null;
}

/** The delete that removed `asset`'s table kept no copy (croft delete --no-undo), so there is nothing to bring back. Read
 *  from the run's own arguments, which go with the run to a lake's other machines (D216). Only meant where
 *  deletedByCroft says yes. */
export function keptNoCopy(runs: Pick<RunsDb, "sqlite">, asset: string): boolean {
  const ran = runs.sqlite.query(`SELECT r.argv FROM steps s JOIN runs r ON r.id = s.run_id
    WHERE s.asset = ? AND s.attempt >= 1 AND s.status <> 'skipped' ORDER BY s.started_at DESC, s.attempt DESC LIMIT 1`)
    .get(asset) as { argv: string | null } | null;
  return ran?.argv?.includes(`"--no-undo"`) === true;
}

/** Remove every version of `asset` kept in files on this machine; how many there were (croft delete --no-undo). */
export function removeTrashFiles(stateDir: string, asset: string): number {
  const n = listTrash(stateDir, asset).filter((v) => !isLakeVersion(v)).length;
  rmSync(trashDir(stateDir, asset), { recursive: true, force: true });
  return n;
}

/** INTERNAL_ERROR when the trash could not be written: the destructive change must not go ahead. */
export function trashFailed(asset: string, e: unknown): CroftError {
  // The lake would not give the rows (D220: a file of it is gone, cut short or refused): that is what to say, not that the trash failed.
  if (e instanceof CroftError && e.code.startsWith("LAKE_")) return e;
  return new CroftError("INTERNAL_ERROR", {
    asset,
    message: `could not move ${asset} to the trash: ${(e as Error)?.message ?? String(e)}`,
    hint: "nothing was changed; check free disk space and that .croft/ is writable, then run again",
    effect: "nothing was changed",
  });
}
