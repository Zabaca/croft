// The trash of a lake (DESIGN.md D221). A version is not a copy: it is a row of _croft.trash, written by the destructive
// change's own transaction, that names the snapshot the table was in before it. So there is no undo without its change
// and no change without its undo, and any machine can restore. Maintenance reads the rows and keeps their snapshots
// (db/lake-maintenance.ts). A file warehouse keeps trash files (safety/trash.ts), and those a machine still has when its
// project is a lake's are imported into the lake (importLocalTrash), as tables of the schema _croft_trash.
//
// The first version that pins a snapshot stamps the lake's format (db/state.ts LAKE_TRASH_FORMAT): an older croft cannot
// see these pins, its maintenance would expire what they keep, and so it must not open the lake at all.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { CroftError } from "../core/errors.ts";
import { now as clockNow } from "../core/time.ts";
import type { Sql } from "../core/types.ts";
import { ASSET_TABLES, assetColumn, bookkeepingOf, foldSql, stateObjects } from "../db/bookkeeping.ts";
import { TX_VARIABLE } from "../db/lake.ts";
import { ageBasedExpiryOptions } from "../db/lake-maintenance.ts";
import { LAKE_ALIAS } from "../db/modes.ts";
import { CROFT_VERSION, ensureState, LAKE_TRASH_FORMAT, lakeStamp } from "../db/state.ts";
import { quoteIdent, quoteLiteral, readTableSchema } from "../load/evolve.ts";
import { LAST_GOOD_KEY } from "../run/last-good.ts";
import { isLakeVersion, type LakeTrashRow, versionId, versionPath } from "./lake-trash-mirror.ts";
import { TRASH_RETENTION, type TrashEntry } from "./trash.ts";

const TABLE = "trash";
/** The schema of the tables imported trash files went into. */
const KEPT_SCHEMA = "_croft_trash";
const COLUMNS = `id VARCHAR, asset VARCHAR, source VARCHAR, trashed_at VARCHAR, reason VARCHAR, run_id VARCHAR, kind VARCHAR, where_sql VARCHAR,
  "rows" BIGINT, version BIGINT, tag VARCHAR, kept VARCHAR, applied BOOLEAN, added_at VARCHAR, croft_version VARCHAR, host VARCHAR, note VARCHAR`;

async function hasTrashTable(sql: Sql): Promise<boolean> {
  return (await stateObjects(sql)).has(TABLE);
}

/** Every version the lake records, newest first. */
export async function readLakeTrash(sql: Sql): Promise<LakeTrashRow[]> {
  if (!(await hasTrashTable(sql))) return [];
  const rows = await sql.all<LakeTrashRow & { rows: number | bigint; version: number | bigint | null }>(
    `SELECT * FROM _croft.${TABLE} ORDER BY trashed_at DESC, id DESC`);
  return rows.map((r) => ({ ...r, rows: Number(r.rows), version: r.version === null ? null : Number(r.version) }));
}

/** The snapshot the change of a "rows" version committed: the one whose commit carries its transaction's tag. */
async function committedBy(sql: Sql, tag: string | null): Promise<number | null> {
  if (!tag) return null;
  const [s] = await sql.all<{ id: number | bigint }>(`SELECT snapshot_id AS id FROM ducklake_snapshots('${LAKE_ALIAS}') WHERE commit_message = $1`, [tag]);
  return s ? Number(s.id) : null;
}

/**
 * The versions retention lets go: past its days, with its number of newer versions of the same asset. An imported
 * version's days are counted from the import, so what one machine still kept is not let go the day it joins the others'.
 */
export function expiredRows(rows: readonly LakeTrashRow[], now: Date): LakeTrashRow[] {
  const cutoff = now.getTime() - TRASH_RETENTION.days * 86_400_000;
  const seen = new Map<string, number>();
  return [...rows].sort((a, b) => (a.trashed_at < b.trashed_at ? 1 : a.trashed_at > b.trashed_at ? -1 : 0)).filter((r) => {
    const nth = seen.get(r.asset) ?? 0;
    seen.set(r.asset, nth + 1);
    return nth >= TRASH_RETENTION.versions && Date.parse(r.added_at) < cutoff;
  });
}

/** The snapshots the lake's versions need, those retention lets go not counted. */
export async function lakeTrashPins(sql: Sql, now: Date): Promise<number[]> {
  const rows = await readLakeTrash(sql);
  const gone = new Set(expiredRows(rows, now).map((r) => r.id));
  const pins = new Set<number>();
  for (const r of rows) {
    if (gone.has(r.id) || r.version === null) continue;
    pins.add(r.version);
    const after = r.kind === "rows" ? await committedBy(sql, r.tag) : null;
    if (after !== null) pins.add(after);
  }
  return [...pins].sort((a, b) => a - b);
}

/** Maintenance's part: forget the versions retention lets go, and the tables of those that were imported. */
export async function pruneLakeTrash(sql: Sql, now: Date): Promise<number> {
  const gone = expiredRows(await readLakeTrash(sql), now);
  for (const r of gone) {
    await sql.exec(`DELETE FROM _croft.${TABLE} WHERE id = $1`, [r.id]);
    if (r.kept) for (const t of await keptTables(sql, r.kept)) await sql.exec(`DROP TABLE IF EXISTS ${KEPT_SCHEMA}.${quoteIdent(t)}`);
  }
  return gone.length;
}

/** The tables of one imported version: the rows (`kept`), and one `kept__<name>` for each table of croft's state. */
async function keptTables(sql: Sql, kept: string): Promise<string[]> {
  const rows = await sql.all<{ t: string }>(
    `SELECT table_name AS t FROM duckdb_tables() WHERE database_name = current_database() AND schema_name = '${KEPT_SCHEMA}' AND (table_name = $1 OR starts_with(table_name, $2))`,
    [kept, `${kept}__`]);
  return rows.map((r) => r.t);
}

// ---- Keeping a version -----------------------------------------------------------------------------------------------

export interface Keep {
  asset: string;
  reason: string;
  runId?: string;
  where?: string;
  now?: Date;
  /** What a restore needs that the lake's tables do not hold (the asset's catalog entry). */
  note?: Record<string, unknown>;
}

/** Versions asked for, which keepVersion writes. */
const asked = new WeakMap<TrashEntry, Keep>();

/** The predicate on lines of its own, so a trailing `--` comment in it ends there. */
export const whereClause = (where: string | undefined): string => (where === undefined ? "" : ` WHERE (\n${where}\n)`);

const rowsIn = async (sql: Sql, asset: string, where: string | undefined): Promise<number> =>
  Number((await sql.all<{ n: number | bigint }>(`SELECT count(*) AS n FROM main.${quoteIdent(asset)}${whereClause(where)}`))[0]?.n ?? 0);

/** Another tool's age-based expiry ignores what the trash keeps, so a change that needs its undo does not go ahead. */
async function refuseAgeExpiry(sql: Sql, asset: string): Promise<void> {
  const set = await ageBasedExpiryOptions(sql);
  if (!set.length) return;
  throw new CroftError("LAKE_EXPIRY_OPTION", {
    asset,
    message: `the lake has an age-based expiry set by another tool (${set.map((o) => `${o.name} = ${o.value}`).join(", ")}): another tool could expire by it what the undo of this change of ${asset} is made from`,
    hint: "ask the user whether the setting can be removed, and see what else to tell them (croft docs LAKE_EXPIRY_OPTION)",
    fix: { kind: "manual", description: "ask the user: remove the lake's expire_older_than option", requiresHuman: true },
    effect: "nothing was changed",
    details: { options: set.map((o) => ({ name: o.name, value: o.value })) },
  });
}

/** A version of an asset's table, to be written by the transaction that changes it (keepVersion). Null: no table. */
export async function askVersion(sql: Sql, k: Keep): Promise<TrashEntry | null> {
  if (!(await readTableSchema(sql, k.asset))) return null;
  await refuseAgeExpiry(sql, k.asset);
  const at = k.now ?? clockNow();
  const id = `${at.toISOString().replace(/[-:]/g, "")}-${crypto.randomUUID().slice(0, 8)}`;
  const entry: TrashEntry = {
    asset: k.asset, path: versionPath(k.asset, id), trashedAt: at.toISOString(), reason: k.reason, runId: k.runId ?? null,
    rows: await rowsIn(sql, k.asset, k.where), bytes: 0, croftVersion: CROFT_VERSION,
    kind: k.where === undefined ? "table" : "rows", where: k.where ?? null,
  };
  asked.set(entry, k);
  return entry;
}

async function ensureTrashTable(tx: Sql): Promise<void> {
  if (await hasTrashTable(tx)) return;
  await ensureState(tx);
  await tx.exec(`CREATE TABLE IF NOT EXISTS _croft.${TABLE} (${COLUMNS})`);
}

async function addRow(tx: Sql, r: LakeTrashRow): Promise<void> {
  await tx.exec(`INSERT INTO _croft.${TABLE} VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`, [
    r.id, r.asset, r.source, r.trashed_at, r.reason, r.run_id, r.kind, r.where_sql, r.rows, r.version, r.tag, r.kept, r.applied, r.added_at,
    r.croft_version, r.host, r.note,
  ]);
}

/**
 * Write the version, in the transaction that changes the table and before it does: the lake as that transaction found it
 * holds every row the change takes. Its DDL comes before the transaction's rows. Once, however often it is asked; nothing
 * for a trash file's entry.
 */
export async function keepVersion(tx: Sql, entry: TrashEntry | null): Promise<void> {
  const k = entry && asked.get(entry);
  if (!k || !entry) return;
  const id = versionId(entry.path);
  if ((await hasTrashTable(tx)) && (await tx.all(`SELECT 1 FROM _croft.${TABLE} WHERE id = $1`, [id])).length) return;
  const [before] = await tx.all<{ id: number | bigint }>(`SELECT id FROM ${LAKE_ALIAS}.current_snapshot()`);
  const [tag] = await tx.all<{ t: string | null }>(`SELECT getvariable('${TX_VARIABLE}') AS t`);
  await ensureTrashTable(tx);
  if ((await lakeStamp(tx)) !== LAKE_TRASH_FORMAT) {
    await tx.exec(`COMMENT ON TABLE _croft.meta IS 'croft format ${LAKE_TRASH_FORMAT}'`);
    await (await bookkeepingOf(tx)).upsert("meta", { key: "$1", value: "$2" }, ["format_version", String(LAKE_TRASH_FORMAT)]);
  }
  entry.rows = await rowsIn(tx, k.asset, k.where);
  await addRow(tx, {
    id, asset: k.asset, source: k.asset, trashed_at: entry.trashedAt, reason: k.reason, run_id: k.runId ?? null, kind: entry.kind!, where_sql: k.where ?? null,
    rows: entry.rows, version: Number(before!.id), tag: tag?.t ?? null, kept: null, applied: true, added_at: entry.trashedAt,
    croft_version: CROFT_VERSION, host: hostname(), note: k.note ? JSON.stringify(k.note) : null,
  });
}

// ---- Renames ---------------------------------------------------------------------------------------------------------

/** A lake's versions a rename moved: the renamed asset's, and an earlier asset's of the new name. */
export interface RenamedTrash { versions: number; earlier: { name: string; versions: number } | null }

/**
 * A rename, in the transaction that renames the table: its versions go by the new name, and those of an earlier asset of
 * that name (one deleted before) move out of the way, to `<to>_earlier` or `earlier`, as the files of a file warehouse's
 * trash do (project/rename.ts). `taken`: whether a name has an asset or a table.
 */
export async function renameLakeTrash(tx: Sql, from: string, to: string, o: { earlier?: string; taken: (name: string) => Promise<boolean> }): Promise<RenamedTrash> {
  const rows = await readLakeTrash(tx);
  let earlier: RenamedTrash["earlier"] = null;
  const kept = rows.filter((r) => r.asset === to).length;
  if (kept) {
    const used = new Set(rows.map((r) => r.asset));
    let name = o.earlier;
    for (let k = 1; name === undefined; k++) {
      const next = k === 1 ? `${to}_earlier` : `${to}_earlier_${k}`;
      if (!used.has(next) && !(await o.taken(next))) name = next;
    }
    await tx.exec(`UPDATE _croft.${TABLE} SET asset = $2 WHERE asset = $1`, [to, name]);
    earlier = { name, versions: kept };
  }
  const moved = rows.filter((r) => r.asset === from).length;
  if (moved) await tx.exec(`UPDATE _croft.${TABLE} SET asset = $2 WHERE asset = $1`, [from, to]);
  return { versions: moved, earlier };
}

// ---- Reading a version back -------------------------------------------------------------------------------------------

/**
 * A lake's version as a database laid out as a trash file is (safety/trash.ts), so that restore reads either the same
 * way: views over the lake, made in the empty database attached as `alias`, with nothing copied. False when the lake no
 * longer records the version.
 */
export async function viewVersion(sql: Sql, entry: TrashEntry, alias: string): Promise<boolean> {
  const row = (await readLakeTrash(sql)).find((r) => r.id === versionId(entry.path));
  if (!row) return false;
  const asset = row.asset;
  // Gone only when something other than croft expired it: said as that, not as the lake's own error.
  if (row.version !== null && !(await sql.all(`SELECT 1 FROM ducklake_snapshots('${LAKE_ALIAS}') WHERE snapshot_id = $1`, [row.version])).length) throw snapshotGone(entry);
  const db = quoteIdent(alias);
  await sql.exec(`CREATE SCHEMA ${db}._croft`);
  const view = (name: string, select: string) => sql.exec(`CREATE VIEW ${db}.${name} AS ${select}`);
  /** croft's rows of the table as it was, under the name it has now. */
  const state = (table: (typeof ASSET_TABLES)[number], from: string) =>
    view(`_croft.${table}`, `SELECT * REPLACE (${quoteLiteral(asset)} AS ${assetColumn(table)}) FROM (${from}) WHERE ${assetColumn(table)} = ${quoteLiteral(row.source)}`);
  if (row.kept !== null) {
    for (const t of await keptTables(sql, row.kept)) {
      const from = `SELECT * FROM ${LAKE_ALIAS}.${KEPT_SCHEMA}.${quoteIdent(t)}`;
      const name = t.slice(row.kept.length + 2);
      const table = ASSET_TABLES.find((x) => x === name);
      if (t === row.kept) await view(`main.${quoteIdent(asset)}`, from);
      else if (table) await state(table, from);
      else await view(`_croft.${quoteIdent(name)}`, from);
    }
    return true;
  }
  const after = row.kind === "rows" ? await committedBy(sql, row.tag) : null;
  if (row.kind === "rows" && after === null) throw snapshotGone(entry);
  // The lake knows the table, at that snapshot, by the name it had then.
  await view(`main.${quoteIdent(asset)}`, after === null ? `SELECT * FROM ${LAKE_ALIAS}.main.${quoteIdent(row.source)} AT (VERSION => ${row.version})`
    : `SELECT * FROM ducklake_table_deletions('${LAKE_ALIAS}', 'main', ${quoteLiteral(row.source)}, ${after}, ${after})`);
  const have = await stateObjects(sql);
  for (const table of ASSET_TABLES) {
    if (have.has(table)) await state(table, foldSql(table, `${LAKE_ALIAS}._croft.${table}_log AT (VERSION => ${row.version})`));
  }
  await view("_croft.meta", `SELECT key, value FROM ${LAKE_ALIAS}._croft.meta AT (VERSION => ${row.version}) WHERE key = ${quoteLiteral(`${LAST_GOOD_KEY}${row.source}`)}`);
  const text = (v: string | null) => (v === null ? "NULL::VARCHAR" : `${quoteLiteral(v)}::VARCHAR`);
  await view("_croft.trash", `SELECT ${text(asset)} AS asset, ${text(row.reason)} AS reason, ${text(row.run_id)} AS run_id, ${text(row.trashed_at)}::TIMESTAMPTZ AS trashed_at,
    ${text(row.croft_version)} AS croft_version, ${text(row.kind)} AS kind, ${text(row.where_sql)} AS where_sql`);
  return true;
}

const snapshotGone = (entry: TrashEntry): CroftError => new CroftError("USAGE_ERROR", {
  asset: entry.asset,
  message: `the version of ${entry.asset} from ${entry.trashedAt} can no longer be read: the lake no longer has its snapshot (something other than croft expired it)`,
  hint: "pick another version: croft restore lists them",
  effect: "nothing was changed",
  fix: { kind: "command", description: "list the trash", command: "croft restore" },
  details: { path: entry.path },
});

// ---- Trash files of a machine -----------------------------------------------------------------------------------------

/**
 * Move a machine's trash files into the lake, one in a transaction: the rows and croft's state of each go into tables of
 * _croft_trash with the version that names them. A file is removed only when the lake has been read back and holds as many
 * rows as it does; run again, or after being cut off anywhere, it takes up what is left. These versions pin nothing, so
 * they do not change the lake's format.
 *
 * Runs outside a transaction (ATTACH): the caller's write holds the lake. A file that cannot be read, or whose columns a
 * lake cannot keep, stays where it is. Returns how many were imported.
 */
export async function importLocalTrash(sql: Sql, files: readonly TrashEntry[],
  o: { now?: Date; unfit: (columns: readonly { name: string; type: string }[]) => boolean }): Promise<number> {
  let imported = 0;
  for (const v of files) {
    if (isLakeVersion(v) || !existsSync(v.path)) continue;
    const meta = v.path.replace(/\.duckdb$/, ".json");
    const stamp = v.path.slice(v.path.lastIndexOf("/") + 1).replace(/\.duckdb$/, "");
    const id = `${stamp}-${createHash("sha256").update(`${hostname()}\n${v.path}`).digest("hex").slice(0, 8)}`;
    const kept = `kept_${id.replace(/[^A-Za-z0-9]/g, "_")}`;
    const alias = quoteIdent("croft_import");
    try {
      await sql.exec(`ATTACH ${quoteLiteral(v.path)} AS ${alias} (READ_ONLY)`);
    } catch {
      continue;
    }
    try {
      const columns = await readTableSchema(sql, v.asset, "croft_import");
      if (!columns || o.unfit(columns)) continue;
      const tables = (await sql.all<{ t: string }>(`SELECT table_name AS t FROM duckdb_tables() WHERE database_name = 'croft_import' AND schema_name = '_croft'`)).map((r) => r.t);
      const parts = [{ from: `${alias}.main.${quoteIdent(v.asset)}`, to: kept }, ...tables.map((t) => ({ from: `${alias}._croft.${quoteIdent(t)}`, to: `${kept}__${t}` }))];
      const counted = async (ref: string) => Number((await sql.all<{ n: number | bigint }>(`SELECT count(*) AS n FROM ${ref}`))[0]!.n);
      const there = async () => (await hasTrashTable(sql)) && (await sql.all(`SELECT 1 FROM _croft.${TABLE} WHERE id = $1`, [id])).length > 0;
      if (!(await there())) {
        await sql.exec("BEGIN TRANSACTION");
        try {
          await ensureTrashTable(sql);
          await sql.exec(`CREATE SCHEMA IF NOT EXISTS ${KEPT_SCHEMA}`);
          for (const p of parts) await sql.exec(`CREATE TABLE ${KEPT_SCHEMA}.${quoteIdent(p.to)} AS SELECT * FROM ${p.from}`);
          let note: string | null = null;
          try {
            note = JSON.stringify(JSON.parse(readFileSync(meta, "utf8")));
          } catch {
            // No sidecar: the file says what it is.
          }
          await addRow(sql, {
            id, asset: v.asset, source: v.asset, trashed_at: v.trashedAt, reason: v.reason, run_id: v.runId, kind: v.kind ?? "table", where_sql: v.where ?? null,
            rows: v.rows, version: null, tag: null, kept, applied: v.applied !== false, added_at: (o.now ?? clockNow()).toISOString(),
            croft_version: v.croftVersion, host: hostname(), note,
          });
          await sql.exec("COMMIT");
          imported++;
        } catch (e) {
          await sql.exec("ROLLBACK").catch(() => {});
          throw e;
        }
      }
      // Read back before the file goes.
      let whole = await there();
      for (const p of parts) whole &&= (await counted(`${KEPT_SCHEMA}.${quoteIdent(p.to)}`)) === (await counted(p.from));
      if (!whole) continue;
    } finally {
      await sql.exec(`DETACH ${alias}`).catch(() => {});
    }
    rmSync(meta, { force: true });
    rmSync(v.path, { force: true });
  }
  return imported;
}
