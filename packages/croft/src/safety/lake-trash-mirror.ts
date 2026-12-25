// A lake's trash as this machine last read it (safety/lake-trash.ts, D222): <state>/trash/lake.json, written when the
// mirror is filled from the lake (history/lake-mirror.ts) and read by listTrash. No DuckDB here: listing loads none.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TRASH_DIR, type TrashEntry } from "./trash.ts";

/** A row of _croft.trash. `kept`: the table that holds its rows, set aside in main or copied into the schema _croft_trash.
 *  `source`: the name the table had then, which a rename leaves as it is. */
export interface LakeTrashRow {
  id: string; asset: string; source: string; trashed_at: string; reason: string; run_id: string | null; kind: string; where_sql: string | null;
  rows: number; kept: string; applied: boolean; added_at: string;
  croft_version: string; host: string; note: string | null;
}

const PREFIX = "lake:trash/";
export const isLakeVersion = (v: { path: string }): boolean => v.path.startsWith(PREFIX);
export const versionPath = (asset: string, id: string): string => `${PREFIX}${asset}/${id}`;
export const versionId = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

const entryOf = (r: LakeTrashRow): TrashEntry => ({
  asset: r.asset, path: versionPath(r.asset, r.id), trashedAt: r.trashed_at, reason: r.reason, runId: r.run_id, rows: r.rows, bytes: 0,
  croftVersion: r.croft_version, kind: r.kind === "rows" ? "rows" : "table", where: r.where_sql, ...(r.applied ? {} : { applied: false as const }),
});

const mirrorPath = (stateDir: string) => join(stateDir, TRASH_DIR, "lake.json");

export function mirroredRows(stateDir: string): LakeTrashRow[] {
  if (!existsSync(mirrorPath(stateDir))) return [];
  try {
    return JSON.parse(readFileSync(mirrorPath(stateDir), "utf8")) as LakeTrashRow[];
  } catch {
    return [];
  }
}

export function mirrorRows(stateDir: string, rows: readonly LakeTrashRow[]): void {
  if (!rows.length && !existsSync(mirrorPath(stateDir))) return;
  mkdirSync(join(stateDir, TRASH_DIR), { recursive: true });
  const tmp = `${mirrorPath(stateDir)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(rows, null, 1));
  renameSync(tmp, mirrorPath(stateDir));
}

/** The lake's versions as this machine last saw them. */
export function lakeVersions(stateDir: string, asset?: string): TrashEntry[] {
  return mirroredRows(stateDir).filter((r) => asset === undefined || r.asset === asset).map(entryOf);
}

/** A field kept with a version (the asset's catalog entry), or undefined. */
export function lakeNote(stateDir: string, path: string, key: string): unknown {
  const row = mirroredRows(stateDir).find((r) => versionPath(r.asset, r.id) === path);
  const value = row?.note ? (JSON.parse(row.note) as Record<string, unknown>)[key] : undefined;
  // The catalog entry under the name the asset has now.
  return key === "catalog" && value && row ? { ...value, asset: row.asset } : value;
}
