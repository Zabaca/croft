// `croft backup` of a lake (DESIGN.md §6 "Backups of the project's data", D151; option 07, slice 3): a lake is a catalog database and a
// bucket folder, so its backup is a dump of the one and a mirror of the other, taken as one moment, plus what lives on the writing
// machine (run history, schedules and the trash). It restores to an equal lake on a fresh catalog and a fresh bucket (`croft docs backup`).
//
// How, and why:
// - The catalog is dumped with Postgres's own tool (`pg_dump`, custom format), as the read-only login: a backup only reads, and the
//   read-only login can. A dump is complete (the inlined rows, the settings, whatever DuckLake adds in a later format), restores with the
//   standard tool, and is what whoever runs the Postgres expects. Writing a dump of croft's own would mean knowing every table DuckLake
//   makes, and it would be one more thing to keep right. If pg_dump is missing, that is LAKE_BACKUP_TOOL_MISSING before anything is
//   written. A local lake (a SQLite catalog, croft's own tests) is `VACUUM INTO`, a consistent copy by SQLite itself.
// - The bucket folder is mirrored with a signed read of the store (db/s3-mirror.ts), as the read-only key, file by file. A file of the lake
//   never changes once written (DuckLake names each by a new id), so a backup reuses, as a hard link, the same file of the newest earlier
//   backup of this lake when its size is the same, and downloads only what is new: a daily backup costs what the day wrote.
// - One moment: the dump, run history and trash are taken under croft's lock on the lake's writes (seconds), with the lake's snapshot
//   id noted. The mirror then runs with writes going on, as the file backup lets runs go on while it copies across disks: a write only
//   adds files, so every file the dump names is there, and a backup running keeps this machine's maintenance from deleting any (db/lake.ts
//   markBackupRunning). A file written after the dump is in the mirror and not in the catalog: restored, it is a file the lake does not
//   own, which `croft maintain --orphans` can list and delete.
// - The folder is built under a .croft-partial- name and renamed into place once whole; a name taken gets -2, -3; croft never deletes one.
import { spawn } from "node:child_process";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Sql } from "../core/types.ts";
import { CroftError } from "../core/errors.ts";
import { formatInstant, now as clockNow } from "../core/time.ts";
import { RUNS_DB_FILE } from "../history/runs-db.ts";
import type { ProjectEnv } from "../project/env.ts";
import { localLakePaths } from "../project/lake-config.ts";
import type { Project } from "../project/root.ts";
import {
  aborted, BACKUP_MANIFEST, type BackupManifest, backupsDir, cloneFile, destination, ensureDir, freeName, hasVersions, listFiles, nameSafe,
  notWritten, PARTIAL_PREFIX, type ProjectBackup, type ProjectBackupOptions, removePartials, TRASH_FOLDER, vacuumInto,
} from "./backup.ts";
import { type LakeConnection, lakeOption, markBackupRunning } from "./lake.ts";
import { holdBackupRow } from "./lake-lease.ts";
import { METADATA_ALIAS } from "./lake-alias.ts";
import { lakeExists } from "./lake-pass.ts";
import { DENIED, deniedTheLake, type ModeSpec, scrub, TLS_REFUSED } from "./modes.ts";
import { downloadObject, listObjects, objectSize, type S3Access, S3Failure } from "./s3-mirror.ts";
import { CROFT_VERSION } from "./state.ts";
import { testPause } from "./test-pause.ts";

/** The files of a lake backup (relative to its folder). */
export const CATALOG_DUMP = "catalog.dump";
export const CATALOG_SQLITE = "catalog.sqlite";
export const LAKE_DATA_DIR = "lake-data";

/** What a lake backup holds besides what every project backup does. */
export interface LakeBackupInfo {
  kind: "postgres" | "local";
  /** The lake that was copied, with no credential. */
  source: string;
  /** The lake's snapshot the catalog dump holds. */
  snapshot: number;
  /** The catalog: `catalog.dump` (pg_dump, custom format) or `catalog.sqlite`; and the tool that made it. */
  catalog: { file: string; bytes: number; tool: string };
  /** The mirror of the lake's folder: where, how many files and bytes, and how many came from an earlier backup as hard links. */
  data: { dir: string; files: number; bytes: number; reused: number };
  /** Only of one asked for by name (--allow-missing): files the catalog names that the lake has lost, which it therefore
   *  does not hold. */
  incomplete?: { missing: LakeMissingFile[] };
}

/** `file`: its path under the lake's folder, and so under lake-data/ of a backup. */
export interface LakeMissingFile { file: string; table: string | null; bytes: number }

/** Beside backup.json in an incomplete backup, for whoever restores it. */
export const INCOMPLETE_NOTE = "INCOMPLETE.txt";

export interface LakeBackupOptions extends Pick<ProjectBackupOptions, "dir" | "now" | "isTTY" | "waits" | "onWait" | "lookupHolder" | "signal" | "platform" | "cp"> {
  /** The environment the child tools run with and `$CROFT_PG_DUMP` is read from (default: the process's). */
  processEnv?: Record<string, string | undefined>;
  /** Keep the backup although the lake has lost files its catalog names, marked incomplete. Files that a maintenance
   *  removed while the copy ran are not lost: it fails for those all the same. */
  allowMissing?: boolean;
  /** Tests: a pg_dump to use, in place of the one found. */
  pgDump?: string;
  /** Tests: runs as soon as the catalog is dumped, where a maintenance that takes no turns (an older croft's) can delete
   *  what the dump names. */
  afterCatalog?: () => void | Promise<void>;
  /** Tests: runs after the catalog is dumped and the lock is released, before the bucket is copied. */
  afterDump?: (e: { staging: string }) => void | Promise<void>;
}

/**
 * A backup holds the lake's writes while it takes the dump, and keeps other machines' maintenance off while it copies
 * (D215), and both need the writer's secrets. A machine without them is told so before anything is written.
 */
function requireWriter(connection: LakeConnection): void {
  try {
    connection.mode("write");
    connection.lease?.();
  } catch (e) {
    if (!(e instanceof CroftError) || e.code !== "SECRET_MISSING") throw e;
    throw new CroftError("SECRET_MISSING", {
      ...e.problem,
      message: `${e.problem.message}: a backup of a lake is taken by a machine that writes it, since it holds the lake's writes while it copies the catalog`,
      hint: "run croft backup on a machine that writes this lake, or give this one the writer's secrets; croft docs backup",
      effect: "nothing was written",
    });
  }
}

export async function backupLake(project: Project, env: ProjectEnv, o: LakeBackupOptions = {}): Promise<ProjectBackup & { lake: LakeBackupInfo }> {
  const lake = project.config.lake!;
  const { stateDir, database } = project.paths;
  const at = o.now ?? clockNow;
  const processEnv = o.processEnv ?? process.env;
  const shared = lake.kind === "postgres";
  // Before anything is written: the tool, and a lake that exists.
  const pgDump = shared ? (o.pgDump ?? findPgDump(processEnv)) : null;
  if (shared && !pgDump) throw pgDumpMissing();
  if (!(await lakeExists(project, env))) {
    throw new CroftError("DB_NOT_FOUND", {
      message: `there is no lake to back up: nobody has written ${project.databaseLabel} yet`,
      hint: "croft run builds it; there is nothing to back up before that", effect: "nothing was written",
      fix: { kind: "command", description: "build the assets, which creates the lake", command: "croft run" },
      details: { database: project.databaseLabel, notCreated: true },
    });
  }
  const parent = destination(o.dir ?? backupsDir(stateDir), stateDir);
  ensureDir(parent);
  removePartials(parent);
  const name = `${nameSafe(basename(project.root))}-${at().toISOString().replace(/\.\d+Z$/, "Z").replace(/[-:]/g, "")}`;
  const staging = join(parent, `${PARTIAL_PREFIX}${process.pid}-${name}`);
  const connection = lakeOption(project, env).lake!;
  requireWriter(connection);
  // The read-only login and key: the dump and the copy only read.
  const readMode = connection.mode("read");
  const secrets = readMode.kind === "lake" ? [readMode.lake.catalog.password, readMode.lake.data.keyId, readMode.lake.data.secretKey, ...(readMode.lake.data.sessionToken ? [readMode.lake.data.sessionToken] : [])] : [];
  let unmark: (() => void) | null = null;
  /** The same mark for maintenance on another machine (D215), in the catalog. */
  let row: Awaited<ReturnType<typeof holdBackupRow>> | null = null;
  try {
    mkdirSync(staging);
    const { openWarehouse } = await import("./warehouse.ts");
    const open = () => openWarehouse({
      path: database, mode: "read_write", timezone: project.timezone, root: project.root, stateDir, lake: connection,
      ...(o.isTTY !== undefined ? { isTTY: o.isTTY } : {}), ...(o.waits ? { waits: o.waits } : {}), ...(o.onWait ? { onWait: o.onWait } : {}),
      ...(o.lookupHolder ? { lookupHolder: o.lookupHolder } : {}), register: false,
    });
    const warehouse = open();
    let leased: { createdAt: Date; heldMs: number; snapshot: number; formatVersion: string | null; catalogTool: string; runs: boolean; trash: boolean; named: NamedFile[] };
    try {
      // Where the row cannot be made, what is wrong with the catalog is said by the lock below.
      if (connection.lease) row = await (async () => holdBackupRow(connection.lease!()))().catch(() => null);
      // The lease is the dump, run history and the trash: one moment. The bucket is copied after it.
      leased = await warehouse.write("lake backup", async (sql) => {
        const started = Date.now();
        unmark = markBackupRunning(stateDir);
        const [snap] = await sql.all<{ id: number | bigint }>("SELECT id FROM lake.current_snapshot()");
        const createdAt = at();
        let formatVersion: string | null = null;
        try {
          const row = (await sql.all<{ value: string }>("SELECT value FROM _croft.meta WHERE key = 'format_version'"))[0];
          formatVersion = row ? String(row.value) : null;
        } catch { /* a lake croft never wrote its state into */ }
        // Read on both sides of the dump: a maintenance that takes no turns may delete a file the dump names before
        // the dump has been looked at.
        const before = await namedFiles(sql);
        let catalogTool: string;
        if (readMode.kind === "lake") {
          catalogTool = await pgDumpTo(pgDump!, readMode.lake.catalog, join(staging, CATALOG_DUMP), { processEnv, secrets, letRead: async () => row?.letRead(), ...(o.signal ? { signal: o.signal } : {}) });
        } else if (readMode.kind === "lake-local") {
          const { Database } = await import("bun:sqlite");
          const db = new Database(readMode.lake.catalog.path, { readonly: true });
          try {
            db.run("VACUUM INTO ?", [join(staging, CATALOG_SQLITE)]);
          } finally {
            db.close();
          }
          catalogTool = "sqlite VACUUM INTO";
        } else {
          throw new CroftError("INTERNAL_ERROR", { message: `a ${readMode.kind} mode is no lake backup's`, hint: "report this croft bug" });
        }
        await o.afterCatalog?.();
        // What the dump names, to be found whole in the copy at the end.
        const named = [...new Map([...before, ...await namedFiles(sql)].map((f) => [f.path, f])).values()];
        const runsFile = join(stateDir, RUNS_DB_FILE);
        const runs = existsSync(runsFile);
        if (runs) vacuumInto(stateDir, join(staging, RUNS_DB_FILE));
        const trashSrc = join(stateDir, TRASH_FOLDER);
        const trash = hasVersions(trashSrc);
        if (trash) await cloneFile(trashSrc, join(staging, TRASH_FOLDER), o, true);
        return { createdAt, heldMs: Date.now() - started, snapshot: Number(snap?.id ?? 0), formatVersion, catalogTool, runs, trash, named };
      }, { runId: "", transaction: false, touchesLake: false, ...(o.signal ? { signal: o.signal } : {}) });
    } finally {
      await warehouse.close();
    }
    await o.afterDump?.({ staging });
    await testPause("copy");
    // The bucket (or the data folder), with writes going on.
    const data = await mirrorData(project, readMode, join(staging, LAKE_DATA_DIR), parent, { secrets, ...(o.signal ? { signal: o.signal } : {}), ...(o.cp ? { cp: o.cp } : {}), ...(o.platform ? { platform: o.platform } : {}) });
    const files = listFiles(staging);
    const missing = notWhole(leased.named, files);
    let lost: LakeMissingFile[] = [];
    if (missing.length) {
      // What the catalog names now tells a file removed while the copy ran from one the lake has lost.
      let now: NamedFile[] | null = null;
      const again = open();
      try {
        now = await again.read(namedFiles, { purpose: "find what a backup lacks" });
      } catch {
        // Said without telling them apart.
      } finally {
        await again.close();
      }
      const current = new Set((now ?? []).map((f) => f.path));
      if (!(o.allowMissing && missing.every((f) => current.has(f.path)))) throw incomplete(missing, leased.named.length, now);
      await confirmLost(leased.named, missing, files, data.sizeOf);
      lost = missing.map((f) => ({ file: f.path, table: f.table, bytes: Number(f.bytes) }));
    }
    const size = (rel: string) => files.filter((f) => f.path === rel || f.path.startsWith(`${rel}/`)).reduce((n, f) => n + f.bytes, 0);
    const catalogFile = shared ? CATALOG_DUMP : CATALOG_SQLITE;
    const info: LakeBackupInfo = {
      kind: lake.kind === "postgres" ? "postgres" : "local", source: project.databaseLabel, snapshot: leased.snapshot,
      catalog: { file: catalogFile, bytes: size(catalogFile), tool: leased.catalogTool },
      data: { dir: LAKE_DATA_DIR, files: data.files, bytes: data.bytes, reused: data.reused },
      ...(lost.length ? { incomplete: { missing: lost } } : {}),
    };
    const { version } = await import("@duckdb/node-api");
    const manifest: BackupManifest & { lake: LakeBackupInfo & { folder: string } } = {
      croftBackup: lost.length ? 2 : 1, createdAt: leased.createdAt.toISOString(), croftVersion: CROFT_VERSION, duckdb: version(), formatVersion: leased.formatVersion,
      project: { root: project.root, database: project.databaseLabel, stateDir, timezone: project.timezone }, files,
      restore: `${lost.length ? `INCOMPLETE: it lacks ${lost.length} file${lost.length === 1 ? "" : "s"} of the lake (${INCOMPLETE_NOTE}), and what they held is not here. ` : ""}croft docs backup: restore the catalog into a new database, copy lake-data/ into the new bucket folder, and point the project at them`,
      lake: { ...info, folder: shared ? `s3://${lake.bucket.name}/${lake.bucket.folder}` : localLakePaths(lake as never, project.root).data },
    };
    if (lost.length) writeFileSync(join(staging, INCOMPLETE_NOTE), incompleteNote(lost));
    writeFileSync(join(staging, BACKUP_MANIFEST), JSON.stringify(manifest, null, 2) + "\n");
    const path = freeName(parent, name, lost.length ? "-incomplete" : "");
    renameSync(staging, path);
    return {
      path, createdAt: formatInstant(leased.createdAt, project.timezone), bytes: files.reduce((n, f) => n + f.bytes, 0),
      warehouse: { file: catalogFile, bytes: size(catalogFile), method: "copy" },
      runs: leased.runs ? { file: RUNS_DB_FILE, bytes: size(RUNS_DB_FILE) } : null,
      trash: leased.trash ? { dir: TRASH_FOLDER, versions: files.filter((f) => f.path.startsWith(`${TRASH_FOLDER}/`) && f.path.endsWith(".duckdb")).length, bytes: size(TRASH_FOLDER) } : null,
      sameDisk: statSync(parent).dev === statSync(stateDir).dev, heldMs: leased.heldMs, duckdb: version(), formatVersion: leased.formatVersion, lake: info,
    };
  } catch (e) {
    rmSync(staging, { recursive: true, force: true });
    if (e instanceof CroftError) throw e;
    if (o.signal?.aborted) throw aborted(o.signal, "backing up the lake");
    if (e instanceof S3Failure) {
      throw new CroftError("LAKE_BACKUP_FAILED", {
        message: `croft could not copy the lake's bucket: ${scrub(e.message, secrets)}`,
        hint: "check that the read-only bucket key can list and read the lake's folder and that the store is reachable, then run croft backup again; nothing was kept",
        retryable: e.code !== "UnexpectedRedirect", effect: "nothing was written: no partial backup is left",
      });
    }
    throw notWritten(parent, e);
  } finally {
    (unmark as (() => void) | null)?.();
    await (row as Awaited<ReturnType<typeof holdBackupRow>> | null)?.release();
  }
}

/** A file of the lake as its catalog names it (`path`: under the lake's folder), and the table it is a file of. */
interface NamedFile { path: string; bytes: number | bigint; table: string | null }

async function namedFiles(sql: Sql): Promise<NamedFile[]> {
  // A file's path goes on from its table's, and a table's from its schema's, each unless it says it stands by itself.
  const rows = await sql.all<NamedFile & { root: string | null }>(`
    WITH schemas AS (SELECT schema_id, schema_name, path FROM ${METADATA_ALIAS}.ducklake_schema
      QUALIFY row_number() OVER (PARTITION BY schema_id ORDER BY begin_snapshot DESC) = 1),
    tables AS (SELECT table_id, schema_id, table_name, path, path_is_relative FROM ${METADATA_ALIAS}.ducklake_table
      QUALIFY row_number() OVER (PARTITION BY table_id ORDER BY begin_snapshot DESC) = 1),
    files AS (SELECT table_id, path, path_is_relative, file_size_bytes AS bytes FROM ${METADATA_ALIAS}.ducklake_data_file
      UNION ALL SELECT table_id, path, path_is_relative, file_size_bytes AS bytes FROM ${METADATA_ALIAS}.ducklake_delete_file)
    SELECT CASE WHEN NOT f.path_is_relative THEN f.path WHEN NOT t.path_is_relative THEN t.path || f.path
        ELSE coalesce(s.path, '') || coalesce(t.path, '') || f.path END AS path,
      f.bytes, s.schema_name || '.' || t.table_name AS "table",
      (SELECT value FROM ${METADATA_ALIAS}.ducklake_metadata WHERE key = 'data_path' AND scope IS NULL) AS root
    FROM files f LEFT JOIN tables t ON t.table_id = f.table_id LEFT JOIN schemas s ON s.schema_id = t.schema_id`);
  return rows.map(({ root, path, bytes, table }) => ({ path: root && path.startsWith(root) ? path.slice(root.length) : path, bytes, table }));
}

/**
 * Every data and delete file the dump names must be in the copy, at its own path and size, or the backup fails: a backup
 * without one does not restore, and a file in another folder is not found by the lake that reads it.
 */
function notWhole(named: readonly NamedFile[], copied: readonly { path: string; bytes: number }[]): NamedFile[] {
  const sizes = new Map(copied.map((f) => [f.path, f.bytes]));
  return named.filter((f) => sizes.get(`${LAKE_DATA_DIR}/${f.path}`) !== Number(f.bytes));
}

/**
 * Before any file is called lost and a backup kept without it, the store (or the folder) is asked for it by its own
 * path: it has none, or has it as short as the copy does. An answer that does not agree with the listing, and a folder
 * with none of the lake's files in it, are an outage or the wrong place, not a loss.
 */
async function confirmLost(named: readonly NamedFile[], missing: readonly NamedFile[], copied: readonly { path: string; bytes: number }[],
  sizeOf: (path: string) => Promise<number | null>): Promise<void> {
  const sizes = new Map(copied.map((f) => [f.path, f.bytes]));
  let there = named.length - missing.length;
  for (const f of missing) {
    const listed = sizes.get(`${LAKE_DATA_DIR}/${f.path}`) ?? null;
    const size = await sizeOf(f.path);
    if (size !== listed || size === Number(f.bytes)) {
      throw new CroftError("LAKE_BACKUP_FAILED", {
        message: `the answers about ${f.path} do not agree: the listing of the lake's folder and the file asked for by itself differ; no backup was kept`,
        hint: "run croft backup again; if it fails the same way, check the store (croft doctor)",
        retryable: true, effect: "nothing was written: no partial backup is left", details: { missing: [f.path] },
      });
    }
    if (size !== null) there++;
  }
  if (there === 0) {
    throw new CroftError("LAKE_BACKUP_FAILED", {
      message: `none of the ${named.length} files the lake's catalog names is in its folder: the folder is gone, or this is not the lake's store, bucket or folder; no backup was kept`,
      hint: "check lake.bucket in croft.json (a local lake: its data folder) and croft doctor. A backup is not kept of a lake with no file left, even with --allow-missing",
      retryable: false, effect: "nothing was written: no partial backup is left", details: { missing: missing.slice(0, 20).map((f) => f.path), lost: false },
    });
  }
}

const incompleteNote = (lost: readonly LakeMissingFile[]): string => `This backup is incomplete.

The lake's catalog names ${lost.length} file${lost.length === 1 ? "" : "s"} that the lake had already lost, or held cut short, when it was made. What they
held is not here: restored, a query that needs one fails (a count of rows may still answer as if nothing were gone).
Everything else is here. If a copy is ever found, in an older backup or the bucket's versions, a file is put back at the
same path under the restored lake's folder.

file (under the lake's folder)  table  bytes
${lost.map((f) => `${f.file}  ${f.table ?? "(a table that is gone)"}  ${f.bytes}`).join("\n")}
`;

/** Why the backup is not kept. `now`: what the catalog names after the copy, or null when it could not be asked. */
function incomplete(missing: readonly NamedFile[], of: number, now: readonly NamedFile[] | null): CroftError {
  const current = new Set((now ?? []).map((f) => f.path));
  // Still named, so no maintenance removed it: the lake's folder lacks it.
  const lost = missing.filter((f) => current.has(f.path));
  const shown = (lost.length ? lost : missing).slice(0, 3).map((f) => `${f.path} of ${f.table ?? "a table that is gone"}`).join(", ");
  const count = lost.length || missing.length;
  const more = count > 3 ? ", ..." : "";
  const details = { missing: missing.slice(0, 20).map((f) => f.path), tables: [...new Set(missing.flatMap((f) => (f.table ? [f.table] : [])))], named: of };
  const effect = "nothing was written: no partial backup is left";
  if (lost.length) {
    return new CroftError("LAKE_BACKUP_FAILED", {
      message: `the lake's folder lacks ${count} of the ${of} files its catalog names, or holds ${count === 1 ? "it" : "them"} cut short (${shown}${more}); no backup was kept`,
      hint: "find each at that path in the lake-data/ of an earlier backup, or in the bucket's own versions, put it back at the same place in the lake's folder, and run croft backup again. With no copy, what it holds is gone, and a backup of this lake fails for as long as a version croft keeps names it (30 days, and a table's 5 newest versions); meanwhile croft backup --allow-missing keeps one of everything else, marked incomplete (ask the user first)",
      retryable: false, effect, details: { ...details, lost: true },
      fix: { kind: "manual", requiresHuman: true, description: "ask the user to restore the named files into the lake's folder from an earlier backup or the bucket's versions" },
    });
  }
  return new CroftError("LAKE_BACKUP_FAILED", {
    message: `${count} of the ${of} files the lake's catalog named ${count === 1 ? "was" : "were"} not copied whole (${shown}${more}); no backup was kept`,
    hint: now ? "they were removed while the backup ran, by another machine's maintenance: run croft backup again"
      : "run croft backup again: another machine's maintenance may have removed them while the backup ran. If it fails the same way, the lake's folder lacks files its catalog names (croft doctor)",
    retryable: true, effect, details,
  });
}

// ---- The catalog ------------------------------------------------------------------------------------------------

/** Where pg_dump might be: PATH, `$CROFT_PG_DUMP`, and the places Homebrew, Postgres.app and the distributions put it. The newest wins. */
export function findPgDump(env: Record<string, string | undefined>): string | null {
  const named = env.CROFT_PG_DUMP;
  if (named) return existsSync(named) ? named : null;
  const dirs = (env.PATH ?? "").split(":").filter(Boolean);
  const found: { path: string; major: number }[] = [];
  const add = (path: string) => {
    if (!existsSync(path) || found.some((f) => f.path === path)) return;
    const r = Bun.spawnSync([path, "-V"], { env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, stdout: "pipe", stderr: "ignore" });
    const major = Number(/\b(\d+)(?:\.\d+)*\b/.exec(r.stdout.toString())?.[1] ?? "0");
    if (r.exitCode === 0) found.push({ path, major });
  };
  for (const d of dirs) add(join(d, "pg_dump"));
  for (const base of ["/opt/homebrew/opt", "/usr/local/opt"]) {
    try {
      for (const n of readdirSync(base)) if (/^(libpq|postgresql(@\d+)?)$/.test(n)) add(join(base, n, "bin", "pg_dump"));
    } catch { /* no Homebrew */ }
  }
  try {
    for (const v of readdirSync("/usr/lib/postgresql")) add(join("/usr/lib/postgresql", v, "bin", "pg_dump"));
  } catch { /* no distribution Postgres */ }
  try {
    const app = join(homedir(), "Applications", "Postgres.app", "Contents", "Versions");
    for (const v of readdirSync(app)) add(join(app, v, "bin", "pg_dump"));
  } catch { /* no Postgres.app */ }
  return found.sort((a, b) => b.major - a.major)[0]?.path ?? null;
}

function pgDumpMissing(): CroftError {
  return new CroftError("LAKE_BACKUP_TOOL_MISSING", {
    message: "croft backup of a lake needs Postgres's pg_dump, and it was not found on this machine",
    hint: "install the Postgres client tools (macOS: brew install libpq; Debian and Ubuntu: apt install postgresql-client), at least as new as the catalog's server, or name the program in CROFT_PG_DUMP",
    fix: { kind: "manual", description: "install pg_dump (the Postgres client tools), or set CROFT_PG_DUMP to its path, then run croft backup again", requiresHuman: true },
    effect: "nothing was written",
  });
}

/** Dump the catalog database to `to`, as the read-only login, in a child process with a fixed environment (the password is in it, never in
 *  an argument). Returns the tool's own version line. */
export async function pgDumpTo(pgDump: string, catalog: { host: string; port: number; database: string; user: string; password: string; sslMode?: string; sslRootCert?: string }, to: string,
  o: { processEnv: Record<string, string | undefined>; secrets: string[]; signal?: AbortSignal; letRead?: () => Promise<void> }): Promise<string> {
  const env: Record<string, string> = { PATH: "/usr/bin:/bin", LC_ALL: "C", PGPASSWORD: catalog.password };
  for (const k of ["PGSSLMODE", "PGSSLROOTCERT", "PGSSLCERT", "PGSSLKEY", "PGCONNECT_TIMEOUT"]) if (o.processEnv[k]) env[k] = o.processEnv[k]!;
  // The catalog's own TLS, as the attach has it (D159): the project's setting wins over the user's environment, so a dump is checked as the lake is.
  // Without this a hosted catalog was dumped with libpq's `prefer`, which verifies nothing and goes on in plain text when TLS is not offered:
  // the read-only password and the whole catalog crossed the network unprotected.
  if (catalog.sslMode) env.PGSSLMODE = catalog.sslMode;
  if (catalog.sslRootCert) env.PGSSLROOTCERT = catalog.sslRootCert;
  // -Fc: the custom format; -O: no owners; -x: no privileges (the restore's setup grants them again). Short flags, as pg_dump has them.
  const args = ["-Fc", "-O", "-x", "-h", catalog.host, "-p", String(catalog.port), "-U", catalog.user, "-d", catalog.database, "-f", to];
  const version = (await run(pgDump, ["-V"], { PATH: "/usr/bin:/bin", LC_ALL: "C" })).stdout.trim() || "pg_dump";
  let r = await run(pgDump, args, env, o.signal);
  // A run beside the backup made a table between the grant and the dump (D221): given what it lacks, and dumped again.
  for (let tries = 1; tries < DUMP_TRIES && r.code !== 0 && !o.signal?.aborted && lakeTableDenied(r.stderr); tries++) {
    rmSync(to, { force: true });
    await o.letRead?.();
    r = await run(pgDump, args, env, o.signal);
  }
  if (r.code !== 0) {
    if (o.signal?.aborted) throw aborted(o.signal, "dumping the lake's catalog");
    rmSync(to, { force: true });
    const text = scrub(r.stderr.trim(), o.secrets);
    const mismatch = /server version mismatch/i.test(text);
    const denied = DENIED.exec(text);
    const table = lakeTableDenied(text);
    const reader = `"${catalog.user.replaceAll('"', '""')}"`;
    throw new CroftError("LAKE_BACKUP_FAILED", {
      message: `pg_dump could not dump the lake's catalog: ${text.split("\n").slice(0, 3).join(" ").slice(0, 400)}`,
      hint: mismatch ? "this pg_dump is older than the catalog's Postgres: install the client tools of the server's version (or newer) and name it in CROFT_PG_DUMP"
        : TLS_REFUSED.test(text) ? `the catalog's certificate did not check out (or the catalog offers no TLS) with lake.catalog.sslMode "${catalog.sslMode ?? "prefer"}": check lake.catalog.sslMode and lake.catalog.sslRootCert (croft docs lake); trying again will not help`
        : denied && !deniedTheLake(text) ? `the catalog's database holds the ${denied[1]} ${denied[2]}, which is not the lake's, and pg_dump dumps the whole database: give the lake a database of its own (croft docs lake)`
        : table ? `the read-only login ${catalog.user} may not read the table ${table}, also after croft gave it the tables the writer's login owns and dumped again, ${DUMP_TRIES} times in all. A run that keeps making tables does that: run croft backup again when it has ended. If it is refused with no run going, the table is likely another login's: ask its owner to run, once: GRANT SELECT ON public."${table}" TO ${reader}; (croft docs lake)`
        : denied ? `the read-only login ${catalog.user} may not read the ${denied[1]} ${denied[2]}: ask whoever runs the Postgres to run, once: GRANT USAGE ON SCHEMA public TO ${reader}; (croft docs lake)`
          : "check that the catalog is reachable from this machine and that the read-only login works (croft doctor), then run croft backup again",
      retryable: !mismatch && !TLS_REFUSED.test(text) && (!denied || table !== null), effect: "nothing was written: no partial backup is left",
    });
  }
  return version;
}

/** How often pg_dump is run while it is refused a table of the lake's. */
const DUMP_TRIES = 5;

/** The table of the lake's that a refusal names, without its schema, or null. */
function lakeTableDenied(text: string): string | null {
  const [, kind, name] = DENIED.exec(text) ?? [];
  return kind && name && kind.toLowerCase() !== "schema" && deniedTheLake(text) ? name.replace(/^public\./, "") : null;
}

function run(cmd: string, args: string[], env: Record<string, string>, signal?: AbortSignal): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    const kill = () => child.kill("SIGKILL");
    if (signal?.aborted) kill();
    else signal?.addEventListener("abort", kill, { once: true });
    child.stdout.on("data", (d) => (stdout += String(d)));
    child.stderr.on("data", (d) => {
      if (stderr.length < 8000) stderr += String(d);
    });
    child.on("error", (e) => resolve({ code: 127, stdout, stderr: e.message }));
    child.on("close", (code) => {
      signal?.removeEventListener("abort", kill);
      resolve({ code, stdout, stderr });
    });
  });
}

// ---- The data -----------------------------------------------------------------------------------------------------

/** The newest earlier lake backup in `parent` of the same folder: its mirror's folder, to link files from. */
function previousMirror(parent: string, folder: string): string | null {
  let best: { at: string; dir: string } | null = null;
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    return null;
  }
  for (const n of names) {
    if (n.startsWith(".")) continue;
    try {
      const m = JSON.parse(readFileSync(join(parent, n, BACKUP_MANIFEST), "utf8")) as { createdAt?: string; lake?: { folder?: string; data?: { dir?: string } } };
      if (m.lake?.folder !== folder || !m.lake.data?.dir || typeof m.createdAt !== "string") continue;
      if (!best || m.createdAt > best.at) best = { at: m.createdAt, dir: join(parent, n, m.lake.data.dir) };
    } catch { /* not a lake backup */ }
  }
  return best && existsSync(best.dir) ? best.dir : null;
}

interface Mirror {
  files: number; bytes: number; reused: number;
  /** The size of one file, asked of the lake's folder itself; null where it has none. */
  sizeOf: (path: string) => Promise<number | null>;
}

async function mirrorData(project: Project, mode: ModeSpec, to: string, parent: string,
  o: { secrets: string[]; signal?: AbortSignal; cp?: readonly string[]; platform?: NodeJS.Platform }): Promise<Mirror> {
  const lake = project.config.lake!;
  if (lake.kind === "local" && mode.kind === "lake-local") {
    const dir = mode.lake.dataPath;
    if (existsSync(dir)) await cloneFile(dir.replace(/\/+$/, ""), to, o, true);
    else mkdirSync(to);
    const files = listFiles(to);
    const sizeOf = async (path: string) => {
      try {
        return statSync(resolve(dir, path)).size;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
      }
    };
    return { files: files.length, bytes: files.reduce((n, f) => n + f.bytes, 0), reused: 0, sizeOf };
  }
  if (lake.kind !== "postgres" || mode.kind !== "lake") throw new CroftError("INTERNAL_ERROR", { message: "a lake backup's mode does not fit its lake", hint: "report this croft bug" });
  const b = mode.lake.data;
  const access: S3Access = {
    ...(lake.bucket.endpoint ? { endpoint: lake.bucket.endpoint } : {}), region: lake.bucket.region ?? "us-east-1", useSsl: lake.bucket.useSsl, urlStyle: lake.bucket.urlStyle,
    bucket: lake.bucket.name, keyId: b.keyId, secretKey: b.secretKey, ...(b.sessionToken ? { sessionToken: b.sessionToken } : {}),
    ...(b.caFile ? { caFile: b.caFile } : {}),
  };
  const folder = `s3://${lake.bucket.name}/${lake.bucket.folder}`;
  const earlier = previousMirror(parent, folder);
  mkdirSync(to, { recursive: true });
  const objects: { key: string; size: number }[] = [];
  for await (const obj of listObjects(access, lake.bucket.folder)) objects.push(obj);
  let reused = 0;
  let bytes = 0;
  const queue = [...objects];
  // The first failure stops the others, and all of them end before it is told: a download still running would make the
  // folder again after it was removed.
  const stop = new AbortController();
  const signal = o.signal ? AbortSignal.any([o.signal, stop.signal]) : stop.signal;
  let failure: { error: unknown } | null = null;
  const worker = async (): Promise<void> => {
    try {
      for (let obj = queue.shift(); obj && !failure; obj = queue.shift()) {
        if (o.signal?.aborted) throw aborted(o.signal, "copying the lake's bucket");
        const rel = obj.key.slice(lake.bucket.folder.length);
        // A key that climbs out of the folder, or is empty, is not the lake's.
        if (!rel || rel.split("/").some((p) => p === ".." || p === "") ) continue;
        const dest = join(to, ...rel.split("/"));
        const before = earlier ? join(earlier, ...rel.split("/")) : null;
        mkdirSync(dirname(dest), { recursive: true });
        if (before && existsSync(before) && statSync(before).size === obj.size) {
          try {
            linkSync(before, dest);
            reused++;
            bytes += obj.size;
            continue;
          } catch { /* another filesystem: downloaded instead */ }
        }
        await downloadObject(access, obj.key, dest, obj.size, signal);
        bytes += obj.size;
      }
    } catch (error) {
      failure ??= { error };
      stop.abort();
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, Math.max(1, objects.length)) }, worker));
  if (failure) throw (failure as { error: unknown }).error;
  return { files: objects.length, bytes, reused, sizeOf: (path) => objectSize(access, lake.bucket.folder + path) };
}

