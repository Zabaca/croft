// The one connection factory (DESIGN.md §5 "One connection factory", "Sandboxing every DuckDB instance").
// Every DuckDB instance croft opens comes from here: the warehouse, preview.duckdb, a TS transform's
// private in-memory database and @zabaca/croft/read. It uses no Bun-only APIs, so read.ts can import it.
//
// Verified against DuckDB 1.5.5 (see db/connect.test.ts):
// - lock_configuration is instance-global and, once set, refuses every later SET, including a
//   per-session `SET TimeZone`. So the project zone is set with `SET GLOBAL TimeZone` *before* locking,
//   and every later connection inherits it.
// - TimeZone and allowed_directories cannot be instance options ("not recognized" / "Failed to set config").
// - fromCache shares one instance across realpath, `..` and case variants of a path and refuses a
//   different config for a cached path; ":memory:" is never shared.
// - A closed and reopened instance comes back unconfigured, so configuration is checked per connection.
import { DuckDBConnection, DuckDBInstance, version } from "@duckdb/node-api";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { physicalPath } from "../project/root.ts";
import { basename, dirname, join, resolve } from "node:path";
import { CroftError } from "../core/errors.ts";
import { noteLakeFolder } from "./lake-file-missing.ts";
import { lakeFolder, type ModeSpec, modeCredentialDigest, modeDirectories, modeIdentity, modePaths, prepareMode, startMode } from "./modes.ts";

const DUCKDB_VERSION = version().replace(/^v(?=\d)/, "");

export type Profile = "warehouse" | "query" | "serve" | "memory";
export type AccessMode = "read_only" | "read_write";

export interface SandboxSpec {
  profile: Profile;
  timezone: string;         // croft.json timezone, e.g. "America/Los_Angeles"
  root?: string;            // project root; <root>/files is allowed for "warehouse" and "query"
  stateDir?: string;        // the state folder (.croft or relocated); allowed for "warehouse" and "memory"
  fileDirs?: string[];      // directories of declared file ingests ("warehouse" only)
  memoryLimit?: string;     // e.g. "4GB"; set before locking (serve)
  threads?: number;
  /** false: the optimizer is off on every connection (sql/bind.ts's shadow catalog, whose plans sql/deps.ts reads:
   *  the optimizer prunes scans). Set globally before locking, since the lock refuses changing it. */
  optimizer?: false;
  /** A mode (server mode's readers' process, a lake): the extensions it loads, what it attaches and what its lockdown
   *  lets through besides the profile's folders (db/modes.ts, D117, D118). Absent: today's file, no extension loaded. */
  mode?: ModeSpec;
}

/**
 * The serve profile's instance limits (DESIGN.md §5 "Query limits"): memory_limit is 25% of RAM, so a burst of
 * big queries cannot take the machine, and threads is one per core, above serve.maxConcurrent. Both are set on
 * the instance's first connection, before it is locked.
 */
export function serveResources(o: { totalBytes?: number; cpus?: number } = {}): { memoryLimit: string; threads: number } {
  const total = o.totalBytes ?? totalmem();
  const cpus = o.cpus ?? availableParallelism();
  return { memoryLimit: `${Math.max(64, Math.floor(total / 4 / 1024 ** 2))}MiB`, threads: Math.max(1, Math.floor(cpus)) };
}

/** Instance options every croft instance uses. Only access_mode varies, and only between processes. */
export const FIXED_CONFIG: Readonly<Record<string, string>> = Object.freeze({
  autoinstall_known_extensions: "false",
  autoload_known_extensions: "false",
  allow_community_extensions: "false",
});

export function instanceConfig(mode: AccessMode): Record<string, string> {
  return { ...FIXED_CONFIG, access_mode: mode === "read_only" ? "READ_ONLY" : "READ_WRITE" };
}

/**
 * Canonical path for a file that may not exist yet, found WITHOUT opening the file. Bun's realpath opens
 * its argument (open + F_GETPATH on macOS), and closing that descriptor releases this process's DuckDB
 * lock on the warehouse (DESIGN.md §5, hazard 3). So symlinks are resolved with lstat/readlink
 * (physicalPath), only the parent DIRECTORY goes through the native realpath (a directory descriptor holds
 * no lock on the file), and the final component's on-disk spelling comes from readdir, so case variants on
 * a case-insensitive file system (APFS) still map to one key, as they do in DuckDB's instance cache.
 */
export function canonicalPath(path: string): string {
  const { path: phys, exists } = physicalPath(resolve(path));
  const parent = dirname(phys);
  if (parent === phys) return phys;
  const base = basename(phys);
  const realParent = isDirectory(parent) ? realpathSync.native(parent) : canonicalPath(parent);
  if (!exists) return join(realParent, base);
  return join(realParent, onDiskName(realParent, base));
}

function isDirectory(p: string): boolean {
  try { return lstatSync(p).isDirectory(); } catch { return false; }
}

/** The directory entry's own spelling of `name` (exact match first, then case- and normalization-insensitive). */
function onDiskName(dir: string, name: string): string {
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return name; }
  if (entries.includes(name)) return name;
  const key = (s: string) => s.normalize("NFC").toLowerCase();
  return entries.find((e) => key(e) === key(name)) ?? name;
}

/** The directories a profile may touch. DuckDB adds the database's own `<db>.tmp/` spill dir itself. */
export function allowedDirectories(spec: SandboxSpec): string[] {
  const need = (v: string | undefined, what: string): string => {
    if (!v) throw new CroftError("INTERNAL_ERROR", { message: `profile ${spec.profile} needs ${what}`, hint: "report this croft bug" });
    return v;
  };
  let dirs: string[];
  switch (spec.profile) {
    case "warehouse":
      dirs = [join(need(spec.root, "root"), "files"), need(spec.stateDir, "stateDir"), ...(spec.fileDirs ?? [])];
      break;
    case "query":
      dirs = [join(need(spec.root, "root"), "files")];
      break;
    case "serve":
      dirs = [];
      break;
    case "memory":
      // A TS transform streams its Parquet input snapshots from <state>/staging.
      dirs = spec.stateDir ? [spec.stateDir] : [];
      break;
  }
  // A mode adds its lake's folder: a bucket prefix as written, a local folder (the test lake) canonical like the rest.
  const modeDirs = modeDirectories(spec.mode).map((d) => (/^[a-z][a-z0-9+.-]*:\/\//i.test(d) ? d : canonicalPath(d)));
  return [...new Set([...dirs.map(canonicalPath), ...modeDirs])];
}

/** The single paths a profile may touch besides its folders: the read copy, for the readers' process. */
export function allowedPaths(spec: SandboxSpec): string[] {
  return [...new Set(modePaths(spec.mode).map(canonicalPath))];
}

const sqlString = (s: string) => `'${s.replaceAll("'", "''")}'`;

// Which access mode each canonical path was first opened with in this process. A cached path cannot be
// reopened with another configuration, and mixing modes would hide bugs until a lock conflict.
const modeByPath = new Map<string, AccessMode>();

/**
 * Open (or reuse) the instance for a database file. The one place croft calls DuckDBInstance.fromCache.
 * Lock conflicts surface as DuckDB's IO Error; db/warehouse.ts retries them.
 */
export async function openInstance(path: string, mode: AccessMode, o: { stateDir?: string } = {}): Promise<{ instance: DuckDBInstance; path: string }> {
  const real = canonicalPath(path);
  const prior = modeByPath.get(real);
  if (prior && prior !== mode) {
    throw new CroftError("INTERNAL_ERROR", {
      message: `${real} was opened ${prior} earlier in this process; a process uses one access mode for its whole life`,
      hint: "report this croft bug",
    });
  }
  let instance: DuckDBInstance;
  try {
    instance = await DuckDBInstance.fromCache(real, instanceConfig(mode));
  } catch (e) {
    throw newerStorage(e, { database: real, ...o }) ?? e;
  }
  modeByPath.set(real, mode);
  return { instance, path: real };
}

/** A new in-memory instance, made with `DuckDBInstance.create` and so never shared (`fromCache(":memory:")` also gave a
 *  different instance on every call [V: 2.0.0], but create says so). The one place an in-memory instance is made: TS
 *  transforms, and server mode's readers' process (serve/worker.ts, D119), whose in-memory database holds nothing of
 *  croft's but the lock and what a mode attaches. */
export function openMemoryInstance(): Promise<DuckDBInstance> {
  return DuckDBInstance.create(":memory:", instanceConfig("read_write"));
}

/** A private in-memory database (TS transforms). */
export async function openMemory(spec: Omit<SandboxSpec, "profile">): Promise<{ instance: DuckDBInstance; connect(): Promise<DuckDBConnection>; close(): void }> {
  const instance = await openMemoryInstance();
  const key = `:memory:${++memorySeq}`;
  const full: SandboxSpec = { ...spec, profile: "memory" };
  const open = new Set<DuckDBConnection>();
  return {
    instance,
    async connect() {
      const conn = await connect(instance, full, key);
      open.add(conn);
      return conn;
    },
    close() {
      for (const c of open) c.disconnectSync();
      open.clear();
      instance.closeSync();
      configured.delete(key);
    },
  };
}
let memorySeq = 0;

// Fingerprint of the sandbox applied to each instance (by canonical path), to catch a second profile
// being applied to an already-locked instance in the same process.
const configured = new Map<string, string>();
// A digest of the credentials a mode instance was opened with, compared and never printed.
const configuredCredentials = new Map<string, string>();
// Instances whose mode started and then failed: the instance is part set up (extensions loaded, secrets in memory, a
// database attached, a listener running) and unlocked, so no later connect may use it or lock it as something else.
// The mark is on the instance, not its key: callers key by the warehouse path, and a new instance on the same path
// after a failed start (a catalog that was unreachable for a moment) must work.
const failedInstances = new WeakMap<DuckDBInstance, { code: string; error: unknown }>();

/**
 * What stopped `instance`'s mode from starting, or undefined for an instance that did not fail. A second lease that shared the instance with
 * the first, whose attach failed, was refused with "left part set up" (an INTERNAL_ERROR, "report this croft bug") although it was the same
 * attach: the warehouse asks for the cause here and gives the lease that (db/warehouse.ts, the second real-lake trial; DESIGN.md D177).
 */
export function startFailure(instance: DuckDBInstance): unknown {
  return failedInstances.get(instance)?.error;
}
const configuring = new Map<string, Promise<unknown>>();

/**
 * Connect to an instance with the project time zone and the sandbox applied. The first connection to a
 * fresh instance configures and locks it; later connections verify it carries the same sandbox.
 */
export async function connect(instance: DuckDBInstance, spec: SandboxSpec, key: string): Promise<DuckDBConnection> {
  const conn = await instance.connect();
  try {
    // Serialize per instance: two first connections must not both try to configure it.
    const prev = configuring.get(key) ?? Promise.resolve();
    const mine = prev.catch(() => {}).then(() => applySandbox(instance, conn, spec, key));
    configuring.set(key, mine);
    try {
      await mine;
    } finally {
      if (configuring.get(key) === mine) configuring.delete(key);
    }
    return conn;
  } catch (e) {
    conn.disconnectSync();
    throw e;
  }
}

async function scalar(conn: DuckDBConnection, sql: string): Promise<unknown> {
  const reader = await conn.runAndReadAll(sql);
  return reader.getRowsJS()[0]?.[0];
}

async function applySandbox(instance: DuckDBInstance, conn: DuckDBConnection, spec: SandboxSpec, key: string): Promise<void> {
  const failed = failedInstances.get(instance);
  if (failed !== undefined) {
    throw new CroftError("INTERNAL_ERROR", {
      message: `the database ${key} was left part set up by a mode that failed to start (${failed.code}), so this instance cannot be used`,
      hint: "open a new DuckDB instance; report this croft bug if a caller reused this one",
    });
  }
  const dirs = allowedDirectories(spec);
  const paths = allowedPaths(spec);
  // The mode's identity (kind, access, catalog and bucket, folders) is in the fingerprint, so a read-only request never
  // gets an instance locked for writing; its credentials are compared by digest. Neither is a secret in the error.
  const fingerprint = JSON.stringify([spec.profile, spec.timezone, dirs, spec.memoryLimit ?? null, spec.threads ?? null, spec.optimizer ?? null, spec.mode ? modeIdentity(spec.mode) : null, paths]);
  const credentials = spec.mode ? modeCredentialDigest(spec.mode) : null;
  const locked = (await scalar(conn, "SELECT current_setting('lock_configuration')")) === true;
  if (locked) {
    if (configured.get(key) !== fingerprint || (configuredCredentials.get(key) ?? null) !== credentials) {
      throw new CroftError("INTERNAL_ERROR", {
        message: `the database ${key} is already open in this process with a different sandbox`,
        hint: "report this croft bug",
        details: { expected: fingerprint, actual: configured.get(key) ?? null, sameCredentials: (configuredCredentials.get(key) ?? null) === credentials },
      });
    }
    return;
  }
  try {
    await conn.run(`SET GLOBAL TimeZone = ${sqlString(spec.timezone)}`);
  } catch (e) {
    throw new CroftError("CONFIG_INVALID", {
      message: `unknown time zone ${JSON.stringify(spec.timezone)} in croft.json`,
      hint: "use an IANA name such as America/Los_Angeles or UTC",
      details: { duckdb: (e as Error).message },
    });
  }
  if (spec.memoryLimit) await conn.run(`SET GLOBAL memory_limit = ${sqlString(spec.memoryLimit)}`);
  if (spec.threads) await conn.run(`SET GLOBAL threads = ${Math.max(1, Math.floor(spec.threads))}`);
  // A global setting on DuckDB 2.0, so every later connection inherits it; the lock refuses changing it after.
  if (spec.optimizer === false) await conn.run("SET GLOBAL enable_optimizer = false");
  // A mode loads its extensions, attaches and starts what it serves now: DuckDB refuses each of them once outside
  // access is off (D118). Its extension files are fetched from DuckDB first if this machine lacks them (D195): the one
  // place an open fetches, and before the lock. The check has no effect on the instance, so a refusal (a missing file, a profile the mode
  // does not fit) leaves it clean and a retry can succeed. Once the mode starts, any failure leaves the instance part
  // set up, and the instance is marked failed.
  const files = spec.mode ? await prepareMode(spec.mode, spec.profile) : null;
  const folder = lakeFolder(spec.mode);
  if (folder) noteLakeFolder(folder);
  try {
    if (spec.mode) await startMode(conn, spec.mode, files!);
    if (paths.length) await conn.run(`SET allowed_paths = [${paths.map(sqlString).join(", ")}]`);
    await conn.run(`SET allowed_directories = [${dirs.map(sqlString).join(", ")}]`);
    await conn.run("SET enable_external_access = false");
    await conn.run("SET lock_configuration = true");
  } catch (e) {
    if (spec.mode) failedInstances.set(instance, { code: e instanceof CroftError ? e.code : "error", error: e });
    throw e;
  }
  configured.set(key, fingerprint);
  if (credentials !== null) configuredCredentials.set(key, credentials);
}

/** The sandbox fingerprint recorded for an instance key; for tests and diagnostics. */
export function sandboxOf(key: string): string | undefined {
  return configured.get(key);
}

export interface LockConflict { path: string | null; program: string | null; pid: number | null }

/** Parse DuckDB's lock error: `Could not set lock on file "<db>": Conflicting lock is held in <program> (PID n)`, or
 *  `… held in PID n` when DuckDB could not name the program, as while the holder is being killed [V] (croft serve
 *  releases the file by killing its query worker): the PID is known, the program is not. */
export function lockConflict(err: unknown): LockConflict | null {
  const msg = err instanceof Error ? err.message : String(err);
  if (!/Could not set lock on file|Conflicting lock is held/.test(msg)) return null;
  const file = msg.match(/Could not set lock on file "([^"]+)"/)?.[1] ?? null;
  const held = msg.match(/Conflicting lock is held in (?:(.+?) \(PID (\d+)\)|PID (\d+)\b)/);
  const pid = held?.[2] ?? held?.[3];
  return { path: file, program: held?.[1] ?? null, pid: pid !== undefined ? Number(pid) : null };
}

/**
 * DB_NEWER_FORMAT (details.kind "storage") for DuckDB's refusal of a file a newer DuckDB made ("Trying to read a
 * database file with version number 999, but we can only read versions between 64 and 68. The database file was
 * created with an newer version of DuckDB." [V: 1.5.5 on a 2.0 file]); null for any other error. `database` is the
 * file; with `stateDir`, the newest pre-upgrade backup in it is named, the way back to the older croft.
 */
export function newerStorage(err: unknown, o: { database: string; stateDir?: string }): CroftError | null {
  const msg = err instanceof Error ? err.message : String(err);
  if (!/database file with version number|created with an? newer version of DuckDB/.test(msg)) return null;
  const backup = o.stateDir ? newestBackup(o.stateDir) : null;
  return new CroftError("DB_NEWER_FORMAT", {
    message: `${o.database} was written by a newer DuckDB than this croft's (${DUCKDB_VERSION}); it cannot read the file`,
    hint: backup
      ? `use the croft that wrote it (the project's pinned version); to go back to this croft, restore the backup made before the upgrade: ${backup}`
      : "use the croft that wrote it: the project pins its version in package.json (bun install there)",
    retryable: false,
    details: { kind: "storage", database: o.database, duckdbVersion: DUCKDB_VERSION, duckdb: msg.split("\n")[0], backup },
  });
}

/** The newest pre-upgrade backup in <stateDir>/backups (db/backup.ts names them <stamp>-<from>-to-<to>.duckdb). */
function newestBackup(stateDir: string): string | null {
  try {
    const names = readdirSync(join(stateDir, "backups")).filter((n) => /^\d{8}T\d{6}(?:\.\d+)?Z-.+-to-.+\.duckdb$/.test(n)).sort();
    return names.length ? join(stateDir, "backups", names[names.length - 1]!) : null;
  } catch {
    return null;
  }
}

/** True for DuckDB's sandbox refusal ("file system operations are disabled by configuration"). */
export function isSandboxDenial(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("Permission Error") && /disabled (by|through) configuration/.test(msg);
}

/** Map a sandbox refusal to QUERY_PATH_DENIED; other errors are returned unchanged. */
export function mapSandboxError(err: unknown, profile: Profile): unknown {
  if (!isSandboxDenial(err)) return err;
  const msg = (err as Error).message;
  const path = msg.match(/Cannot access (?:file|directory) "([^"]+)"/)?.[1];
  const where = profile === "serve" ? "croft's read server reads tables only" : profile === "query" ? "croft query reads files only under files/" : "croft can only reach the project's files/ and state folders";
  return new CroftError("QUERY_PATH_DENIED", {
    message: path ? `cannot read ${path}: ${where}` : where,
    hint: profile === "serve" ? "query tables, not files" : "move the file under files/, or load it with a file ingest",
    details: { duckdb: msg.split("\n")[0] },
  });
}
