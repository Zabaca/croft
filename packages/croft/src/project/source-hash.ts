// A new Bun is not an edit (DESIGN.md D218).
//
// A TypeScript asset's code hash is a hash of what Bun.build prints (ts-asset.ts), and Bun versions print the same
// code differently. So beside each code hash croft records the source hash it was made from, a hash of the bytes of
// every file the build reads, and the Bun that made it. When the code hash of an asset is not one croft has stored
// for it (what built its table, what a person approved), and the stored hash has a record with the same source made
// by another Bun, the code is the same code: croft goes on calling it by the stored hash. Nothing else changes, so
// nothing is rebuilt, held or warned about, and two machines on two Buns write the same hash to their lake.
//
// The records are runs.sqlite's code_sources, and in a lake also rows of _croft.meta (`source.<code hash>`), which
// is how one machine knows what another's hash was made from. croft 0.6.0 reads past them.
//
// It never says "the same" about what it cannot see: sourceHash() is null then, and a null equals nothing.
//
// Commands that must load without the DuckDB binding import this file (status, lake-mirror), so what brings DuckDB in
// (the bundler's file, the bookkeeping) is imported where it is used.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Sql } from "../core/types.ts";
import { RUNS_DB_FILE, RunsDb } from "../history/runs-db.ts";
import { loadProject } from "./root.ts";
import type { TsProject } from "./ts-asset.ts";

/** The key prefix of the source records in a lake's `_croft.meta`. */
export const SOURCE_KEY = "source.";

/** What a code hash was made from. */
export interface SourceRecord {
  sourceHash: string;
  /** "bun 1.4.5". */
  engine: string;
}

export const bunEngine = (): string => `bun ${Bun.version}`;

const SCANNED = new Set([".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".jsx"]);
// What a file can do that the build's list of files does not cover. `with { type: "macro" }` and "macro:…" run code
// while Bun builds, so what it prints depends on more than files. An import() or require() of anything but a literal
// loads a file the build never read. A match in a comment or a string costs no more than a false "edited".
const UNSEEN = [
  /\btype\s*:\s*["'`]macro["'`]|["'`]macro:/,
  /(?<![.\w$])(?:import|require)\s*\((?!\s*(?:"[^"\\\n]*"|'[^'\\\n]*'|`[^`$\\]*`)\s*[,)])/,
];
/** File times are coarse on some systems: a file touched this close before the build may have changed during it. */
const SLACK_MS = 10;

/**
 * The hash of everything Bun.build reads to make `entry`'s code: its files (the build's own list, and every file the
 * import scan reaches), the tsconfig and package.json settings that decide what an import means, the installed
 * versions of its packages and the project time zone. It does not depend on the Bun that computes it. null when
 * something cannot be seen, or a file changed since `since` (the moment before the code hash was built): the two
 * would not be of one source.
 */
export async function sourceHash(entry: string, project: TsProject, since: number): Promise<string | null> {
  try {
    const { bundleTs, packageName, packageVersions, scanImportGraph } = await import("./ts-asset.ts");
    const bundle = await bundleTs(entry, { inputs: true });
    if (!bundle.ok || !bundle.inputs) return null;
    const root = realpathSync(project.root);
    const first = realpathSync(entry);
    const files = new Set<string>([first]);
    const imported = new Set(bundle.imports);
    const importedFrom: Record<string, string> = { ...bundle.importedFrom };
    for (const input of [first, ...bundle.inputs]) {
      if (!existsSync(input)) return null;
      const file = realpathSync(input);
      files.add(file);
      if (!SCANNED.has(extname(file))) continue;
      const graph = scanImportGraph(file, root);
      if (graph.unscanned.length) return null;
      for (const f of graph.files) files.add(realpathSync(f));
      for (const ref of graph.packages) {
        // A "#subpath" import the scan could not follow to a file.
        if (ref.specifier.startsWith("#")) return null;
        imported.add(ref.specifier);
        importedFrom[packageName(ref.specifier)] ??= dirname(ref.from);
      }
    }

    const configs = configFiles(files);
    if (!configs) return null;
    for (const path of [...files, ...configs.keys()]) {
      const s = statSync(path);
      if (Math.max(s.mtimeMs, s.ctimeMs) > since - SLACK_MS) return null;
    }

    const parts: [string, string][] = [];
    for (const file of files) {
      const bytes = readFileSync(file);
      if (SCANNED.has(extname(file)) && UNSEEN.some((r) => r.test(bytes.toString("utf8")))) return null;
      // The asset's own name is not its code: a renamed file is matched by its hashes (ASSET_RENAMED).
      parts.push([file === first ? "entry" : label(root, file), sha(bytes)]);
    }
    for (const [path, content] of configs) parts.push([label(root, path), sha(content)]);
    const bunfig = join(root, "bunfig.toml");
    if (existsSync(bunfig)) parts.push(["bunfig", sha(readFileSync(bunfig))]);
    parts.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

    const packages = Object.entries(packageVersions([...imported], first, importedFrom)).sort();
    return sha(JSON.stringify({ v: 1, timezone: project.timezone, packages, files: parts }));
  } catch {
    return null;
  }
}

const sha = (data: string | Uint8Array): string => new Bun.CryptoHasher("sha256").update(data).digest("hex");

/** A file's name, the same on every machine: inside the project from its root; in a linked package from the
 *  package's folder, wherever that is checked out. */
function label(root: string, file: string): string {
  const posix = (p: string) => p.split(sep).join("/");
  if (file.startsWith(root + sep)) return `p/${posix(relative(root, file))}`;
  for (let dir = dirname(file); dirname(dir) !== dir; dir = dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (!existsSync(manifest)) continue;
    const name = (JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown }).name;
    if (typeof name === "string") return `l/${name}/${posix(relative(dir, file))}`;
  }
  return `o/${posix(relative(root, file))}`;
}

/** The package.json fields that decide what an import loads or how it is compiled. A new dependency or script is
 *  not one: package versions are counted by themselves. */
const MANIFEST_FIELDS = ["name", "type", "imports", "exports", "main", "module", "sideEffects"] as const;

/** For each folder the code is in, its nearest tsconfig.json or jsconfig.json (with what that extends) and its
 *  nearest package.json: path to the part of it that counts. null when one cannot be read. */
function configFiles(files: ReadonlySet<string>): Map<string, string> | null {
  const out = new Map<string, string>();
  const nearest = (dir: string, names: readonly string[]): string | null => {
    for (let cur = dir; ; cur = dirname(cur)) {
      for (const n of names) if (existsSync(join(cur, n))) return join(cur, n);
      if (dirname(cur) === cur) return null;
    }
  };
  const tsconfig = (path: string): boolean => {
    if (out.has(path)) return true;
    const text = readFileSync(path, "utf8");
    out.set(path, text);
    // JSON with comments and trailing commas, strings left as they are.
    const json = text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_m, s: string | undefined) => s ?? "")
      .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_m, s: string | undefined) => s ?? "");
    const base = (JSON.parse(json || "{}") as { extends?: unknown }).extends;
    for (const e of base === undefined ? [] : Array.isArray(base) ? base : [base]) {
      if (typeof e !== "string") return false;
      let next: string;
      if (e.startsWith(".") || isAbsolute(e)) {
        next = resolve(dirname(path), e);
        if (!existsSync(next) || statSync(next).isDirectory()) next = `${next}.json`;
      } else {
        next = Bun.resolveSync(extname(e) ? e : `${e}/tsconfig.json`, dirname(path));
      }
      if (!tsconfig(next)) return false;
    }
    return true;
  };
  for (const dir of new Set([...files].map(dirname))) {
    if (dir.split(sep).includes("node_modules")) continue;
    const config = nearest(dir, ["tsconfig.json", "jsconfig.json"]);
    if (config && !tsconfig(config)) return null;
    const manifest = nearest(dir, ["package.json"]);
    if (manifest && !out.has(manifest)) {
      const all = JSON.parse(readFileSync(manifest, "utf8")) as Record<string, unknown>;
      out.set(manifest, JSON.stringify(MANIFEST_FIELDS.map((f) => all[f] ?? null)));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// The code hash a command goes by

/** The records this process has made, for the next commit in a lake to share (shareSources). */
const made = new Map<string, SourceRecord>();

/**
 * The code hash of the asset at `entry`, whose build printed `native`: `native` itself, or the stored hash of the
 * same source built by another Bun (what built the asset's table, else what a person approved; for a name the
 * catalog does not know, any built one, so that a rename is still found). A `native` hash is recorded with its
 * source. A project with no run history has nothing stored and nothing to record.
 */
export async function recordedCodeHash(native: string, entry: string, project: TsProject, since: number): Promise<string> {
  try {
    const stateDir = loadProject({ root: project.root }).paths.stateDir;
    if (!existsSync(join(stateDir, RUNS_DB_FILE))) return native;
    const { allCatalog, getCatalog } = await import("../history/catalog.ts");
    const db = RunsDb.open(stateDir);
    try {
      const name = basename(entry, extname(entry));
      let stored = [getCatalog(db, name)?.codeHash, db.approvedCode(name)];
      if (!stored.some(Boolean)) stored = allCatalog(db).map((c) => c.codeHash);
      const engine = bunEngine();
      let computed: Promise<string | null> | undefined;
      const source = () => (computed ??= sourceHash(entry, project, since));
      for (const was of stored) {
        if (!was) continue;
        if (was === native) break;
        const record = db.codeSource(was);
        if (record && record.engine !== engine && (await source()) === record.sourceHash) return was;
      }
      const now = await source();
      if (now !== null) {
        const record = db.codeSource(native);
        if (record?.sourceHash !== now || record.engine !== engine) db.noteCodeSource(native, now, engine);
        made.set(native, { sourceHash: now, engine });
      }
      return native;
    } finally {
      db.close();
    }
  } catch {
    // An unreadable project or run history: the hash is what the build printed, as it always was.
    return native;
  }
}

/** Whether two code hashes are one source built by two Buns, as far as this machine has recorded. */
export function sameSource(db: Pick<RunsDb, "codeSource">, a: string, b: string): boolean {
  const x = db.codeSource(a);
  const y = db.codeSource(b);
  return !!x && !!y && x.engine !== y.engine && x.sourceHash === y.sourceHash;
}

// ---------------------------------------------------------------------------------------------------
// Sharing the records through a lake

const RECORDS_SQL = `SELECT key, value FROM _croft.meta WHERE starts_with(key, '${SOURCE_KEY}')`;

function parse(value: string | null): SourceRecord | null {
  try {
    const r = JSON.parse(value ?? "") as Partial<SourceRecord>;
    return typeof r.sourceHash === "string" && typeof r.engine === "string" ? { sourceHash: r.sourceHash, engine: r.engine } : null;
  } catch {
    return null;
  }
}

/**
 * In a commit's transaction on a lake: write the records this process has made that the lake lacks. A row that says
 * the same source is left as it is, whichever Bun wrote it, so two machines do not rewrite it by turns. A file
 * warehouse gets none: it has one machine, whose runs.sqlite has them.
 */
export async function shareSources(tx: Sql): Promise<void> {
  if (made.size === 0) return;
  const { bookkeepingOf, inLake } = await import("../db/bookkeeping.ts");
  if (!(await inLake(tx))) return;
  const there = new Map((await tx.all<{ key: string; value: string | null }>(RECORDS_SQL)).map((r) => [r.key, parse(r.value)]));
  const bk = await bookkeepingOf(tx);
  for (const [hash, record] of made) {
    const key = `${SOURCE_KEY}${hash}`;
    if (there.get(key)?.sourceHash === record.sourceHash) continue;
    await bk.upsert("meta", { key: "$1", value: "$2" }, [key, JSON.stringify(record)]);
  }
}

/**
 * While the mirror is filled from the lake: keep the lake's records, and move a person's approval to the hash the
 * lake now records for the asset when it is the approved source built by another Bun.
 */
export async function adoptLakeSources(sql: Sql, stateDir: string,
  entries: readonly { asset: string; codeHash: string | null }[]): Promise<void> {
  if (entries.length === 0) return;
  const rows = await sql.all<{ key: string; value: string | null }>(RECORDS_SQL);
  if (rows.length === 0) return;
  const db = RunsDb.open(stateDir);
  try {
    db.transaction(() => {
      for (const row of rows) {
        const hash = row.key.slice(SOURCE_KEY.length);
        const record = parse(row.value);
        const known = db.codeSource(hash);
        if (record && (known?.sourceHash !== record.sourceHash || known.engine !== record.engine)) {
          db.noteCodeSource(hash, record.sourceHash, record.engine);
        }
      }
      for (const { asset, codeHash } of entries) {
        const approved = db.approvedCode(asset);
        if (codeHash && approved && approved !== codeHash && sameSource(db, approved, codeHash)) db.approveCode(asset, codeHash);
      }
    });
  } finally {
    db.close();
  }
}
