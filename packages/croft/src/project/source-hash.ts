// A new Bun is not an edit (DESIGN.md D218).
//
// A TypeScript asset's code hash is a hash of what Bun.build prints (ts-asset.ts), and Bun versions print the same
// code differently. So beside each code hash croft records the source hash it was made from, a hash of the bytes of
// every file the build reads and of what each of its imports loaded, and the Bun that made it. When the code hash of an asset is not one croft has stored
// for it (what built its table, what a person approved), and the stored hash has a record with the same source made
// by another Bun, the code is the same code: croft goes on calling it by the stored hash. Nothing else changes, so
// nothing is rebuilt, held or warned about, and two machines on two Buns write the same hash to their lake.
//
// One code hash is made from more than one source (a comment edit prints the same), so a record is every source seen
// for it, each with the Bun that printed it, and none goes stale by being replaced. The records are runs.sqlite's
// code_sources, and in a lake also rows of _croft.meta (`source.<code hash>`), which is how one machine knows what
// another's hash was made from; a hash this machine's Bun did not print is asked about whenever the lake is read.
// croft 0.6.0 reads past the rows.
//
// It never says "the same" about what it cannot see: sourceHash() is null then, and a null equals nothing.
//
// Commands that must load without the DuckDB binding import this file (status, lake-mirror), so what brings DuckDB in
// (the bundler's file, the bookkeeping) is imported where it is used.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import type { Sql } from "../core/types.ts";
import { RUNS_DB_FILE, RunsDb } from "../history/runs-db.ts";
import { loadProject } from "./root.ts";
import { nearest, settingsOf } from "./tsconfig.ts";
import type { BundleResult, TsProject } from "./ts-asset.ts";

/** The key prefix of the source records in a lake's `_croft.meta`. */
export const SOURCE_KEY = "source.";

/** A source a code hash was made from, and the Bun that printed the one from the other ("bun 1.4.5"). The source is
 *  "" where this Bun printed the hash and the source could not be told. */
export type Fact = [sourceHash: string, engine: string];

/** The newest facts kept for one code hash: one per edit that printed the same, per Bun. */
const KEPT = 32;

export const bunEngine = (): string => `bun ${Bun.version}`;

/** A code hash's facts in runs.sqlite: one is kept in the table's two columns, more as a list in the first. */
export function factsOf(db: Pick<RunsDb, "codeSource">, codeHash: string): Fact[] {
  const row = db.codeSource(codeHash);
  if (!row) return [];
  return row.sourceHash.startsWith("[") ? factsIn(row.sourceHash) : [[row.sourceHash, row.engine]];
}

function factsIn(text: string | null): Fact[] {
  try {
    const list = JSON.parse(text ?? "") as unknown;
    return Array.isArray(list) ? list.filter((f): f is Fact => Array.isArray(f) && typeof f[0] === "string" && typeof f[1] === "string") : [];
  } catch {
    return [];
  }
}

/** `had` and what `more` adds to it, newest last; null when it adds nothing. */
function added(had: readonly Fact[], more: readonly Fact[]): Fact[] | null {
  const key = ([source, engine]: Fact) => `${engine} ${source}`;
  const there = new Set(had.map(key));
  const fresh = more.filter((f) => !there.has(key(f)));
  return fresh.length === 0 ? null : [...had, ...fresh].slice(-KEPT);
}

/** Add to what runs.sqlite has for a code hash. Nothing is ever replaced: what was once printed from a source stays so. */
function keep(db: Pick<RunsDb, "codeSource" | "noteCodeSource">, codeHash: string, more: readonly Fact[]): void {
  const all = added(factsOf(db, codeHash), more);
  if (!all) return;
  const [source, engine] = all.at(-1)!;
  db.noteCodeSource(codeHash, all.length === 1 ? source : JSON.stringify(all), engine);
}

/** Whether this Bun has printed the code hash: then what it prints now is all there is to compare, and no lake is asked. */
const printedHere = (db: Pick<RunsDb, "codeSource">, codeHash: string) => factsOf(db, codeHash).some(([, engine]) => engine === bunEngine());

/** Whether `codeHash` is what another Bun printed from `source`. Where this Bun has itself printed it from that
 *  source, a build that prints something else now differs in something the source does not cover. */
function otherBunPrinted(db: Pick<RunsDb, "codeSource">, codeHash: string, source: string): boolean {
  const of = factsOf(db, codeHash).filter(([s]) => s === source);
  return of.length > 0 && !of.some(([, engine]) => engine === bunEngine());
}

const SCANNED = new Set([".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".jsx"]);
// An import() or require() of anything but a literal loads a file the build never read. A match in a comment or a
// string costs no more than a false "edited".
const COMPUTED = /(?<![.\w$])(?:import|require)\s*\((?!\s*(?:"[^"\\\n]*"|'[^'\\\n]*'|`[^`$\\]*`)\s*[,)])/;
/** The `with { type }` values that only say how to read a file. Any other attribute is one croft cannot judge. */
const READ_AS = new Set(["json", "jsonc", "toml", "yaml", "text", "file"]);
/** What Bun puts into the code it builds besides the files: these two as the process started with them. */
const INLINED = [process.env.BUN_ENV ?? null, process.env.NODE_ENV ?? null];
/** Bun keeps the tsconfig.json and package.json it has read for as long as the process lives. */
const STARTED = performance.timeOrigin;
/** File times are coarse on some systems: a file touched this close before the build may have changed during it. */
const SLACK_MS = 10;

/**
 * The hash of everything Bun.build reads and resolves to make `entry`'s code: its files (the build's own list, and
 * every file the import scan reaches), what each import loaded, the tsconfig and package.json settings, the installed
 * versions of its packages, BUN_ENV and NODE_ENV and the project time zone. It does not depend on the Bun that
 * computes it. `bundle` is the build the code hash was made from, and `since` the moment before it: null when
 * something cannot be seen, or a file changed since then (the two would not be of one source), or a setting changed
 * while this process lived (Bun may still go by the old one).
 */
export async function sourceHash(entry: string, project: TsProject, since: number, bundle?: BundleResult): Promise<string | null> {
  try {
    const ts = await import("./ts-asset.ts");
    const built = bundle ?? await ts.bundleTs(entry);
    // Without the build's list of what it read, what each import loaded is not known.
    if (!built.ok || built.inputs.length === 0) return null;
    const root = realpathSync(project.root);
    const first = realpathSync(entry);
    // The asset's own name is not its code: a renamed file is matched by its hashes (ASSET_RENAMED).
    const name = (file: string) => file === first ? "entry" : label(root, file);
    const files = new Set<string>([first]);
    const loads = new Set<string>();
    const packages = new Map<string, string | null>();
    // The asset's build, and one of each file an import of the project's own loads (ts-asset.ts).
    for (const [top, of] of [[first, built] as const, ...built.parts.map((part) => [part.entry, part] as const)]) {
      // Without the build's list of what it read, what each import loaded is not known.
      if (of.inputs.length === 0) return null;
      // A package imported both as a macro and not is left in the output, so only a build with macros off tells. That
      // is one more build, made only where a package besides croft is imported.
      const packaged = of.edges.some((e) => e.external && e.kind === "import-statement" && !ts.isBuiltin(e.specifier) && e.specifier !== "@zabaca/croft");
      if (packaged && !(await ts.bundlesWithoutMacros(top))) return null;
      const imported = new Set(of.imports);
      const importedFrom: Record<string, string> = { ...of.importedFrom };
      // What the build took to a file: the scan asks Bun about no other name that is not a relative path, since
      // asking about one that is nowhere makes Bun fetch a package of that name.
      const bundled = new Set(of.edges.filter((e) => !e.external).map((e) => `${realpathSync(e.importer)}\0${e.specifier}`));
      for (const input of [top, ...of.inputs]) {
        const file = realpathSync(input);
        files.add(file);
        if (!SCANNED.has(extname(file))) continue;
        const graph = ts.scanImportGraph(file, root, bundled);
        if (graph.unscanned.length) return null;
        for (const f of graph.files) files.add(realpathSync(f));
        for (const ref of graph.packages) {
          // A "#subpath" import neither the scan nor the build could follow.
          if (ref.specifier.startsWith("#") && !of.stands[ref.specifier]) return null;
          imported.add(ref.specifier);
          importedFrom[ts.packageName(ref.specifier)] ??= dirname(ref.from);
        }
      }
      const own = new Map(of.own.map((o) => [`${o.importer}\0${o.kind}\0${o.specifier}`, o]));
      for (const o of of.own) if (o.file) files.add(o.file);

      const kept = new Set(of.imports);
      for (const e of of.edges) {
        if (Object.entries(e.attributes ?? {}).some(([k, v]) => k !== "type" || !READ_AS.has(v))) return null;
        const from = realpathSync(e.importer);
        let to: string;
        if (!e.external) {
          // Where Bun did not say what was loaded, its resolver is asked, and the answer must be a file the build read.
          const file = realpathSync(e.path ?? Bun.resolveSync(e.specifier, dirname(from)));
          if (!files.has(file)) return null;
          to = name(file);
        }
        else if (ts.isBuiltin(e.specifier)) to = "builtin";
        else {
          // Left for the run to load. An import the output no longer has is a macro or one nothing uses, and the two
          // look alike here.
          if (e.kind === "import-statement" && !kept.has(e.specifier)) return null;
          const mine = own.get(`${from}\0${e.kind}\0${e.specifier}`);
          if (mine) to = mine.file ? name(mine.file) : mine.stands;
          // So is any "#…" or relative one the project's own was not found for, which a build never leaves to the run.
          else if (/^[#./]|:/.test(e.specifier) || !ts.isInstalled(ts.packageName(e.specifier), dirname(from))) return null;
          else to = "package";
        }
        // Not the attributes: they are in the file's bytes, and Bun versions differ in which they name.
        loads.add(JSON.stringify([name(from), e.specifier, e.kind, to]));
      }
      for (const [pkg, version] of Object.entries(ts.packageVersions([...imported], top, importedFrom))) packages.set(`${name(realpathSync(top))}\0${pkg}`, version);
    }

    const configs = configFiles(files, (specifier, from) => ts.isInstalled(ts.packageName(specifier), from));
    if (!configs) return null;
    const bunfig = join(root, "bunfig.toml");
    if (existsSync(bunfig)) configs.set(bunfig, readFileSync(bunfig, "utf8"));
    const parts: [string, string][] = [];
    for (const file of files) {
      const bytes = readFileSync(file);
      if (SCANNED.has(extname(file)) && COMPUTED.test(bytes.toString("utf8"))) return null;
      parts.push([name(file), sha(bytes)]);
    }
    for (const [path, content] of configs) parts.push([label(root, path), sha(content)]);
    parts.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    // Asked after the reading, so that a change made during it is seen too.
    const changed = (path: string, after: number) => {
      const s = statSync(path);
      return Math.max(s.mtimeMs, s.ctimeMs) > after - SLACK_MS;
    };
    if ([...files].some((f) => changed(f, since)) || [...configs.keys()].some((f) => changed(f, Math.min(since, STARTED)))) return null;

    return sha(JSON.stringify({ v: 1, timezone: project.timezone, env: INLINED, packages: [...packages].sort(), files: parts, loads: [...loads].sort() }));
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
function configFiles(files: ReadonlySet<string>, installed: (specifier: string, from: string) => boolean): Map<string, string> | null {
  const out = new Map<string, string>();
  for (const dir of new Set([...files].map(dirname))) {
    if (dir.split(sep).includes("node_modules")) continue;
    const settings = settingsOf(dir, installed);
    if (!settings?.complete) return null;
    for (const [path, text] of settings.files) out.set(path, text);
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

/** The records this process has made, by the project's state folder, for its next commit in a lake to share. */
const made = new Map<string, Map<string, Fact>>();

/**
 * The code hash of the asset at `entry`, whose build printed `native`: `native` itself, or the stored hash of the
 * same source built by another Bun (what built the asset's table, else what a person approved; for a name the
 * catalog does not know, any built one, so that a rename is still found). A `native` hash is recorded with its
 * source. A project with no run history has nothing stored and nothing to record. `reading` is the build `native`
 * was printed by and the moment before it.
 */
export async function recordedCodeHash(native: string, entry: string, project: TsProject,
  reading: { since: number; bundle: BundleResult }): Promise<string> {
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
      const source = () => (computed ??= sourceHash(entry, project, reading.since, reading.bundle));
      for (const was of stored) {
        if (!was) continue;
        if (was === native) break;
        // Nothing another Bun printed from any source: no build of the source hash is due.
        if (!factsOf(db, was).some(([, by]) => by !== engine)) continue;
        const now = await source();
        if (now === null || !otherBunPrinted(db, was, now)) continue;
        // What this Bun printed is that source too: a lake's history may hold it as the hash of a run (D216).
        keep(db, native, [[now, engine]]);
        // A person's approval of this source, under either Bun's name for it, goes with the name used from here on.
        const approved = db.approvedCode(name);
        if (approved && approved !== was && (approved === native || factsOf(db, approved).some(([s]) => s === now))) db.approveCode(name, was);
        return was;
      }
      const now = await source();
      if (now !== null) {
        keep(db, native, [[now, engine]]);
        // Kept under the folder's real path, as a warehouse names it (db/connect.ts canonicalPath).
        const folder = realpathSync(stateDir);
        made.set(folder, (made.get(folder) ?? new Map<string, Fact>()).set(native, [now, engine]));
      } else if (!printedHere(db, native)) {
        // No source to compare, but this Bun printed it: a lake need not be asked what it was made from.
        keep(db, native, [["", engine]]);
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
  const y = factsOf(db, b);
  return factsOf(db, a).some(([source, engine]) => source !== "" && y.some(([s, e]) => s === source && e !== engine));
}

// ---------------------------------------------------------------------------------------------------
// Sharing the records through a lake

/** Whether this process has a record of the project's for a commit to share, so that its read of `_croft.meta` asks
 *  for those there too. */
export const hasSourcesToShare = (stateDir: string): boolean => made.has(stateDir);

/**
 * The rows of `_croft.meta` for a commit on the project's lake to write: what this process has made that `rows`, what
 * it read there, lack, added to what they have. A file warehouse gets none: it has one machine, whose runs.sqlite has
 * them.
 */
export function sourcesToShare(stateDir: string, rows: readonly { key: string; value: string | null }[]): [key: string, value: string][] {
  const there = new Map(rows.map((r) => [r.key, r.value]));
  return [...made.get(stateDir) ?? []].flatMap(([hash, fact]) => {
    const key = `${SOURCE_KEY}${hash}`;
    const all = added(factsIn(there.get(key) ?? null), [fact]);
    return all ? [[key, JSON.stringify(all)] as [string, string]] : [];
  });
}

/**
 * While the mirror is filled from the lake: add the lake's records to this machine's, and move a person's approval to
 * the hash the lake now records for the asset when it is the approved source built by another Bun. `_croft.meta` costs
 * a round trip to read, so it is asked only about TypeScript hashes this machine's Bun did not print: those another
 * machine or an earlier Bun did, whose record may have gained a source since it was last read.
 */
export async function adoptLakeSources(sql: Sql, stateDir: string,
  entries: readonly { asset: string; kind: string; codeHash: string | null }[]): Promise<void> {
  if (entries.length === 0) return;
  const db = RunsDb.open(stateDir);
  try {
    const ask = [...new Set(entries.flatMap((e) => e.kind === "sql" ? [] : [e.codeHash, db.approvedCode(e.asset)]))]
      .filter((h): h is string => !!h && !printedHere(db, h));
    const rows = ask.length === 0 ? [] : await sql.all<{ key: string; value: string | null }>(
      `SELECT key, value FROM _croft.meta WHERE key IN (${ask.map((_, i) => `$${i + 1}`).join(", ")})`, ask.map((h) => `${SOURCE_KEY}${h}`));
    db.transaction(() => {
      for (const row of rows) keep(db, row.key.slice(SOURCE_KEY.length), factsIn(row.value));
      for (const { asset, codeHash } of entries) {
        const approved = db.approvedCode(asset);
        if (codeHash && approved && approved !== codeHash && sameSource(db, approved, codeHash)) db.approveCode(asset, codeHash);
      }
    });
  } finally {
    db.close();
  }
}
