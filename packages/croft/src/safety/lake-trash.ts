// The trash of a lake (DESIGN.md D222). A version is data that is live in the lake, which no croft's maintenance removes,
// and a row of _croft.trash that names it, both made by the destructive change's own transaction: there is no undo without
// its change and no change without its undo, and any machine can restore. Where the change drops or replaces the table, the
// table itself is set aside (renamed `_croft_trash__<asset>__<n>`, in main: DuckDB moves no table between schemas); where
// it takes rows from the table or rewrites them, they are copied first into a table of the schema _croft_trash. croft's rows
// about the asset are copied there either way. A file warehouse keeps trash files (safety/trash.ts), and those a machine
// still has when its project is a lake's are imported into the lake (importLocalTrash).
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { CroftError } from "../core/errors.ts";
import { now as clockNow } from "../core/time.ts";
import type { Sql } from "../core/types.ts";
import { ASSET_TABLES, assetColumn, stateObjects } from "../db/bookkeeping.ts";
import { METADATA_ALIAS as M } from "../db/lake-alias.ts";
import { LAKE_ALIAS } from "../db/modes.ts";
import { CROFT_VERSION, ensureState } from "../db/state.ts";
import { quoteIdent, quoteLiteral, readTableSchema } from "../load/evolve.ts";
import { LAST_GOOD_KEY } from "../run/last-good.ts";
import { isLakeVersion, type LakeTrashRow, versionId, versionPath } from "./lake-trash-mirror.ts";
import { ASIDE_PREFIX, KEPT_SCHEMA, asideName, assetOfAside } from "./aside.ts";
import { TRASH_RETENTION, type TrashEntry } from "./trash.ts";

const TABLE = "trash";
/** The schema of the tables that hold what was copied: rows, croft's rows about an asset, imported trash files. */
const COLUMNS = `id VARCHAR, asset VARCHAR, source VARCHAR, trashed_at VARCHAR, reason VARCHAR, run_id VARCHAR, kind VARCHAR, where_sql VARCHAR,
  "rows" BIGINT, kept VARCHAR, applied BOOLEAN, added_at VARCHAR, croft_version VARCHAR, host VARCHAR, note VARCHAR`;

async function hasTrashTable(sql: Sql): Promise<boolean> {
  return (await stateObjects(sql)).has(TABLE);
}

/** Every version the lake records, newest first. */
export async function readLakeTrash(sql: Sql): Promise<LakeTrashRow[]> {
  if (!(await hasTrashTable(sql))) return [];
  const rows = await sql.all<LakeTrashRow & { rows: number | bigint }>(`SELECT * FROM _croft.${TABLE} ORDER BY trashed_at DESC, id DESC`);
  return rows.map((r) => ({ ...r, rows: Number(r.rows) }));
}

/**
 * The versions retention lets go: past its days, however few there are. An imported version's days are counted from the
 * import, so what one machine still kept is not let go the day it joins the others'.
 */
export function expiredRows(rows: readonly LakeTrashRow[], now: Date): LakeTrashRow[] {
  const cutoff = now.getTime() - TRASH_RETENTION.days * 86_400_000;
  return rows.filter((r) => Date.parse(r.added_at) < cutoff);
}

/**
 * Maintenance's part, outside a transaction: forget the versions retention lets go, and drop their tables, those set aside
 * among them. A version to a commit, so that a pass cut off leaves each one whole or gone. Then the tables no version
 * names, in a commit of their own.
 */
export async function pruneLakeTrash(sql: Sql, now: Date): Promise<number> {
  let pruned = 0;
  for (const r of expiredRows(await readLakeTrash(sql), now)) {
    await committed(sql, async () => {
      // Read again in the commit that removes it: a pass that slept since its list was read may find the version gone,
      // and its tables' names taken by one made since.
      const [there] = await sql.all<{ kept: string; added_at: string }>(`SELECT kept, added_at FROM _croft.${TABLE} WHERE id = $1`, [r.id]);
      if (there?.kept !== r.kept || there.added_at !== r.added_at) return;
      await dropVersions(sql, [r]);
      pruned++;
    });
  }
  await committed(sql, () => dropUnnamed(sql));
  return pruned;
}

/** `fn` in a transaction of its own, for a write that begins none (maintenance). */
async function committed(sql: Sql, fn: () => Promise<void>): Promise<void> {
  await sql.exec("BEGIN TRANSACTION");
  try {
    await fn();
    await sql.exec("COMMIT");
  } catch (e) {
    await sql.exec("ROLLBACK").catch(() => {});
    throw e;
  }
}

/** Remove every version of `asset`, in the transaction that deletes without keeping one (croft delete --no-undo). */
export async function dropAssetVersions(tx: Sql, asset: string): Promise<number> {
  const gone = (await readLakeTrash(tx)).filter((r) => r.asset === asset);
  await dropVersions(tx, gone);
  return gone.length;
}

async function dropVersions(sql: Sql, gone: readonly LakeTrashRow[]): Promise<void> {
  for (const r of gone) {
    await sql.exec(`DELETE FROM _croft.${TABLE} WHERE id = $1`, [r.id]);
    for (const t of await keptTables(sql, r.kept)) await sql.exec(`DROP TABLE IF EXISTS ${t.schema}.${quoteIdent(t.name)}`);
  }
}

// The names croft gives a version's tables: in main only a table set aside, in KEPT_SCHEMA its rows and, after `__`, a table
// of croft's state. An asset's name starts with a letter, so none of an asset's tables is named like these.
const SET_ASIDE = new RegExp(`^(${ASIDE_PREFIX}[a-z][a-z0-9_]*__\\d+)$`);
const KEPT = new RegExp(`^(${ASIDE_PREFIX}[a-z][a-z0-9_]*__\\d+|kept_\\d{8}T\\d{6}_\\d{3}Z(?:_\\d+)?_[0-9a-f]{8})(?:__[a-z]+(?:_[a-z]+)*)?$`);

/**
 * Drop the tables of versions that no row names: what a drop cut off between the two left. Read and dropped in one
 * transaction. A version and its tables are always one commit (keepVersion, importLocalTrash), so a table seen with no
 * row is not one a machine is still making: that one is not seen at all. croft 0.7.0 and older made no tables of these
 * names, and a table of any other name is left.
 */
async function dropUnnamed(tx: Sql): Promise<void> {
  if (!(await hasTrashTable(tx))) return;
  const named = new Set((await tx.all<{ kept: string }>(`SELECT kept FROM _croft.${TABLE}`)).map((r) => r.kept));
  const tables = await tx.all<{ schema: string; name: string }>(
    `SELECT schema_name AS schema, table_name AS name FROM duckdb_tables() WHERE database_name = current_database() AND schema_name IN ('main', '${KEPT_SCHEMA}')`);
  for (const t of tables) {
    const version = (t.schema === "main" ? SET_ASIDE : KEPT).exec(t.name)?.[1];
    if (version !== undefined && !named.has(version)) await tx.exec(`DROP TABLE IF EXISTS ${t.schema}.${quoteIdent(t.name)}`);
  }
}

/** The tables of one version: the rows (`kept`, set aside in main or copied into KEPT_SCHEMA), and one `kept__<name>` in
 *  KEPT_SCHEMA for each table of croft's state. A name has no `__` of its own, which sets the version of asset `a` apart
 *  from the tables of one of an asset named `a__1__x`. */
async function keptTables(sql: Sql, kept: string): Promise<{ schema: string; name: string }[]> {
  const rows = assetOfAside(kept) === null ? KEPT_SCHEMA : "main";
  return await sql.all<{ schema: string; name: string }>(
    `SELECT schema_name AS schema, table_name AS name FROM duckdb_tables() WHERE database_name = current_database()
       AND ((schema_name = '${rows}' AND table_name = $1)
         OR (schema_name = '${KEPT_SCHEMA}' AND starts_with(table_name, $2) AND NOT contains(substr(table_name, length($2) + 1), '__')))`,
    [kept, `${kept}__`]);
}

/** What the trash holds now: its versions, their rows, and the bytes of the files their tables are made of. A table
 *  small enough to be kept in the catalog has no file. */
export interface TrashHeld { versions: number; rows: number; bytes: number }

export async function trashHeld(sql: Sql): Promise<TrashHeld> {
  const rows = await readLakeTrash(sql);
  const [f] = await sql.all<{ n: number | bigint }>(
    `SELECT coalesce(sum(f.file_size_bytes), 0) AS n FROM ${M}.ducklake_data_file f
       JOIN ${M}.ducklake_table t ON t.table_id = f.table_id AND t.end_snapshot IS NULL
       JOIN ${M}.ducklake_schema s ON s.schema_id = t.schema_id AND s.end_snapshot IS NULL
      WHERE f.end_snapshot IS NULL AND (s.schema_name = '${KEPT_SCHEMA}' OR (s.schema_name = 'main' AND starts_with(t.table_name, '${ASIDE_PREFIX}')))`);
  return { versions: rows.length, rows: rows.reduce((n, r) => n + r.rows, 0), bytes: Number(f?.n ?? 0) };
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

/** A version of an asset's table, to be written by the transaction that changes it (keepVersion). Null: no table. */
export async function askVersion(sql: Sql, k: Keep): Promise<TrashEntry | null> {
  if (!(await readTableSchema(sql, k.asset))) return null;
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
  await tx.exec(`INSERT INTO _croft.${TABLE} VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`, [
    r.id, r.asset, r.source, r.trashed_at, r.reason, r.run_id, r.kind, r.where_sql, r.rows, r.kept, r.applied, r.added_at,
    r.croft_version, r.host, r.note,
  ]);
}

/** A name for a table set aside from the asset, with the lowest number that is free: names are used again, so that a croft
 *  that counts such a table under its own name (0.6.0, 0.7.0) keeps a bounded number of their snapshots. Free means no
 *  table of that name anywhere a version keeps one, whether a row names it or not. */
async function freeAside(tx: Sql, asset: string): Promise<string> {
  const taken = (await tx.all<{ t: string }>(
    `SELECT table_name AS t FROM duckdb_tables() WHERE database_name = current_database() AND schema_name IN ('main', '${KEPT_SCHEMA}') AND starts_with(table_name, $1)`,
    [asideName(asset, 0).slice(0, -1)])).map((r) => r.t);
  const used = (name: string) => taken.some((t) => t === name || t.startsWith(`${name}__`));
  let n = 1;
  while (used(asideName(asset, n))) n++;
  return asideName(asset, n);
}

/** croft's rows about the asset as they are, each table of them into one of the version's. */
async function keepState(tx: Sql, asset: string, kept: string): Promise<void> {
  const have = await stateObjects(tx);
  const copy = (name: string, select: string) => tx.exec(`CREATE TABLE ${KEPT_SCHEMA}.${quoteIdent(`${kept}__${name}`)} AS ${select}`);
  for (const table of ASSET_TABLES) {
    if (have.has(table)) await copy(table, `SELECT * FROM _croft.${table} WHERE ${assetColumn(table)} = ${quoteLiteral(asset)}`);
  }
  if (have.has("meta")) await copy("meta", `SELECT key, value FROM _croft.meta WHERE key = ${quoteLiteral(`${LAST_GOOD_KEY}${asset}`)}`);
}

/**
 * Write the version, in the transaction that changes the table and before it does. `replaces`: the change then drops or
 * replaces the table, which is set aside as it is, with nothing copied; the caller then finds no table of that name.
 * Otherwise what the change takes or rewrites is copied, and the table stays. Once, however often it is asked; nothing
 * for a trash file's entry.
 */
export async function keepVersion(tx: Sql, entry: TrashEntry | null, o: { replaces?: boolean } = {}): Promise<void> {
  const k = entry && asked.get(entry);
  if (!k || !entry) return;
  const id = versionId(entry.path);
  if ((await hasTrashTable(tx)) && (await tx.all(`SELECT 1 FROM _croft.${TABLE} WHERE id = $1`, [id])).length) return;
  await ensureTrashTable(tx);
  await tx.exec(`CREATE SCHEMA IF NOT EXISTS ${KEPT_SCHEMA}`);
  entry.rows = await rowsIn(tx, k.asset, k.where);
  const aside = o.replaces === true && k.where === undefined;
  const kept = aside ? await freeAside(tx, k.asset) : `kept_${id.replace(/[^A-Za-z0-9]/g, "_")}`;
  await keepState(tx, k.asset, kept);
  if (aside) {
    await tx.exec(`ALTER TABLE main.${quoteIdent(k.asset)} RENAME TO ${quoteIdent(kept)}`);
    // A rename alone does not conflict with a writer that holds no lease (croft 0.6.0, another DuckLake client): its
    // commit would go through, into the table set aside. With a second change of the table it is refused, as after a DROP.
    await tx.exec(`COMMENT ON TABLE main.${quoteIdent(kept)} IS 'set aside by croft'`);
  } else {
    await tx.exec(`CREATE TABLE ${KEPT_SCHEMA}.${quoteIdent(kept)} AS SELECT * FROM main.${quoteIdent(k.asset)}${whereClause(k.where)}`);
  }
  await addRow(tx, {
    id, asset: k.asset, source: k.asset, trashed_at: entry.trashedAt, reason: k.reason, run_id: k.runId ?? null, kind: entry.kind!, where_sql: k.where ?? null,
    rows: entry.rows, kept, applied: true, added_at: entry.trashedAt, croft_version: CROFT_VERSION, host: hostname(), note: k.note ? JSON.stringify(k.note) : null,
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
  const tables = await keptTables(sql, row.kept);
  // Gone only when something other than croft dropped it: said as that, not as the lake's own error.
  if (!tables.some((t) => t.name === row.kept)) throw versionLost(entry, row.kept);
  const db = quoteIdent(alias);
  await sql.exec(`CREATE SCHEMA ${db}._croft`);
  const view = (name: string, select: string) => sql.exec(`CREATE VIEW ${db}.${name} AS ${select}`);
  let described = false;
  for (const t of tables) {
    const from = `SELECT * FROM ${LAKE_ALIAS}.${t.schema}.${quoteIdent(t.name)}`;
    if (t.name === row.kept) {
      await view(`main.${quoteIdent(asset)}`, from);
      continue;
    }
    const name = t.name.slice(row.kept.length + 2);
    const table = ASSET_TABLES.find((x) => x === name);
    // croft's rows of the table as it was, under the name the asset has now.
    if (table) await view(`_croft.${table}`, `SELECT * REPLACE (${quoteLiteral(asset)} AS ${assetColumn(table)}) FROM (${from}) WHERE ${assetColumn(table)} = ${quoteLiteral(row.source)}`);
    else await view(`_croft.${quoteIdent(name)}`, from);
    described ||= name === "trash";
  }
  // An imported file brought its own description of itself.
  if (!described) {
    const text = (v: string | null) => (v === null ? "NULL::VARCHAR" : `${quoteLiteral(v)}::VARCHAR`);
    await view("_croft.trash", `SELECT ${text(asset)} AS asset, ${text(row.reason)} AS reason, ${text(row.run_id)} AS run_id, ${text(row.trashed_at)}::TIMESTAMPTZ AS trashed_at,
      ${text(row.croft_version)} AS croft_version, ${text(row.kind)} AS kind, ${text(row.where_sql)} AS where_sql`);
  }
  return true;
}

const versionLost = (entry: TrashEntry, table: string): CroftError => new CroftError("USAGE_ERROR", {
  asset: entry.asset,
  message: `the version of ${entry.asset} from ${entry.trashedAt} can no longer be read: the table it was kept in, ${table}, was dropped by something other than croft`,
  hint: "pick another version: croft restore lists them",
  effect: "nothing was changed",
  fix: { kind: "command", description: "list the trash", command: "croft restore" },
  details: { path: entry.path, table },
});

// ---- Trash files of a machine -----------------------------------------------------------------------------------------

/**
 * Move a machine's trash files into the lake, one in a transaction: the rows and croft's state of each go into tables of
 * _croft_trash with the version that names them. A file is removed only when the lake has been read back and holds as many
 * rows as it does; run again, or after being cut off anywhere, it takes up what is left.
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
        await committed(sql, async () => {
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
            rows: v.rows, kept, applied: v.applied !== false, added_at: (o.now ?? clockNow()).toISOString(),
            croft_version: v.croftVersion, host: hostname(), note,
          });
        });
        imported++;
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
