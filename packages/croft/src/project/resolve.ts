// Resolving a project (DESIGN.md §3 "Layout and naming", §3c "Dependencies", §3f, §10 ResolvedAsset): every
// asset discovered, loaded and checked statically, and the graph over them. No warehouse is opened: SQL is
// parsed on a private in-memory DuckDB, and TS assets are imported in isolation (project/ts-asset.ts). The
// planner, validate, status, describe and context all start from here.
//
// resolveProject, in order:
// 1. discover assets/ (project/discover.ts) and pick the selection (selectAssets: names or globs; an unknown
//    name is USAGE_ERROR with a did-you-mean, a file discovery refused is that file's own problem);
// 2. load each asset: an SQL file through loadSqlAsset (header, one-SELECT gate, AST inputs, fingerprint), a TS
//    file through loadTsAsset (import scan, bundle, isolated import, config validation);
// 3. parse its checks and warnings (checks/parse.ts parseChecks) and vet them with DuckDB's parser
//    (analyzeChecks), which also gives the tables a check reads;
// 4. orderAfter = inputs ∪ the tables its blocking checks read, and buildGraph (project/graph.ts): the run order,
//    reads, readBy, downstream, upstream and CYCLE. A warning's tables do not order anything: it runs after the
//    commit and never blocks (§3f), so it reads them as they are (run/plan.ts skips one whose table is not built);
//    as an ordering edge it closed a cycle whenever it read a table downstream of its asset (§3c's own example);
// 5. an asset whose code hash differs from the one it was built with only because croft.json's timezone changed
//    gets timeZoneChanged (see "Time zone changes" below); an SQL asset whose code hash moved only because DuckDB
//    changed gets engineChanged, and approvalCarries when the code a person approved is the same source
//    (run/engine-change.ts).
//
// With selectors, a TS file whose text calls ingest() only (sniffKind) is imported when it is selected or
// needed before the selection (upstream of it, or read by its blocking checks: neededBy), and left unimported
// otherwise (`loaded: false`): an ingest reads no asset, so the graph does not need its code, and `croft run x`
// never runs the top-level code of unrelated ingests. Every SQL asset and every TS file that may be a transform is always
// loaded, since the graph needs their inputs.
//
// A scheduled run (`croft run --due`, importApproved) imports a TS file only when the code hash of its bundle,
// computed without running it, is the code a human last ran (§6 "The scheduler only runs code a human has run").
// Any other is resolved without its code (`notImported`): its kind and inputs are what the scheduler knows of it
// (its cached facts), else what its text shows, and the plan holds it.
//
// bindProject then binds every SQL asset in run order against empty tables with the columns the catalog mirror
// has (sql/bind.ts ShadowCatalog): output columns, bind problems, and the unoptimized plan's scans, which it adds
// to the inputs before building the graph again. The planner and validate use it.
//
// Also here, because resolving an asset decides them: selection (selectAssets) and write behavior (resolveWrite,
// behaviorLabel, behaviorWords, behaviorHash). run/plan.ts re-exports them.
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { DuckDBConnection } from "@duckdb/node-api";
import { analyzeChecks, parseChecks } from "../checks/parse.ts";
import { CroftError, isCode } from "../core/errors.ts";
import { captureImport, collectingSink, defaultOutputRedactor } from "../core/output.ts";
import type { AssetKind, Check, CursorType, Incremental, Problem, WriteMode } from "../core/types.ts";
import { openMemory } from "../db/connect.ts";
import { allCatalog, getCatalog } from "../history/catalog.ts";
import { RUNS_DB_FILE, RunsDb } from "../history/runs-db.ts";
import { losslessReviver } from "../load/stage.ts";
import type { ApprovedImports, StepKind } from "../run/plan.ts";
import { type EngineChange, engineChange } from "../run/engine-change.ts";
import { noteEngineChange, noteTimeZoneChange } from "../run/staleness.ts";
import { parseSchedule, type Schedule } from "../schedule/types.ts";
import { finiteJson } from "../sql/ast.ts";
import { type BindResult, ShadowCatalog } from "../sql/bind.ts";
import type { SelectAst } from "../sql/gate-core.ts";
import { type DiscoveredAsset, discoverAssets } from "./discover.ts";
import { ProjectEnv } from "./env.ts";
import { buildGraph, type Graph } from "./graph.ts";
import { hasLake, loadProject } from "./root.ts";
import { type LoadedSqlAsset, loadSqlAsset, sqlFingerprint } from "./sql-asset.ts";
import { didYouMean } from "./suggest.ts";
import { bundleTs, fingerprintOf, type LoadedTsAsset, loadTsAsset, normalizeBundle, type TsAssetSpec, tsFingerprint, type Unimportable } from "./ts-asset.ts";

export interface ResolveInput {
  root: string;
  /** The project time zone: part of every code hash. */
  timezone: string;
  /** Asset names or globs ('github_*'); omitted or empty selects every asset. */
  selectors?: readonly string[];
  /** A TS asset whose top-level code has not finished after this long is ASSET_INVALID (default 30 s). */
  importTimeoutMs?: number;
  /** Cursor types saved by earlier loads (the catalog mirror), for CURSOR_TYPE_MISMATCH at load time. */
  cursorTypes?: Readonly<Record<string, CursorType>>;
  /** Keep each TS asset's top-level console output in ResolvedAsset.output (a run's step log) instead of
   *  printing it on stderr, prefixed with the file and redacted (every other command). */
  keepOutput?: boolean;
  /** The code hash each asset was last built with (CatalogAsset.codeHash), or null: an asset whose hash differs
   *  only because croft.json's timezone changed gets ResolvedAsset.timeZoneChanged. Default: the catalog mirror's
   *  (runs.sqlite), when the project has one. */
  builtHashes?: (asset: string) => string | null;
  /** The command that was typed, again with other selectors: the did-you-mean fix of a mistyped name
   *  (selectAssets). Default: `croft run <selectors>`. */
  retry?: (selectors: readonly string[]) => string;
  /** A scheduled run: import a TS asset only when its bundle's code hash is `approved(asset)`; resolve any other
   *  without its code (ResolvedAsset.notImported), from `known(asset)` or its text. Absent: import as usual. */
  importApproved?: ApprovedImports;
  /** The project keeps its warehouse in a lake: the gate refuses what reaches past the tables (sql/gate-core.ts LAKE_REFUSED_FUNCTIONS).
   *  Default: found from croft.json at `root`. */
  lake?: boolean;
  /** Nothing of the project's run state is read: no engine change is looked for, and so runs.sqlite is not opened
   *  (testing/index.ts, whose builds must leave it as it is). */
  isolated?: boolean;
  /** TS assets that may not be imported, and why (LoadOptions.unimportable). */
  unimportable?: Unimportable;
}

export interface ResolvedProject {
  /** Every discovered asset, in name order, selected or not. */
  assets: ResolvedAsset[];
  /** The names the selectors pick, in name order: every asset without selectors. */
  selected: string[];
  /** Over every asset: order, reads, readBy, downstream, upstream, cycles. SQL inputs are the AST's; the
   *  unoptimized plan's scans come from the bind check (sql/bind.ts BindResult.planInputs), which needs the
   *  inputs' columns, so a caller that binds adds them and builds the graph again. */
  graph: Graph;
  /** Project-level problems: discovery's (NAME_INVALID, NAME_RESERVED, NAME_CONFLICT; all of them without
   *  selectors, else those about files a selector names), then one CYCLE per cycle. Each asset's own problems
   *  are on the asset. */
  problems: Problem[];
}

/** One asset as resolveProject() gives it (DESIGN.md §10 ResolvedAsset): discovered, loaded and checked statically
 *  (no warehouse). The planner, validate, status, describe and context start from it. A broken asset keeps the
 *  defaults (write "replace", no key, no inputs, no checks) and says why in `problems`. It lives here, not in
 *  core/types.ts, because it carries the loaded modules (LoadedTsAsset, LoadedSqlAsset). */
export interface ResolvedAsset {
  name: string;
  file: string;                                              // root-relative, "assets/open_issues.sql"
  path: string;                                              // absolute
  /** null: a TS file that did not load and whose text names neither ingest( nor transform( (sniffKind). */
  kind: AssetKind | null;
  /** false only for a TS ingest resolveProject did not import: selectors were given, it is neither selected
   *  nor upstream of the selection, and its text calls ingest() only. Nothing about it was checked. */
  loaded: boolean;
  /** Loaded, with no error-severity problem (its own or its checks'). */
  ok: boolean;
  /** The assets it reads: an SQL asset's AST relations (LoadedSqlAsset.astInputs; the bind check adds the
   *  unoptimized plan's scans), a TS transform's declared `inputs`, [] for an ingest. Names that are not assets
   *  stay (the bind check reports UNKNOWN_TABLE); the graph ignores them. */
  inputs: string[];
  /** inputs + the tables its blocking checks read in subqueries (they only order the steps, §3f). A warning's
   *  tables are not here: it runs after the commit, against the tables as they are. */
  orderAfter: string[];
  write: WriteMode; key: string[]; incremental: Incremental;
  /** Short label: "merge by id", "replace; key id", "append". */
  behavior: string;
  /** The behavior in plain words (describe, the catalog mirror). */
  words: string;
  /** Hash of write mode, key and cursor field: INGEST_CONFIG_CHANGED. */
  behaviorHash: string;
  /** Ingests only: the schedule as written and its 5-field cron (schedule/phrase.ts, §8). ts-asset.ts refused a
   *  schedule that does not parse (SCHEDULE_INVALID), so a loaded ingest with one always has both. */
  schedule?: Schedule;
  /** Its checks and warnings, parsed and vetted (checks/parse.ts), a key's implied unique and not_null first.
   *  An invalid one is left out and reported as CHECK_INVALID. */
  checks: Check[];
  pins: Record<string, { type: string; format?: string }>;
  /** Includes the project time zone. Absent when the code does not parse or bundle. */
  codeHash?: string;
  /** The code is the code its last build ran, and only croft.json's timezone changed since: `from` is the zone it
   *  was built in, `to` the project's now. It still rebuilds (code_changed), but nothing was edited. */
  timeZoneChanged?: { from: string; to: string };
  /** SQL: the source is the source its last build ran, and only DuckDB changed since (run/engine-change.ts). It
   *  still rebuilds (code_changed), but nothing was edited. */
  engineChanged?: EngineChange;
  /** SQL: the code a person approved (approved_code_hash) is this source under an older DuckDB, so the approval
   *  carries over to this code hash: the scheduler runs it, and the run approves this hash. */
  approvalCarries?: true;
  description?: string;
  /** TS: calls ctx.http, fetch or an HTTP package (TRANSFORM_MAKES_REQUESTS, the cost guard). */
  usesHttp?: boolean;
  /** Incremental TS transforms: LARGE_REPROCESS above this many pending input rows (the planner's default: 1000). */
  confirmAbove?: number;
  /** TS assets: the loaded module (definition and spec when it loaded without errors). */
  ts?: LoadedTsAsset;
  /** SQL assets: the loaded file (header, body, AST inputs, fingerprint). */
  sql?: LoadedSqlAsset;
  /** Load and check problems about this asset (discovery and CYCLE problems are the project's). */
  problems: Problem[];
  /** What its top-level code printed while it was imported (resolveProject keepOutput; unredacted). */
  output?: string[];
  /** ResolveInput.importApproved: its code is not the code a human last ran, so it was not imported. Its kind and
   *  inputs are what the scheduler knew of it (or its text showed); codeHash is its bundle's. */
  notImported?: true;
}

/**
 * Discover, select, load and check every asset of a project, and build the graph. Throws USAGE_ERROR (or the
 * named file's discovery problem) for a selector that names nothing; never throws for a problem with an asset,
 * which lands in that asset's `problems`.
 */
export async function resolveProject(input: ResolveInput): Promise<ResolvedProject> {
  // A lake project's SQL and checks are also kept from the lake's catalog, credentials and storage (D140).
  const i: ResolveInput = input.lake === undefined ? { ...input, lake: hasLake(input.root, input.isolated ? {} : process.env) } : input;
  const discovery = await discoverAssets(i.root);
  const names = discovery.assets.map((a) => a.name);
  const selectors = i.selectors ?? [];
  const selected = selectAssets(names, selectors, discovery.problems, i.retry ? { retry: i.retry } : {});
  // Asset output that escapes its import (a timer started at top level) reaches stderr redacted (core/output.ts).
  if (i.keepOutput) defaultOutputRedactor(() => (t) => ProjectEnv.load(i.root, {}, i.isolated ? { settings: {} } : {}).redact(t));

  let memory: Awaited<ReturnType<typeof openMemory>> | undefined;
  let conn: DuckDBConnection | undefined;
  const connection = async (): Promise<DuckDBConnection> => {
    memory ??= await openMemory({ timezone: i.timezone });
    conn ??= await memory.connect();
    return conn;
  };
  try {
    const byName = new Map<string, ResolvedAsset>();
    const load = async (a: DiscoveredAsset) => void byName.set(a.name, await resolveAsset(a, i, names, connection));
    const everything = selectors.length === 0;
    const chosen = new Set(selected);
    for (const a of discovery.assets) {
      if (everything || chosen.has(a.name) || sniffKind(a) !== "ingest") await load(a);
      else byName.set(a.name, notLoaded(a));
    }
    // What the selection needs first, through other assets, is loaded too (--upstream runs it): what it reads,
    // and the tables its blocking checks read. A file sniffed as an ingest that turns out to read assets (or to
    // have checks that do) brings them in on the next round.
    while (!everything) {
      const missing = neededBy(selected, (n) => byName.get(n)?.orderAfter ?? []).filter((n) => byName.get(n)?.loaded === false);
      if (missing.length === 0) break;
      for (const n of missing) await load(discovery.assets.find((a) => a.name === n)!);
    }
    const assets = discovery.assets.map((a) => byName.get(a.name)!);
    if (!i.isolated) await findTimeZoneChanges(assets, i, connection);
    if (!i.isolated) findEngineChanges(assets, i);
    const { graph, problems: cycles } = buildGraph(nodesOf(assets));
    return {
      assets,
      selected,
      graph,
      problems: [
        ...(everything ? discovery.problems : discovery.problems.filter((p) => selectors.some((sel) => problemsNamed(sel, [p]).length > 0))),
        ...cycles,
      ],
    };
  } finally {
    memory?.close();
  }
}

function nodesOf(assets: readonly ResolvedAsset[]) {
  return assets.map((a) => ({ name: a.name, inputs: a.inputs, orderAfter: a.orderAfter, file: a.file }));
}

/**
 * Every name that must run before any of `names`, directly or through others, by `after` (an asset's
 * orderAfter: its inputs and the tables its blocking checks read, §3f; Graph.upstream follows inputs only). `names`
 * excluded, in no particular order. Names `after` gives that are not assets come along; callers look them up.
 */
export function neededBy(names: readonly string[], after: (name: string) => readonly string[]): string[] {
  const seen = new Set<string>();
  const stack = [...names];
  while (stack.length) {
    for (const x of after(stack.pop()!)) {
      if (seen.has(x)) continue;
      seen.add(x);
      stack.push(x);
    }
  }
  for (const n of names) seen.delete(n);
  return [...seen];
}

// ---------------------------------------------------------------------------------------------------------
// Time zone changes (§8: "Changing timezone in croft.json rebuilds every transform")
//
// Every code hash includes the project time zone, and the zone an asset was built in is recorded nowhere. So
// when an asset's hash differs from the one it was built with, its code is hashed again in every zone Intl
// knows: a match proves the code is unchanged and only the zone moved. That costs a few milliseconds per asset
// whose hash differs (an SQL AST serialized once and hashed ~450 times, a TS asset bundled again), and nothing
// for the others. When the hash cannot be reproduced in the current zone, nothing is claimed.

/** The zones a project can have been built in: the IANA names Intl knows, and the spellings of UTC. */
let zones: string[] | undefined;
function candidateZones(): string[] {
  zones ??= [...new Set([...Intl.supportedValuesOf("timeZone"), "UTC", "Etc/UTC", "GMT", "Etc/GMT"])];
  return zones;
}

/** Each loaded asset's code hash as the catalog mirror records it: the default of ResolveInput.builtHashes. */
function mirrorHashes(root: string): (asset: string) => string | null {
  const hashes = new Map<string, string>();
  try {
    const stateDir = loadProject({ root }).paths.stateDir;
    if (existsSync(join(stateDir, RUNS_DB_FILE))) {
      const db = RunsDb.open(stateDir);
      try {
        for (const c of allCatalog(db)) if (c.codeHash) hashes.set(c.asset, c.codeHash);
      } finally {
        db.close();
      }
    }
  } catch {
    // No readable project or runs.sqlite: no build to compare with.
  }
  return (asset) => hashes.get(asset) ?? null;
}

/** Set timeZoneChanged on each asset whose code hash differs from its build's only by the time zone, and note
 *  it for run/staleness.ts (views made without the asset, as status makes them). */
async function findTimeZoneChanges(assets: readonly ResolvedAsset[], i: ResolveInput, connection: () => Promise<DuckDBConnection>): Promise<void> {
  const built = i.builtHashes ?? mirrorHashes(i.root);
  for (const a of assets) {
    const was = built(a.name);
    if (!a.loaded || !a.codeHash || !was || was === a.codeHash) continue;
    const hashIn = await rehasher(a, connection);
    if (!hashIn || hashIn(i.timezone) !== a.codeHash) continue;
    const from = candidateZones().find((z) => z !== i.timezone && hashIn(z) === was);
    if (from === undefined) continue;
    a.timeZoneChanged = { from, to: i.timezone };
    noteTimeZoneChange(a.codeHash, was, from);
  }
}

/** The asset's code hash in another zone: the fingerprint loadSqlAsset or loadTsAsset computes, of the same code.
 *  null when the code cannot be read again. */
async function rehasher(a: ResolvedAsset, connection: () => Promise<DuckDBConnection>): Promise<((timezone: string) => string) | null> {
  try {
    if (a.kind === "sql" && a.sql) {
      // As loadSqlAsset serializes the body: one statement, integers beyond 2^53 kept.
      const reader = await (await connection()).runAndReadAll("SELECT json_serialize_sql($1::VARCHAR)", [a.sql.body]);
      const parsed = JSON.parse(finiteJson(String(reader.getRowsJS()[0]?.[0] ?? "{}")),
        losslessReviver as (this: unknown, key: string, value: unknown) => unknown) as { error?: boolean; statements?: SelectAst[] };
      const ast = !parsed.error && parsed.statements?.length === 1 ? parsed.statements[0]! : null;
      const header = a.sql.header;
      return ast ? (timezone) => sqlFingerprint(ast, header, timezone) : null;
    }
    if (a.ts) {
      const bundle = await bundleTs(a.path);
      if (!bundle.ok) return null;
      const code = normalizeBundle(bundle.code, a.path);
      const packages = a.ts.packages;
      return (timezone) => fingerprintOf(code, packages, timezone);
    }
  } catch {
    // Unreadable now (the file changed under us, say): nothing is claimed.
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------
// Engine changes (run/engine-change.ts, D114)

/** Set engineChanged on each SQL asset whose code hash differs from its build's only because DuckDB changed, and
 *  approvalCarries where the approved code is the same source; note the change for run/staleness.ts. */
function findEngineChanges(assets: readonly ResolvedAsset[], i: ResolveInput): void {
  let stateDir: string;
  try {
    stateDir = loadProject({ root: i.root }).paths.stateDir;
  } catch {
    return;
  }
  if (!existsSync(join(stateDir, RUNS_DB_FILE))) return;
  let db: RunsDb;
  try {
    db = RunsDb.open(stateDir);
  } catch {
    return;
  }
  try {
    for (const a of assets) {
      if (a.kind !== "sql" || !a.sql || !a.codeHash || a.timeZoneChanged) continue;
      const entry = getCatalog(db, a.name);
      const now = { sourceHash: a.sql.sourceHash, path: a.path, entry, stateDir };
      const was = i.builtHashes ? i.builtHashes(a.name) : entry?.codeHash ?? null;
      if (was && was !== a.codeHash) {
        const change = engineChange(db, was, now);
        if (change) {
          a.engineChanged = change;
          noteEngineChange(a.codeHash, was, change);
        }
      }
      const approved = db.approvedCode(a.name);
      if (approved && approved !== a.codeHash && engineChange(db, approved, now)) a.approvalCarries = true;
    }
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------------------------------------
// The bind check over a whole project (DESIGN.md §6 "Ways to try a change" 1, §3c "Dependencies")

/** A column of an asset's table as the catalog mirror records it (history/catalog.ts CatalogColumn). */
export interface KnownColumns { name: string; type: string; pending?: boolean }

export interface BindProjectInput {
  timezone: string;
  /** Each asset's table as it is now (the catalog mirror's columns, _loaded_at and _file included), or null when
   *  it was never built. */
  columns: (asset: string) => readonly KnownColumns[] | null;
  /** SQL assets rebuilt before the assets that read them, so those bind against the output the new SQL gives
   *  rather than the table as it is. Default: every SQL asset (validate). A run passes the SQL assets it
   *  rebuilds: the others keep their table, which is what their readers read. */
  rebuilt?: (asset: string) => boolean;
}

export interface ProjectBind {
  /** Each SQL asset that was bound, by name: loaded, and with no load error but SQL_SYNTAX (quoting a keyword may
   *  fix it: QUOTE_IDENTIFIER), and not on or after a cycle. */
  results: Map<string, BindResult>;
  /** Every asset's inputs with the plan scans of its bind added (sql/deps.ts: table macros, PIVOT). */
  inputs: Map<string, string[]>;
  /** The graph again over those inputs, and its CYCLE problems. */
  graph: Graph;
  problems: Problem[];
}

/**
 * Bind every SQL asset of a resolved project in run order (sql/bind.ts ShadowCatalog): each table read is an
 * empty table with the columns the catalog mirror has for it (its pending columns passed on, for
 * NULL_ONLY_COLUMN), or, for an SQL asset that is rebuilt first, the output its own bind gave. An asset whose
 * bind failed, or whose table is unknown, has no shadow table: its readers get INPUT_NOT_BUILT (info). Never
 * opens the warehouse.
 */
export async function bindProject(p: Pick<ResolvedProject, "assets" | "graph">, o: BindProjectInput): Promise<ProjectBind> {
  const byName = new Map(p.assets.map((a) => [a.name, a]));
  const rebuilt = o.rebuilt ?? ((n: string) => byName.get(n)?.kind === "sql");
  const assetFiles = Object.fromEntries(p.assets.map((a) => [a.name, a.file]));
  const pending: Record<string, string[]> = {};
  const results = new Map<string, BindResult>();
  const shadow = await ShadowCatalog.open(o.timezone);
  try {
    for (const name of p.graph.order) {
      const a = byName.get(name);
      if (!a) continue;
      if (a.kind === "sql") {
        const sql = a.sql;
        const bindable = a.loaded && sql !== undefined && sql.problems.every((x) => x.severity !== "error" || x.code === "SQL_SYNTAX");
        const r = bindable ? await shadow.bind(sql, { pending, assetFiles }) : null;
        if (r) results.set(name, r);
        if (rebuilt(name)) {
          if (r?.outputColumns) await shadow.define(name, r.outputColumns);
          continue;
        }
      }
      const current = o.columns(name);
      if (!current?.length) continue;
      await shadow.define(name, current.map((c) => ({ name: c.name, type: c.type })));
      const nulls = current.filter((c) => c.pending).map((c) => c.name);
      if (nulls.length) pending[name] = nulls;
    }
  } finally {
    shadow.close();
  }
  const inputs = new Map<string, string[]>();
  const nodes = p.assets.map((a) => {
    const scans = results.get(a.name)?.planInputs ?? [];
    const all = [...new Set([...a.inputs, ...scans])];
    inputs.set(a.name, all);
    return { name: a.name, inputs: all, orderAfter: [...new Set([...a.orderAfter, ...scans])], file: a.file };
  });
  const { graph, problems } = buildGraph(nodes);
  return { results, inputs, graph, problems };
}

/** The planner's step kind for an asset: sql, transform (a TS transform), file or rows (an ingest). A TS
 *  file that did not load is a transform when its text says so (sniffKind), else rows. */
export function stepKindOf(a: Pick<ResolvedAsset, "kind" | "ts">): StepKind {
  if (a.kind === "sql") return "sql";
  if (a.kind === "ts") return "transform";
  return a.ts?.spec?.source === "file" ? "file" : "rows";
}

/** An asset's kind from its file alone, without importing its code: a .sql file is an SQL transform; a .ts
 *  file that calls transform( is a TS transform, one that calls ingest( an ingest. null when the text says
 *  neither or both, or cannot be read. */
export function sniffKind(a: Pick<DiscoveredAsset, "kind" | "path">): AssetKind | null {
  if (a.kind === "sql") return "sql";
  let text: string;
  try {
    text = readFileSync(a.path, "utf8");
  } catch {
    return null;
  }
  const t = /\btransform\s*\(/.test(text);
  const i = /\bingest\s*\(/.test(text);
  if (t && !i) return "ts";
  if (i && !t) return "ingest";
  return null;
}

// ---------------------------------------------------------------------------------------------------------
// One asset

const NONE: Incremental = { kind: "none" };

/** The fields every ResolvedAsset has, at their defaults (a broken or unloaded asset keeps them). */
function base(a: DiscoveredAsset, kind: AssetKind | null): ResolvedAsset {
  return {
    name: a.name, file: a.file, path: a.path, kind, loaded: true, ok: false, inputs: [], orderAfter: [],
    write: "replace", key: [], incremental: NONE, behavior: "", words: "", behaviorHash: behaviorHash("replace", [], NONE),
    checks: [], pins: {}, problems: [],
  };
}

function notLoaded(a: DiscoveredAsset): ResolvedAsset {
  return { ...base(a, "ingest"), loaded: false };
}

/** A TS asset a scheduled run does not import (ResolveInput.importApproved): its kind and inputs as the scheduler
 *  knows them (else its kind from its text, and no inputs), with the code hash of its bundle (absent when it does
 *  not bundle, so the hold says it does not load). */
function notImported(a: DiscoveredAsset, codeHash: string | undefined,
  known: { kind: AssetKind | null; inputs: readonly string[]; incremental: boolean } | null): ResolvedAsset {
  const kind = known && known.kind !== "sql" ? known.kind : sniffKind(a);
  const inputs = kind === "ts" ? [...(known?.inputs ?? [])] : [];
  const incremental: Incremental = kind === "ts" && known?.incremental ? { kind: "new-rows", inputs } : NONE;
  return {
    ...base(a, kind), inputs, orderAfter: [...inputs], incremental, ok: codeHash !== undefined, notImported: true,
    ...(codeHash ? { codeHash } : {}),
  };
}

async function resolveAsset(a: DiscoveredAsset, i: ResolveInput, names: readonly string[], connection: () => Promise<DuckDBConnection>): Promise<ResolvedAsset> {
  if (a.kind === "sql") {
    const sql = await loadSqlAsset(a, { root: i.root, timezone: i.timezone, conn: await connection(), assetNames: names, ...(i.lake ? { lake: true } : {}) });
    const key = sql.header.key;
    const out: ResolvedAsset = {
      ...base(a, "sql"), sql, inputs: [...sql.astInputs], key,
      behavior: behaviorLabel("replace", key), words: behaviorWords("replace", key, NONE), behaviorHash: behaviorHash("replace", key, NONE),
      ...(sql.codeHash ? { codeHash: sql.codeHash } : {}),
      ...(sql.header.description ? { description: sql.header.description } : {}),
      problems: [...sql.problems],
    };
    return withChecks(out, sql.header, connection, i.lake === true);
  }

  const cursorType = i.cursorTypes?.[a.name];
  const options = {
    ...(cursorType ? { cursorType } : {}),
    ...(i.importTimeoutMs !== undefined ? { importTimeoutMs: i.importTimeoutMs } : {}),
    ...(i.unimportable ? { unimportable: i.unimportable } : {}),
    ...(i.isolated ? { isolated: true } : {}),
  };
  const project = { root: i.root, timezone: i.timezone };
  // A scheduled run imports only code a human has run: the hash of the bundle decides, before anything runs.
  if (i.importApproved) {
    const code = await tsFingerprint(a.path, project).catch(() => undefined);
    if (code === undefined || code !== i.importApproved.approved(a.name)) return notImported(a, code, i.importApproved.known?.(a.name) ?? null);
  }
  let output: string[] | undefined;
  let ts: LoadedTsAsset;
  if (i.keepOutput) {
    // Top-level console output is kept for the step log, never printed (core/output.ts).
    const sink = collectingSink();
    ts = await captureImport(sink, () => loadTsAsset(a, project, options));
    if (sink.lines.length) output = sink.lines;
  } else {
    ts = await loadTsAsset(a, project, options);
  }
  const spec = ts.spec;
  const common = {
    ts, usesHttp: ts.usesHttp, problems: [...ts.problems],
    ...(ts.codeHash ? { codeHash: ts.codeHash } : {}), ...(output ? { output } : {}),
  };
  if (!ts.ok || !spec) return { ...base(a, sniffKind(a)), ...common };
  const write = resolveWrite(spec);
  const description = ts.definition?.config.description;
  const out: ResolvedAsset = {
    ...base(a, spec.role === "transform" ? "ts" : "ingest"), ...common,
    inputs: spec.role === "transform" ? [...spec.inputs] : [], write, key: spec.key, incremental: spec.incremental,
    behavior: behaviorLabel(write, spec.key), words: behaviorWords(write, spec.key, spec.incremental),
    behaviorHash: behaviorHash(write, spec.key, spec.incremental), pins: spec.pins,
    ...(typeof description === "string" && description ? { description } : {}),
    ...(spec.confirmAbove !== undefined ? { confirmAbove: spec.confirmAbove } : {}),
    ...(spec.schedule !== undefined ? scheduleOf(spec.schedule) : {}),
  };
  return withChecks(out, { key: spec.key, checks: spec.checks, warnings: spec.warnings }, connection, i.lake === true);
}

/** The parsed schedule of an ingest whose spec has one (it parsed when ts-asset.ts validated it). */
function scheduleOf(text: string): { schedule?: Schedule } {
  const parsed = parseSchedule(text);
  return parsed.ok ? { schedule: parsed.schedule } : {};
}

/** Parse and vet the asset's checks and warnings; orderAfter becomes its inputs plus the tables its blocking checks
 *  read (a warning never blocks, so what it reads does not order the steps). */
async function withChecks(out: ResolvedAsset, c: { key: readonly string[]; checks: readonly string[]; warnings: readonly string[] },
  connection: () => Promise<DuckDBConnection>, lake: boolean): Promise<ResolvedAsset> {
  const parsed = parseChecks({ asset: out.name, file: out.file, key: c.key, checks: c.checks, warnings: c.warnings });
  const vetted = parsed.checks.length
    ? await analyzeChecks(await connection(), out.name, parsed.checks, { file: out.file, lake })
    : { checks: [] as Check[], problems: [] as Problem[] };
  out.checks = vetted.checks;
  out.problems.push(...parsed.problems, ...vetted.problems);
  out.orderAfter = [...new Set([...out.inputs, ...vetted.checks.filter((x) => x.blocking).flatMap((x) => x.reads)])];
  out.ok = !out.problems.some((p) => p.severity === "error");
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Selection

const GLOB_CHARS = /[*?[\]{}]/;

export function isGlob(selector: string): boolean {
  return GLOB_CHARS.test(selector);
}

/** Discovery problems (NAME_RESERVED, NAME_INVALID, NAME_CONFLICT) about files a selector names, by exact name
 *  or glob: each carries the file's base name in details.name. */
export function problemsNamed(selector: string, problems: readonly Problem[]): Problem[] {
  const glob = isGlob(selector) ? new Bun.Glob(selector) : null;
  return problems.filter((p) => {
    const name = p.details?.name;
    return typeof name === "string" && (glob ? glob.match(name) : name === selector);
  });
}

/** A discovery problem as the error a selector that names that file fails with. */
function discoveryError(p: Problem): CroftError {
  const { severity: _s, docs: _d, code, ...init } = p;
  return new CroftError(isCode(code) ? code : "USAGE_ERROR", init);
}

/** Selectors as a command line takes them: a glob quoted, so the shell does not expand it. */
export function selectorWords(selectors: readonly string[]): string[] {
  return selectors.map((s) => (isGlob(s) ? `'${s}'` : s));
}

/**
 * The asset names a list of selectors picks, in name order: exact names or globs ('github_*'). An empty list
 * selects every asset. An unknown name or a glob that matches nothing is USAGE_ERROR, with a did-you-mean,
 * unless it names a file discovery refused (`order.ts`: NAME_RESERVED): then that file's own problem. The
 * did-you-mean fix repeats the command that was typed (`retry`, default `croft run …`) with the name corrected,
 * so following it never runs what a dry run or validate only looked at.
 */
export function selectAssets(names: readonly string[], selectors: readonly string[], problems: readonly Problem[] = [],
  o: { retry?: (selectors: readonly string[]) => string } = {}): string[] {
  if (selectors.length === 0) return [...names].sort();
  const picked = new Set<string>();
  for (const sel of selectors) {
    const broken = problemsNamed(sel, problems);
    if (isGlob(sel)) {
      const glob = new Bun.Glob(sel);
      const hits = names.filter((n) => glob.match(n));
      if (hits.length === 0) {
        if (broken[0]) throw discoveryError(broken[0]);
        throw new CroftError("USAGE_ERROR", {
          message: `no asset matches ${JSON.stringify(sel)}`,
          hint: names.length ? `assets are named after their files in assets/: ${names.slice(0, 20).join(", ")}` : "assets/ has no assets yet; croft new --list shows templates",
          details: { selector: sel },
        });
      }
      for (const h of hits) picked.add(h);
      continue;
    }
    if (!names.includes(sel)) {
      if (broken[0]) throw discoveryError(broken[0]);
      const guess = didYouMean(sel, names);
      const fixed = selectors.map((s) => (s === sel && guess ? guess : s));
      const command = o.retry ? o.retry(fixed) : ["croft run", ...selectorWords(fixed)].join(" ");
      throw new CroftError("USAGE_ERROR", {
        message: `there is no asset named ${JSON.stringify(sel)}`,
        hint: guess ? `did you mean ${guess}?` : names.length ? `assets are named after their files in assets/: ${names.slice(0, 20).join(", ")}` : "assets/ has no assets yet; croft new --list shows templates",
        ...(guess ? { fix: { kind: "command" as const, description: `the same command with ${guess}`, command } } : {}),
        details: { selector: sel, ...(guess ? { suggestion: guess } : {}) },
      });
    }
    picked.add(sel);
  }
  return [...picked].sort();
}

// ---------------------------------------------------------------------------------------------------------
// Behavior

/** Write behavior from key and incremental (§1), unless `write` overrides it. */
export function resolveWrite(spec: Pick<TsAssetSpec, "write" | "key" | "incremental">): WriteMode {
  if (spec.write) return spec.write;
  const incremental = spec.incremental.kind !== "none";
  if (!incremental) return "replace";
  return spec.key.length > 0 ? "merge" : "append";
}

export function behaviorLabel(write: WriteMode, key: readonly string[]): string {
  const by = key.length ? ` by ${key.join(", ")}` : "";
  if (write === "merge") return `merge${by}`;
  if (write === "append") return "append";
  return key.length ? `replace; key ${key.join(", ")}` : "replace";
}

/** A lookback in words: "30 days", "1 second". */
export function lookbackWords(ms: number): string {
  const units: [number, string][] = [[86_400_000, "day"], [3_600_000, "hour"], [60_000, "minute"], [1000, "second"]];
  for (const [size, name] of units) {
    if (ms >= size && ms % size === 0) {
      const n = ms / size;
      return `${n} ${name}${n === 1 ? "" : "s"}`;
    }
  }
  return `${ms} ms`;
}

/** The behavior in plain words (§1 "Write behavior is inferred"). */
export function behaviorWords(write: WriteMode, key: readonly string[], incremental: Incremental): string {
  const keyText = key.join(", ");
  let what: string;
  if (incremental.kind === "cursor") {
    const unit = incremental.unit ? ` (${incremental.field} is epoch ${incremental.unit === "s" ? "seconds" : "milliseconds"})` : "";
    const lb = incremental.lookbackMs > 0 ? `, re-reading the last ${lookbackWords(incremental.lookbackMs)}` : "";
    what = `fetches ${incremental.field} newer than the saved position${lb}${unit}`;
  } else if (incremental.kind === "files") {
    what = "loads new and changed files only; rows of deleted files are kept";
  } else if (incremental.kind === "new-rows") {
    // D106: under { once: "key" } a changed input row of a key the table holds is not processed again.
    what = incremental.once
      ? "processes each key once; a changed input row of a key it holds is not processed again"
      : "processes new and changed input rows once";
  } else what = "";
  if (write === "merge") return `updates rows by ${keyText}${what ? `; ${what}` : ""}`;
  if (write === "append") return `adds the new rows${what ? `; ${what}` : ""}`;
  const base = key.length ? `replaces the table's contents (key ${keyText}, which must be unique)` : "replaces the table's contents";
  return `${base}; unchanged rows keep their _loaded_at${what ? `; ${what}` : ""}`;
}

export function behaviorHash(write: WriteMode, key: readonly string[], incremental: Incremental): string {
  const inc = incremental.kind === "cursor" ? { kind: "cursor", field: incremental.field } : { kind: incremental.kind };
  return createHash("sha256").update(JSON.stringify({ write, key, incremental: inc })).digest("hex").slice(0, 16);
}
