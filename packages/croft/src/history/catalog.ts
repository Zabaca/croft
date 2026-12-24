// The catalog mirror: a copy of each asset's _croft state kept in runs.sqlite, so `status`, `context` and
// `validate` never wait on the DuckDB lock (DESIGN.md §5 "How commands behave while a run is writing").
// The run engine writes an entry after every committed step; readers treat DuckDB as the source of truth
// when they can open it, and the mirror otherwise. `source` records where the entry came from.
import type { CursorType, Sql } from "../core/types.ts";
import { hasState } from "../db/state.ts";
import { readTableSchema } from "../load/evolve.ts";
import { normalizeType } from "../load/types.ts";
import { isoMicros, readStoredColumns } from "../safety/guards.ts";
import type { RunsDb } from "./runs-db.ts";

export interface CatalogColumn {
  name: string;
  type: string;
  sourceName: string | null;
  pinned: boolean;
  pending: boolean;
  format: string | null;
  /** Keys seen inside a JSON column (for `describe` and the bind check), capped at 50. */
  jsonKeys?: string[];
}

/**
 * What a transform has seen of one input: its _croft.inputs row (DESIGN.md §5 "Versions, staleness and
 * atomicity", §3e "Positions never skip rows"). Instants are ISO-8601 UTC with microseconds.
 *
 * - `seenLoadedAt` and `seenKey` are newRows()'s composite position: every input row stamped before
 *   seenLoadedAt was processed, and so were the rows stamped exactly seenLoadedAt whose key is at most
 *   seenKey (all of them when seenKey is null). SQL steps and full-refresh transforms, which read inputs in
 *   full, record the input's last_loaded_at and no key.
 * - `inputLastLoadedAt` is what staleness compares with: the input's last_loaded_at when the transform last
 *   read all of it (the snapshot a TS step finished, the input an SQL step read in its transaction). It is
 *   null while that has not happened, e.g. after an incremental transform committed part of a snapshot. So
 *   an input with rows makes the transform stale (input_changed) when it has no entry here, or its
 *   inputLastLoadedAt is null or older than the input's lastLoadedAt. It is not `describe`'s field of the same
 *   name, which shows the input's current last_loaded_at.
 */
export interface InputSeen {
  seenLoadedAt: string | null;
  /** JSON: the key of the last input row processed at seenLoadedAt, in the shape the TS step wrote it. */
  seenKey: unknown;
  inputLastLoadedAt: string | null;
}

export interface CatalogAsset {
  asset: string;
  kind: "ingest" | "sql" | "ts";
  /** Behavior in plain words, e.g. "updates rows by id; fetches updated_at newer than …". */
  behavior: string;
  write: "replace" | "append" | "merge";
  key: string[];
  rows: number;
  columns: CatalogColumn[];
  cursor: { field: string; value: string | null; type: CursorType | null; unit: "s" | "ms" | null } | null;
  /** ISO-8601 UTC with microseconds, from _croft.assets. */
  lastLoadedAt: string | null;
  lastReplacedAt: string | null;
  lastRunId: string | null;
  codeHash: string | null;
  /** Incremental file ingests: files whose rows are kept although the file is gone. */
  filesGone?: string[];
  /** Transforms: what the asset has seen of each input, by input name (_croft.inputs); absent when it has
   *  recorded nothing yet. */
  inputsSeen?: Record<string, InputSeen>;
  /** Transforms: the assets it reads (PlannedStep.inputs), from the definition. */
  reads?: string[];
  /** Lake projects: what only the lake's own record says, on an entry filled from it (history/lake-mirror.ts). The next
   *  write of the asset here replaces the entry, and this with it. */
  lake?: LakeRecord;
}

/**
 * What a `_croft.assets` row holds and the rest of an entry does not. A machine that never ran the asset knows no
 * cursor field (only the definition names it), so its entry has `cursor: null` and the saved position is here
 * (cursorState()).
 */
export interface LakeRecord {
  /** Hash of the write mode, key and cursor field the rows were written with (run/plan.ts pendingBehavior). */
  behaviorHash: string | null;
  cursorValue: string | null;
  cursorType: CursorType | null;
  cursorUnit: "s" | "ms" | null;
  /** When a write last recorded the asset (_croft.assets.updated_at), on whichever machine. */
  writtenAt: string | null;
  /** The rows this table holds were last changed by a write this machine's run history does not have. */
  elsewhere?: true;
  /** The run whose write the table holds, when the last change was a write: a run the history may have (D216). */
  writer?: string;
  /** Writes newer than what a reader of this table has processed, for the dry run's count of pending rows. Absent
   *  when no reader is behind: the run history is then enough. */
  writes?: { at: string; rows: number }[];
}

/** The saved cursor position of an entry, whether or not the cursor field is known here. */
export function cursorState(e: CatalogAsset | null): { value: string | null; type: CursorType | null; unit: "s" | "ms" | null } | null {
  return e?.cursor ?? (e?.lake ? { value: e.lake.cursorValue, type: e.lake.cursorType, unit: e.lake.cursorUnit } : null);
}

export type CatalogSource = "run" | "preview" | "pins";

export function putCatalog(db: RunsDb, entry: CatalogAsset, source: CatalogSource = "run"): void {
  db.catalogPut(entry.asset, entry, source);
}

export function getCatalog(db: RunsDb, asset: string): CatalogAsset | null {
  return db.catalogGet<CatalogAsset>(asset)?.value ?? null;
}

export function allCatalog(db: RunsDb): CatalogAsset[] {
  return db.catalogAll<CatalogAsset>().map((e) => e.value);
}

/** What an entry needs besides the warehouse: the asset definition's side (or a previous entry's). */
export interface CatalogBase {
  asset: string;
  kind?: CatalogAsset["kind"];
  /** Behavior in plain words. */
  behavior: string;
  /** Default: _croft.assets.write_mode and key_columns. */
  write?: CatalogAsset["write"];
  key?: string[];
  /** The cursor field (the definition names it; _croft.assets does not), or null for no cursor. */
  cursorField: string | null;
  unit?: "s" | "ms" | null;
  codeHash?: string | null;
  lastRunId: string | null;
  /** Keys seen per JSON column. */
  jsonKeys?: Record<string, string[]>;
  filesGone?: string[];
  /** Transforms: the assets it reads. */
  reads?: string[];
}

/** The columns of a `_croft.assets` row that an entry is made of. */
const ASSET_COLUMNS = `name, kind, write_mode, key_columns, cursor_value, cursor_type, cursor_unit, epoch_us(last_loaded_at) AS ll,
  epoch_us(last_replaced_at) AS lr, epoch_us(updated_at) AS up, row_count, code_hash, behavior_hash`;
type AssetRow = Record<string, unknown>;
type StoredFacts = { name: string; source_name: string | null; pinned: boolean | null; pending: boolean | null; format: string | null };

const instant = (v: unknown): string | null => (v === null || v === undefined ? null : isoMicros(BigInt(v as number | bigint)));

/** An entry from what was read of one asset: its `_croft.assets` row, its real columns with _croft.columns' record of
 *  them, what it has seen of its inputs, and `b` for what only the definition knows. */
function entryOf(a: AssetRow, real: readonly { name: string; type: string }[], stored: readonly StoredFacts[], seen: Record<string, InputSeen>,
  b: CatalogBase): CatalogAsset {
  const columns: CatalogColumn[] = real.map((c) => {
    const s = stored.find((x) => x.name.toLowerCase() === c.name.toLowerCase());
    const col: CatalogColumn = {
      name: c.name, type: c.type, sourceName: s?.source_name ?? null, pinned: s?.pinned === true, pending: s?.pending === true,
      format: s?.format ?? null,
    };
    const keys = b.jsonKeys?.[c.name];
    if (keys) col.jsonKeys = keys;
    return col;
  });
  const kinds = ["ingest", "sql", "ts"] as const;
  const writes = ["replace", "append", "merge"] as const;
  const kind = b.kind ?? kinds.find((k) => k === a.kind) ?? "ingest";
  const write = b.write ?? writes.find((w) => w === a.write_mode) ?? "replace";
  const key = b.key ?? (Array.isArray(a.key_columns) ? a.key_columns.map(String) : []);
  const entry: CatalogAsset = {
    asset: b.asset, kind, behavior: b.behavior, write, key,
    rows: Number(a.row_count ?? 0), columns,
    cursor: b.cursorField !== null
      ? {
        field: b.cursorField, value: (a.cursor_value as string | null) ?? null, type: (a.cursor_type as CursorType | null) ?? null,
        unit: (a.cursor_unit as "s" | "ms" | null) ?? b.unit ?? null,
      }
      : null,
    lastLoadedAt: instant(a.ll), lastReplacedAt: instant(a.lr), lastRunId: b.lastRunId, codeHash: (a.code_hash as string | null) ?? b.codeHash ?? null,
  };
  if (b.filesGone?.length) entry.filesGone = b.filesGone;
  if (Object.keys(seen).length) entry.inputsSeen = seen;
  if (b.reads) entry.reads = [...b.reads];
  return entry;
}

/**
 * An asset's catalog entry as the warehouse has it: _croft.assets (rows, cursor, load times), the real columns
 * with _croft.columns' record of them, _croft.inputs (inputsSeen), and `base` for what only the definition
 * knows. null when croft has no record of the asset. Read-only; inside a write transaction it sees what is
 * about to commit.
 */
export async function readCatalogEntry(sql: Sql, b: CatalogBase): Promise<CatalogAsset | null> {
  if (!(await hasState(sql))) return null;
  const [a] = await sql.all<AssetRow>(`SELECT ${ASSET_COLUMNS} FROM _croft.assets WHERE name = $1`, [b.asset]);
  if (!a) return null;
  const stored = await readStoredColumns(sql, b.asset);
  const real = (await readTableSchema(sql, b.asset)) ?? [];
  return entryOf(a, real, stored, await readInputsSeen(sql, b.asset), b);
}

/**
 * Every asset the lake records, each as an entry with its LakeRecord. A lake is a network away, so this is a fixed
 * number of statements whatever the number of assets: the three bookkeeping tables whole, and the columns from the
 * catalog the connection already holds. What only a definition or a run knows is left empty (behavior, the cursor
 * field, JSON keys, gone files, the run id); history/lake-mirror.ts keeps what the mirror had of it.
 *
 * Only `_croft` tables and the catalog are read, never an asset's rows, so the bucket is not needed.
 */
export async function readLakeEntries(sql: Sql): Promise<CatalogAsset[]> {
  if (!(await hasState(sql))) return [];
  const assets = await sql.all<AssetRow>(`SELECT ${ASSET_COLUMNS} FROM _croft.assets ORDER BY name`);
  if (assets.length === 0) return [];
  const stored = new Map<string, StoredFacts[]>();
  for (const c of await sql.all<StoredFacts & { asset: string }>(
    `SELECT asset, name, source_name, format, pinned, pending FROM _croft.columns ORDER BY asset, added_at, name`)) {
    group(stored, c.asset, c);
  }
  const real = new Map<string, { name: string; type: string }[]>();
  for (const c of await sql.all<{ t: string; name: string; type: string }>(
    `SELECT table_name AS t, column_name AS name, data_type AS type FROM duckdb_columns()
     WHERE database_name = current_database() AND schema_name = 'main' ORDER BY table_name, column_index`)) {
    group(real, c.t, { name: c.name, type: normalizeType(c.type) });
  }
  const seen = new Map<string, Record<string, InputSeen>>();
  for (const r of await sql.all<InputRow & { asset: string }>(
    `SELECT asset, ${inputColumns("epoch_us(input_last_loaded_at)")} FROM _croft.inputs ORDER BY asset, input`)) {
    const of = seen.get(r.asset) ?? {};
    of[r.input] = seenOf(r);
    seen.set(r.asset, of);
  }
  const writers = new Map((await sql.all<{ asset: string; run_id: string }>(
    `SELECT w.asset, w.run_id FROM _croft.writes w JOIN _croft.assets a ON a.name = w.asset AND a.last_loaded_at = w.loaded_at
     WHERE w.run_id IS NOT NULL AND (a.last_replaced_at IS NULL OR a.last_replaced_at <= a.last_loaded_at)`)).map((r) => [r.asset, r.run_id]));
  return assets.map((a) => {
    const name = String(a.name);
    const inputs = seen.get(name) ?? {};
    const entry = entryOf(a, real.get(name) ?? [], stored.get(name) ?? [], inputs,
      { asset: name, behavior: "", cursorField: null, lastRunId: null });
    // An SQL asset drops the position of an input it stopped reading (run/sql.ts), so its positions are what it
    // reads. A TS transform declares its inputs, so its definition says.
    if (entry.kind === "sql" && Object.keys(inputs).length) entry.reads = Object.keys(inputs);
    entry.lake = {
      behaviorHash: (a.behavior_hash as string | null) ?? null, cursorValue: (a.cursor_value as string | null) ?? null,
      cursorType: (a.cursor_type as CursorType | null) ?? null, cursorUnit: (a.cursor_unit as "s" | "ms" | null) ?? null,
      writtenAt: instant(a.up),
    };
    const writer = writers.get(name);
    if (writer !== undefined) entry.lake.writer = writer;
    return entry;
  });
}

/** The writes to `assets` stamped after `after` (ISO-8601), oldest first, by asset: how many rows each added or
 *  updated. */
export async function readLakeWrites(sql: Sql, assets: readonly string[], after: string): Promise<Map<string, { at: string; rows: number }[]>> {
  const out = new Map<string, { at: string; rows: number }[]>();
  for (const r of await sql.all<{ asset: string; at: number | bigint; n: number | bigint }>(
    `SELECT asset, epoch_us(loaded_at) AS at, coalesce(added, 0) + coalesce(updated, 0) AS n FROM _croft.writes
     WHERE loaded_at > $1::TIMESTAMPTZ AND asset IN (${assets.map((_, i) => `$${i + 2}`).join(", ")}) ORDER BY loaded_at`,
    [after, ...assets])) {
    group(out, r.asset, { at: instant(r.at)!, rows: Number(r.n) });
  }
  return out;
}

function group<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

type InputRow = { input: string; s: number | bigint | null; k: unknown; l: number | bigint | null };
const inputColumns = (last: string) => `input, epoch_us(seen_loaded_at) AS s, seen_key AS k, ${last} AS l`;
const seenOf = (r: InputRow): InputSeen => ({ seenLoadedAt: instant(r.s), seenKey: r.k ?? null, inputLastLoadedAt: instant(r.l) });

/** An asset's _croft.inputs rows by input. A read lease may see a format-2 database, which has no
 *  input_last_loaded_at yet (the next write adds it): those rows read as not yet read in full. */
export async function readInputsSeen(sql: Sql, asset: string): Promise<Record<string, InputSeen>> {
  const [col] = await sql.all<{ n: number | bigint }>(
    `SELECT count(*) AS n FROM duckdb_columns() WHERE database_name = current_database() AND schema_name = '_croft'
       AND table_name = 'inputs' AND column_name = 'input_last_loaded_at'`);
  const last = Number(col?.n ?? 0) > 0 ? "epoch_us(input_last_loaded_at)" : "NULL::BIGINT";
  const rows = await sql.all<InputRow>(`SELECT ${inputColumns(last)} FROM _croft.inputs WHERE asset = $1 ORDER BY input`, [asset]);
  const out: Record<string, InputSeen> = {};
  for (const r of rows) out[r.input] = seenOf(r);
  return out;
}

/** The base for refreshing an entry from the warehouse when only a previous entry knows the definition. */
export function baseFrom(prev: CatalogAsset | null, asset: string, lastRunId: string | null): CatalogBase {
  const jsonKeys: Record<string, string[]> = {};
  for (const c of prev?.columns ?? []) if (c.jsonKeys) jsonKeys[c.name] = c.jsonKeys;
  return {
    asset, behavior: prev?.behavior ?? "", cursorField: prev?.cursor?.field ?? null, unit: prev?.cursor?.unit ?? null,
    ...(prev ? { kind: prev.kind, write: prev.write, key: prev.key, codeHash: prev.codeHash } : {}),
    lastRunId, jsonKeys, ...(prev?.filesGone ? { filesGone: prev.filesGone } : {}), ...(prev?.reads ? { reads: prev.reads } : {}),
  };
}
