// Planning a run (DESIGN.md §4.1 `run` and its flags, §5 "One ingest step" step 1 and "Versions, staleness and
// atomicity", §8 "Backfills"): resolveProject (project/resolve.ts) → what the run takes → the bind check → one
// PlannedStep per asset, in run order. Staleness comes from the catalog mirror in runs.sqlite; nothing here
// opens the warehouse, so `croft run --dry-run` plans without waiting.
//
// What a run takes:
// - a bare `croft run`: every ingest, every transform that is stale (run/staleness.ts: never built, an input
//   changed or was replaced, its code changed), and every asset with a static error, so it fails visibly;
// - named assets (names or globs): those, stale or not;
// - --upstream: also what they need first, directly or not, that is stale (an ingest only when it was never
//   built): what they read, and the tables their blocking checks read (§3f); and the transforms among them whose
//   own input the run refreshes;
// - an SQL input of an SQL asset the run takes, when that input is stale and its new output differs from its
//   table (or it was never built): validate binds SQL against the new output of the SQL it reads (§6), so the run
//   rebuilds such an input first, and the reader reads what validate checked (an edit that adds a column upstream
//   and uses it downstream). One whose columns did not change, or whose new SQL does not bind, is left as it is;
// - then, unless --only, every transform downstream of an asset the run takes: its input may have new rows.
//   The runner checks staleness again just before each transform, so one whose inputs did not change is left
//   alone.
//
// Actions: fetch (an ingest), rebuild (an SQL or full-refresh TS transform), update (an incremental TS
// transform), skip (with --from, as the runner skips: every transform, and in a bare run or a glob the ingests
// it does not apply to; and a transform that reads an asset never built that the run does not build either, with
// INPUT_NOT_BUILT naming the run that builds it, rather than a failure with "no table named …"). Reasons say
// why. A code hash that changed only because croft.json's timezone did is "time zone changed", not an edit
// (project/resolve.ts timeZoneChanged).
//
// --rebuild (§4.1, §6): the assets named, by exact name only (a bare --rebuild or a glob is USAGE_ERROR), are built
// from scratch (PlannedStep.rebuild, reason "rebuild"): an ingest refetches, an incremental TS transform processes
// every input row again (action rebuild), and an SQL or full-refresh TS transform is recomputed as always. What the
// run takes besides them (downstream, --upstream) runs as in any run. The runner trashes and asks (run/rebuild.ts).
//
// A known wait (§8 "Retries", D105): in a run by hand, an asset whose latest step the API told to wait (a long
// Retry-After not over yet) or whose host's request budget is still spent is held (PlanInput.waits), with HTTP_WAIT:
// running it now would only spend a request on the same answer. --due has the scheduler's own hold for it.
//
// --due in a scheduled run (§6 "The scheduler only runs code a human has run"): with DuePlanning.imports, a TS
// asset whose code is not the code a human last ran is not imported at all (project/resolve.ts importApproved): its
// step is planned from what the scheduler knows of it (PlannedStep.notImported) and held.
//
// ASSET_RENAMED (§6 "Nothing implicit destroys ingested data", project/rename.ts findRenamed): an asset never built
// whose code built an orphan table (its file was renamed outside croft), or either name of a croft rename that did
// not finish, is never built from scratch, which would fetch everything again into a new table. Named exactly, its
// step fails before it runs with ASSET_RENAMED, whose fix is `croft rename <old> <new>`; in a bare run, a glob or
// taken for another reason, it is skipped with that problem as a warning, and so is what needs it while it has no
// table (PlannedStep.renamed).
//
// What the catalog mirror shows of an ingest's code change (§6 "Behavior changes", "Pin changes"): pendingBehavior
// and pendingPins compare the code with the write mode, key, cursor field and column types the mirror recorded at
// the last commit, for the dry run, validate and status. The run itself decides from _croft (load/config-change.ts):
// a changed key, write mode or cursor field fails the step before it fetches (INGEST_CONFIG_CHANGED), except an
// append ingest gaining a key, which the run asks to convert in place (convert_key); a pin that would change stored
// values asks too (pin_change). The mirror cannot count duplicates or changed values, so those two say what the run
// counts and when it asks.
//
// A static error (a load error, CHECK_INVALID, CYCLE, a bind error) is a problem of its own step: that step
// fails before it runs, and the rest of the run goes ahead. So is a blocking check that reads a table never built
// that the run does not build first (unbuiltCheckTables): it names the table. A warning never blocks and does not
// order the steps: one whose table will not exist when it runs (never built, or built later in this run) is left
// out of the step, with an info note. The bind check (project/resolve.ts bindProject) binds each SQL asset
// against the columns the catalog mirror has for what it reads, or against the output of an SQL input the run
// rebuilds first. When an input the run refreshes first (an ingest, a TS transform) could still change those
// columns, only the errors a new column cannot fix count (INPUT_INDEPENDENT); the step reports any other when it
// runs.
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { CroftError, problem } from "../core/errors.ts";
import type { Check, CursorType, Fix, Hold, Incremental, Problem, Reason, WriteMode } from "../core/types.ts";
import { allCatalog, type CatalogAsset, cursorState } from "../history/catalog.ts";
import { RUNS_DB_FILE, RunsDb } from "../history/runs-db.ts";
import { behaviorChange, type BehaviorChange } from "../load/config-change.ts";
import { isReservedColumn, safeType } from "../load/evolve.ts";
import { normalizePins, normalizeType, pinFor } from "../load/types.ts";
import type { Graph } from "../project/graph.ts";
import { findRenamed, type RenamedAsset, renamedProblem } from "../project/rename.ts";
import {
  behaviorHash, behaviorLabel, bindProject, isGlob, neededBy, type ProjectBind, type ResolvedAsset, resolveProject, stepKindOf,
} from "../project/resolve.ts";
import { loadProject } from "../project/root.ts";
import type { LoadedSqlAsset } from "../project/sql-asset.ts";
import type { LoadedTsAsset, TsAssetSpec, Unimportable } from "../project/ts-asset.ts";
import type { FileIngest } from "../types.ts";
import { engineWords } from "./engine-change.ts";
import { editedProblem, engineChangeOf, type StaleView, staleReasons } from "./staleness.ts";

export type StepKind = "rows" | "file" | "transform" | "sql";

export interface PlannedStep {
  asset: string;
  file: string;                 // root-relative, "assets/github_issues.ts"
  path: string;                 // absolute
  kind: StepKind;
  /** fetch: an ingest runs. rebuild: an SQL or full-refresh TS transform is recomputed in full. update: an
   *  incremental TS transform processes its new input rows. skip: nothing runs (the reason says why). */
  action: "fetch" | "rebuild" | "update" | "skip";
  reasons: Reason[];
  /** Why the scheduler (or the cost guard) holds the step back; a held step does not run. A manual run holds
   *  only an asset inside a known wait (retry_after, D105); for the rest it asks for confirmation instead. */
  hold?: Hold;
  /** Why the step runs, or why it is skipped, in words: "requested", "requested; SQL changed (assets/x.sql)",
   *  "input github_issues may have new rows". Run output shows it under the step when it is not "requested". */
  reason: string;
  /** An SQL input the run takes only because these SQL assets of the run read its new output (its columns
   *  changed, or it was never built): it is rebuilt first, so they read what validate checked. */
  neededBy?: string[];
  /** Load problems. Any error makes the step fail without running (the other steps still run). */
  problems: Problem[];
  loaded?: LoadedTsAsset;
  spec?: TsAssetSpec;
  /** SQL assets: the loaded file (header, body, AST inputs, fingerprint). */
  sql?: LoadedSqlAsset;
  /** The assets it reads: an SQL asset's AST and plan dependencies, a TS transform's `inputs`. [] for ingests. */
  inputs: string[];
  /** What runs before it: its inputs plus the tables its blocking checks read in subqueries (they only order).
   *  A warning's tables are not here: it runs after the commit, against the tables as they are. */
  orderAfter: string[];
  /** The assets that read it (project/graph.ts readBy). */
  readBy: string[];
  /** Its checks and warnings, parsed (checks/parse.ts), a key's implied unique and not_null first. A warning whose
   *  table will not exist when it runs is left out (its INPUT_NOT_BUILT info note says so). */
  checks: Check[];
  /** TS transforms: the code makes requests (ctx.http, fetch, an HTTP or LLM package): the cost guard applies
   *  to incremental ones, TRANSFORM_MAKES_REQUESTS to full-refresh ones. */
  usesHttp?: boolean;
  /** Incremental TS transforms: LARGE_REPROCESS above this many pending input rows (default 1000, §5). */
  confirmAbove?: number;
  write: WriteMode;
  key: string[];
  incremental: Incremental;
  /** Short label for run output: "merge by id", "replace", "append". */
  behavior: string;
  /** The behavior in plain words (describe, the catalog mirror). */
  words: string;
  codeHash?: string;
  /** Hash of what decides how rows are written (write mode, key, incremental field): INGEST_CONFIG_CHANGED. */
  behaviorHash: string;
  retries: number;
  timeoutMs: number;
  /** What the asset's top-level code printed while it was imported (unredacted; the step log redacts it). */
  output?: string[];
  /** --due: the schedule fire this ingest's step handles (ISO-8601 UTC), recorded as its last_fire_at when the step
   *  starts (§8). */
  fire?: string;
  /** --rebuild named it: built from scratch (§6). An ingest refetches (no cursor, no file list) and an incremental
   *  TS transform processes every input row again (its positions reset); both move their table to the trash first,
   *  after a confirmation (run/rebuild.ts). An SQL or full-refresh TS transform is recomputed as always. */
  rebuild?: true;
  /** --rebuild of an ingest: the paid incremental transforms that read it with newRows() (paidReadersOf), which
   *  would process every row of it again: its confirmation counts them. */
  paidReaders?: string[];
  /** --due: a TS asset whose code is not the code a human last ran, so it was not imported (DuePlanning.imports):
   *  planned from what the scheduler knows of it, with no module, and held. */
  notImported?: true;
  /** SQL: the approved code is this source under an older DuckDB (ResolvedAsset.approvalCarries): the scheduler runs
   *  it, and the run approves the new code hash. */
  approvalCarries?: true;
  /** ASSET_RENAMED (§6): the asset, or an input it needs that was never built, looks like a file renamed outside
   *  croft (or a croft rename that did not finish). A run never builds it from scratch: named exactly, the step fails
   *  before it runs with ASSET_RENAMED; otherwise it is skipped, and so is what needs it (see the top of the file). */
  renamed?: { from: string; to: string; unfinished: boolean };
}

/**
 * --due (the scheduler's run, §8 "What counts as due"): what holds each step back, and the fire each due ingest
 * handles. schedule/due.ts duePlanning() reads both from runs.sqlite; the plan applies them to every step it takes,
 * downstream included, with the code hashes it just computed.
 */
export interface DuePlanning {
  /** Why the scheduler must not run this step now (SCHEDULE_HELD, LARGE_REPROCESS, paused, leased), or null.
   *  `reason` becomes the step's reason; `problem` (a warning) goes with the skipped step. */
  hold(step: { asset: string; file: string; kind: StepKind; codeHash?: string; ok: boolean; secrets?: readonly string[]; approvalCarries?: boolean }): { hold: Hold; reason: string; problem?: Problem } | null;
  /** The fire a due ingest handles (its schedule as written), or null. */
  fire(step: { asset: string; schedule?: string }): string | null;
  /** What the scheduled run may import (§6): a TS asset only when the code hash of its bundle (computed without
   *  running it) is `approved`; any other is planned from `known` (the scheduler's cached facts) and held. Absent:
   *  every asset is imported, as in a run by hand. */
  imports?: ApprovedImports;
}

/** project/resolve.ts ResolveInput.importApproved: the approved code hash of each asset, and what the scheduler
 *  knows of one it does not import. */
export interface ApprovedImports {
  approved(asset: string): string | null;
  known?(asset: string): { kind: "ingest" | "sql" | "ts" | null; inputs: readonly string[]; incremental: boolean } | null;
}

export interface RunPlan {
  /** One step per asset the run takes, in run order (`order`). */
  steps: PlannedStep[];
  /** The steps' assets in the order they run: every asset after its orderAfter, ties broken by name
   *  (project/graph.ts order); assets on or after a cycle last, by name. */
  order: string[];
  /** Discovery problems (bad or clashing file names): all of them for a bare run, else those a glob matched.
   *  An asset's own problems (CYCLE included) are on its step. */
  problems: Problem[];
  /** Directories of declared file ingests. The run's warehouse sandbox no longer needs them (files are read from
   *  snapshots in the state folder); kept for tools that want to know where an ingest reads. */
  fileDirs: string[];
  /** allowFailure of every ingest whose definition the plan loaded, whether the run takes it or only reads it. */
  allowFailure?: Record<string, boolean>;
}

export interface PlanInput {
  root: string;
  timezone: string;
  selectors: readonly string[];
  /** Cursor types saved by earlier loads, for CURSOR_TYPE_MISMATCH at load time. Default: the catalog's. */
  cursorTypes?: Record<string, CursorType>;
  importTimeoutMs?: number;
  /** The catalog mirror (runs.sqlite): staleness, and the columns the bind check binds against. Default: read
   *  from the project's runs.sqlite (none when it does not exist; it is never created here). */
  catalog?: readonly CatalogAsset[];
  /** --only: not the transforms downstream of what the run takes. */
  only?: boolean;
  /** --upstream: also the stale assets the named ones need first: what they read, and the tables their checks
   *  read. */
  upstream?: boolean;
  /** --from: only fetches run. In a bare run or a glob, an ingest it does not apply to is planned as skip (one
   *  named exactly is refused by the runner's checkRunFlags instead), and so is every transform. */
  from?: string;
  /** --rebuild: the named assets are built from scratch (PlannedStep.rebuild). Names only: a bare run or a glob is
   *  USAGE_ERROR (rebuildSelectors). */
  rebuild?: boolean;
  /** The command that was typed, again with other selectors: the did-you-mean fix of a mistyped name
   *  (project/resolve.ts selectAssets). Default: `croft run <selectors>`. */
  retry?: (selectors: readonly string[]) => string;
  /** --due: the selectors are the due assets the tick found (ingests whose schedule fired, stale transforms). An
   *  ingest is taken as schedule_due, a transform only for its staleness (one that is up to date by now is
   *  skipped), and every step, downstream included, gets the scheduler's holds. */
  due?: DuePlanning;
  /** A run by hand (not --due): the step of an asset whose next request must wait (schedule/due.ts knownWaits and
   *  waitHeld, D105) is held with that reason and an HTTP_WAIT warning, and runs nothing. */
  waits?: (asset: string, file: string) => { reason: string; problem: Problem } | null;
  /** Plan from the asset files alone, reading nothing of the project's run state (with `catalog: []`): no rename
   *  detection and no engine change. */
  isolated?: boolean;
  /** TS assets that may not be imported, and why (project/ts-asset.ts). */
  unimportable?: Unimportable;
}

/** TS assets get 2 retries after a retryable error (§8 "Retries"). */
export const DEFAULT_RETRIES = 2;
/** No row yielded and no request completed for this long fails the step with TIMEOUT (§8 "Timeout"). */
export const DEFAULT_TIMEOUT_MS = 10 * 60_000;
/** Why a bare or glob `--from` run skips an asset --from cannot apply to (§8). */
export const FROM_ONLY_MERGE = "--from applies to merge ingests";

/** The command that rebuilds one asset from scratch; `croft confirm` runs exactly this. `allowShrink`: an ingest's
 *  refetch may replace its table even with fewer than half of its rows. */
export function rebuildCommand(asset: string, o: { allowShrink?: boolean } = {}): string {
  return `croft run ${asset} --rebuild${o.allowShrink ? " --allow-shrink" : ""}`;
}

/**
 * The incremental TS transforms that read `ingest` with newRows() and whose code makes requests (the cost guard's
 * transforms), among `readers`. A --rebuild of the ingest gives every row a new _loaded_at, so each of them would
 * process every row again and pay for it: the rebuild's confirmation counts them (run/rebuild.ts). Not one with
 * incremental: { once: "key" } (D106): it pays only for keys its table does not hold, which a refetch does not add
 * by restamping rows, and its own cost guard counts and asks for those. Sorted.
 */
export function paidReadersOf(ingest: string, readers: readonly string[], byName: ReadonlyMap<string, Pick<ResolvedAsset, "kind" | "ts" | "incremental" | "usesHttp">>): string[] {
  return readers.filter((r) => {
    const a = byName.get(r);
    if (!a || stepKindOf(a) !== "transform" || a.incremental.kind !== "new-rows" || a.usesHttp !== true) return false;
    if (a.incremental.once) return false;
    const reads = a.ts?.readsNewRows;
    return !reads || reads.includes(ingest);
  }).sort();
}

/** --rebuild takes the exact names of the assets to build from scratch (§6 "Guards aimed at agents": a destructive
 *  option names what it destroys). USAGE_ERROR for a bare --rebuild or a glob. */
export function rebuildSelectors(selectors: readonly string[]): void {
  const glob = selectors.find((s) => isGlob(s));
  if (selectors.length > 0 && glob === undefined) return;
  throw new CroftError("USAGE_ERROR", {
    message: glob === undefined ? "--rebuild takes the names of the assets to build from scratch" : `--rebuild takes exact asset names, not a glob (${glob})`,
    hint: "name each asset: croft run <asset> --rebuild (an ingest or an incremental transform goes to the trash first, after confirmation)",
    fix: { kind: "command", description: "list the assets, to name each one to build from scratch", command: "croft status" },
    details: { selectors: [...selectors] },
  });
}

/** Bind errors no column an input gains can fix: they count even when an input the run refreshes first could
 *  still change its columns. */
export const INPUT_INDEPENDENT: ReadonlySet<string> = new Set(["QUOTE_IDENTIFIER", "SQL_SYNTAX", "DUPLICATE_OUTPUT_COLUMN", "UNKNOWN_TABLE", "QUERY_PATH_DENIED"]);

// ---------------------------------------------------------------------------------------------------------
// Selection and behavior live in project/resolve.ts (resolving an asset decides them); re-exported here.

export { behaviorHash, behaviorLabel, behaviorWords, isGlob, problemsNamed, resolveWrite, selectAssets } from "../project/resolve.ts";

// ---------------------------------------------------------------------------------------------------------
// The catalog mirror

/** The catalog mirror of runs.sqlite in `stateDir`: [] when the project has never run (the file is not created). */
export function readMirror(stateDir: string): CatalogAsset[] {
  if (!existsSync(join(stateDir, RUNS_DB_FILE))) return [];
  const db = RunsDb.open(stateDir);
  try {
    return allCatalog(db);
  } finally {
    db.close();
  }
}

/** The mirror of the project at `root`, for callers that pass none. */
function mirrorOf(root: string): CatalogAsset[] {
  let stateDir: string;
  try {
    stateDir = loadProject({ root }).paths.stateDir;
  } catch {
    return [];
  }
  return readMirror(stateDir);
}

/** Saved cursor types by asset (CURSOR_TYPE_MISMATCH at load time). */
export function cursorTypesOf(catalog: readonly CatalogAsset[]): Record<string, CursorType> {
  const out: Record<string, CursorType> = {};
  for (const c of catalog) {
    const type = cursorState(c)?.type;
    if (type) out[c.asset] = type;
  }
  return out;
}

/** What run/staleness.ts needs of a planned step: the runner checks staleness again with it just before a
 *  transform runs, with the catalog as it is then. */
export function staleViewOf(step: Pick<PlannedStep, "asset" | "file" | "kind" | "incremental" | "inputs" | "codeHash">,
  entry: (asset: string) => CatalogAsset | null): StaleView {
  const kind = step.kind === "sql" ? "sql" : step.kind === "transform" ? "ts" : "ingest";
  return {
    asset: step.asset, file: step.file, kind, incremental: step.incremental.kind === "new-rows", inputs: step.inputs,
    ...(step.codeHash ? { codeHash: step.codeHash } : {}), entry: entry(step.asset),
    inputEntries: Object.fromEntries(step.inputs.map((x) => [x, entry(x)])),
  };
}

// ---------------------------------------------------------------------------------------------------------
// The plan

/** The directory part of a file ingest's path or glob, resolved against the root; URLs have none. */
export function fileDirsOf(root: string, config: Pick<FileIngest, "file">): string[] {
  const list = Array.isArray(config.file) ? config.file : [config.file];
  const out: string[] = [];
  for (const f of list) {
    if (typeof f !== "string" || /^[a-z][a-z0-9+.-]*:\/\//i.test(f)) continue;
    const parts = f.split(/[\\/]/);
    const firstGlob = parts.findIndex((p) => isGlob(p));
    const fixed = firstGlob < 0 ? dirname(f) : parts.slice(0, firstGlob).join("/") || ".";
    out.push(isAbsolute(fixed) ? fixed : resolve(root, fixed));
  }
  return out;
}

/** Why the run takes an asset: the Reason codes, the inputs that run before it in the same run, and the SQL
 *  assets that read its new output (it was taken for them: see reshaped). */
interface Taken { reasons: Set<Reason>; feeding: string[]; readers: string[] }

/** What choose() needs to know about the project. */
interface Scope {
  byName: ReadonlyMap<string, ResolvedAsset>;
  graph: Graph;
  inputs: ReadonlyMap<string, readonly string[]>;
  stale: (name: string) => Reason[];
  /** On a cycle: a static error that no load problem shows. */
  onCycle: ReadonlySet<string>;
  /** An SQL asset that is stale, and whose new output (bound as validate binds it) differs from the columns of its
   *  table, or that was never built: what reads it must read its new output. */
  reshaped: (name: string) => boolean;
}

const isTransform = (a: ResolvedAsset) => a.kind === "sql" || a.kind === "ts";
const hasErrors = (a: ResolvedAsset) => a.problems.some((p) => p.severity === "error");

/** Which assets the run takes, and why (see the top of this file). Keys in no particular order. */
function choose(s: Scope, selected: readonly string[], o: { bare: boolean; only: boolean; upstream: boolean; from: boolean; due: boolean }): Map<string, Taken> {
  const taken = new Map<string, Taken>();
  const take = (name: string, reasons: readonly Reason[], feeding: readonly string[] = []) => {
    const t = taken.get(name) ?? { reasons: new Set<Reason>(), feeding: [], readers: [] };
    for (const r of reasons) t.reasons.add(r);
    for (const f of feeding) if (!t.feeding.includes(f)) t.feeding.push(f);
    taken.set(name, t);
    return t;
  };
  const feedingOf = (name: string) => (s.inputs.get(name) ?? []).filter((x) => taken.has(x) && x !== name);

  if (o.bare) {
    for (const a of s.byName.values()) {
      if (!a.loaded) continue;
      if (!isTransform(a)) take(a.name, ["requested", ...s.stale(a.name)]);
      else if (s.stale(a.name).length) take(a.name, s.stale(a.name));
      else if (hasErrors(a) || s.onCycle.has(a.name)) take(a.name, ["requested"]);
    }
  } else if (o.due) {
    // The scheduler asks for what it found due, not for a rebuild: a transform runs only while it is stale.
    for (const name of selected) {
      const a = s.byName.get(name);
      take(name, a && isTransform(a) ? s.stale(name) : ["schedule_due", ...s.stale(name)]);
    }
  } else {
    for (const name of selected) take(name, ["requested", ...s.stale(name)]);
    if (o.upstream) {
      for (const name of upstreamOf(s, selected)) {
        const a = s.byName.get(name);
        if (!a?.loaded) continue;
        const stale = s.stale(name);
        const feeding = isTransform(a) ? feedingOf(name) : [];
        if (stale.length || feeding.length) take(name, [...stale, ...(feeding.length ? ["input_changed" as const] : [])], feeding);
      }
    }
  }
  // The SQL inputs whose new output an SQL asset the run takes must read (reshaped), then, unless --only, what
  // reads anything taken; again until nothing more is taken, since an asset taken downstream may read another
  // such input. A bare run takes every stale transform already, and under --from no transform runs.
  for (let size = -1; size !== taken.size;) {
    size = taken.size;
    if (!o.bare && !o.from) pullReshaped(s, taken, take);
    if (!o.only) {
      for (const name of s.graph.downstream([...taken.keys()])) {
        const feeding = feedingOf(name);
        if (feeding.length && s.byName.get(name)?.loaded) take(name, [...s.stale(name), "input_changed"], feeding);
      }
    }
  }
  // Every asset taken knows which of its inputs run before it (the --from rule, the reason's words); one that
  // was built before may get new input rows from them (a never-built one reads everything anyway).
  for (const [name, t] of taken) {
    for (const f of feedingOf(name)) if (!t.feeding.includes(f)) t.feeding.push(f);
    if (t.feeding.length && !t.reasons.has("never_built")) t.reasons.add("input_changed");
  }
  return taken;
}

/** Take the reshaped SQL inputs of every SQL asset taken, directly or through SQL taken for this reason, and note
 *  which assets read their new output (the reason's words). */
function pullReshaped(s: Scope, taken: Map<string, Taken>, take: (name: string, reasons: readonly Reason[]) => Taken): void {
  const queue = [...taken.keys()];
  while (queue.length) {
    const reader = queue.pop()!;
    if (s.byName.get(reader)?.kind !== "sql") continue;
    for (const x of s.inputs.get(reader) ?? []) {
      if (x === reader || !s.reshaped(x)) continue;
      const had = taken.get(x);
      if (had) {
        if (had.readers.length && !had.readers.includes(reader)) had.readers.push(reader);
        continue;
      }
      take(x, s.stale(x)).readers.push(reader);
      queue.push(x);
    }
  }
}

/** What --upstream looks at: every asset the named ones need first, directly or not (what they read, and the
 *  tables their blocking checks read, §3f: a check cannot run on a table never built), in run order. */
function upstreamOf(s: Scope, selected: readonly string[]): string[] {
  const at = new Map(s.graph.order.map((n, i) => [n, i]));
  return neededBy(selected, (n) => [...(s.inputs.get(n) ?? []), ...(s.byName.get(n)?.orderAfter ?? [])].filter((x) => x !== n && s.byName.has(x)))
    .sort((a, b) => (at.get(a) ?? Infinity) - (at.get(b) ?? Infinity) || (a < b ? -1 : a > b ? 1 : 0));
}

function sameKeys(a: ReadonlyMap<string, unknown>, b: ReadonlyMap<string, unknown>): boolean {
  return a.size === b.size && [...a.keys()].every((k) => b.has(k));
}

/** The same columns, in the same order, with the same types. */
function sameColumns(a: readonly { name: string; type: string }[], b: readonly { name: string; type: string }[]): boolean {
  return a.length === b.length && a.every((c, n) => c.name === b[n]!.name && c.type.toUpperCase() === b[n]!.type.toUpperCase());
}

/** Discover, resolve and bind the project, and decide what each asset the run takes does (see the top). Throws
 *  USAGE_ERROR (or the named file's discovery problem) for a selector that names nothing. */
export async function planRun(i: PlanInput): Promise<RunPlan> {
  // Before anything is imported: --rebuild names what it rebuilds.
  if (i.rebuild) rebuildSelectors(i.selectors);
  const catalog = i.catalog ?? mirrorOf(i.root);
  const entries = new Map(catalog.map((c) => [c.asset, c]));
  const entry = (name: string) => entries.get(name) ?? null;
  const project = await resolveProject({
    root: i.root, timezone: i.timezone, selectors: i.selectors, keepOutput: true, cursorTypes: i.cursorTypes ?? cursorTypesOf(catalog),
    builtHashes: (name) => entry(name)?.codeHash ?? null,
    ...(i.importTimeoutMs !== undefined ? { importTimeoutMs: i.importTimeoutMs } : {}), ...(i.retry ? { retry: i.retry } : {}),
    ...(i.due?.imports ? { importApproved: i.due.imports } : {}), ...(i.isolated ? { isolated: true } : {}),
    ...(i.unimportable ? { unimportable: i.unimportable } : {}),
  });
  const byName = new Map(project.assets.map((a) => [a.name, a]));
  const flags = { bare: i.selectors.length === 0, only: i.only === true, upstream: i.upstream === true, from: i.from !== undefined, due: i.due !== undefined };
  const columns = (name: string) => entry(name)?.columns ?? null;
  const bind = (taken: ReadonlyMap<string, Taken>) => bindProject(project, { timezone: i.timezone, columns, rebuilt: (n) => taken.has(n) });
  // Every SQL asset bound as validate binds it, each against the new output of the SQL it reads: the columns an
  // SQL input the run rebuilds will have (reshaped). A bare run takes every stale transform anyway.
  const fresh = flags.bare || flags.from ? null : await bindProject(project, { timezone: i.timezone, columns });

  const scopeOf = (graph: Graph, inputs: ReadonlyMap<string, readonly string[]>): Scope => {
    const stale = new Map<string, Reason[]>();
    const staleOf = (name: string) => {
      let r = stale.get(name);
      if (!r) {
        const a = byName.get(name)!;
        r = a.loaded ? staleReasons(viewOf(a, inputs.get(name) ?? a.inputs, entry)) : [];
        stale.set(name, r);
      }
      return r;
    };
    return {
      byName, graph, inputs, onCycle: new Set(graph.cycles.flat()), stale: staleOf,
      reshaped: (name) => {
        const a = byName.get(name);
        const out = fresh?.results.get(name)?.outputColumns;
        if (a?.kind !== "sql" || !a.loaded || !out || staleOf(name).length === 0) return false;
        const built = entry(name)?.columns.filter((c) => !isReservedColumn(c.name));
        return !built || !sameColumns(out, built);
      },
    };
  };

  // Choose over the resolved graph, bind (which adds the unoptimized plans' scans to the inputs), and choose
  // again over the graph with them; bind once more only when that changed what the run takes.
  let taken = choose(scopeOf(project.graph, new Map(project.assets.map((a) => [a.name, a.inputs]))), project.selected, flags);
  let bound: ProjectBind = await bind(taken);
  const scope = scopeOf(bound.graph, bound.inputs);
  const again = choose(scope, project.selected, flags);
  if (!sameKeys(again, taken)) {
    taken = again;
    bound = await bind(taken);
  }
  const graph = bound.graph;
  // --rebuild: the named assets are built from scratch; what else the run takes runs as in any run.
  if (i.rebuild) {
    for (const name of project.selected) {
      const t = taken.get(name);
      if (t) t.reasons = new Set<Reason>(["requested", "rebuild", ...t.reasons]);
    }
  }

  const order = [
    ...graph.order.filter((n) => taken.has(n)),
    ...[...taken.keys()].filter((n) => !graph.order.includes(n)).sort(),
  ];
  const uncertain = uncertainty(byName, bound.inputs, taken);
  const exact = new Set(i.selectors.filter((sel) => !isGlob(sel)));
  /** Steps skipped because an input will not exist (INPUT_NOT_BUILT), with the never-built assets at the root of
   *  it: running those builds the rest. */
  const notBuilding = new Map<string, string[]>();
  /** ASSET_RENAMED: the renamed assets by name, then also what is skipped because it needs one (the cause). */
  const renamedCause = i.isolated ? new Map<string, RenamedAsset>() : await renamedIn(i.root, catalog, byName);
  /** Steps skipped for a rename (their own, or an input's). */
  const renamedSkip = new Set<string>();
  // This run builds it: taken, with nothing that fails it before it runs, and not skipped for a missing input.
  const builds = (n: string) => taken.has(n) && !hasErrors(byName.get(n)!) && !notBuilding.has(n) && !renamedSkip.has(n);
  // A table a blocking check reads exists when the step runs: it was built, or this run builds it first (it is in
  // the step's orderAfter). A warning does not wait for the tables it reads: one this run builds exists for it
  // only when it is built before the asset anyway, through what the asset must run after.
  const exists = (n: string) => entry(n) !== null || builds(n);
  const before = (name: string) => new Set(neededBy([name], (n) => [...(bound.inputs.get(n) ?? []), ...(byName.get(n)?.orderAfter ?? [])]));
  // The never-built assets at the root of a missing input: itself, unless it reads never-built assets in turn.
  // `croft run <roots>` builds them and then, downstream, the input and the step.
  const rootsOf = (x: string, seen: Set<string> = new Set()): string[] => {
    const known = notBuilding.get(x);
    if (known) return known;
    seen.add(x);
    const deeper = (bound.inputs.get(x) ?? []).filter((y) => !seen.has(y) && byName.has(y) && entry(y) === null);
    return deeper.length ? [...new Set(deeper.flatMap((y) => rootsOf(y, seen)))] : [x];
  };
  const steps: PlannedStep[] = [];
  const fileDirs = new Set<string>();
  for (const name of order) {
    const a = byName.get(name)!;
    const t = taken.get(name)!;
    let first: Set<string> | undefined;
    const checkTables = unbuiltCheckTables(a, byName, {
      exists, existsForWarning: (n) => entry(n) !== null || (builds(n) && (first ??= before(name)).has(n)), builtLater: builds,
    });
    const step = stepOf(a, t, {
      inputs: bound.inputs.get(name) ?? a.inputs, readBy: graph.readBy(name), entry,
      bind: bound, uncertain: uncertain(name),
      cycle: graph.cycles.findIndex((c) => c.includes(name)),
      checkTables,
    });
    if (step.rebuild && (step.kind === "rows" || step.kind === "file")) {
      // A reader rebuilt in the same run asks for its own reprocessing.
      const paid = paidReadersOf(name, step.readBy, byName).filter((r) => !taken.get(r)?.reasons.has("rebuild"));
      if (paid.length) step.paidReaders = paid;
    }
    // --from: only fetches run (the runner skips every other step). A transform is skipped, whatever reads a
    // backfilled ingest included; in a bare run or a glob, so is an ingest --from cannot apply to (one named
    // exactly is refused by the runner's checkRunFlags instead).
    if (i.from !== undefined) {
      const ingest = step.kind === "rows" || step.kind === "file";
      if (!ingest || (!exact.has(name) && loadErrors(step).length === 0 && backfillUnsupported(step) !== null)) {
        step.action = "skip";
        step.reason = FROM_ONLY_MERGE;
      }
    }
    // ASSET_RENAMED: never built from scratch. Named exactly, the step fails before it runs; otherwise it is skipped.
    const own = renamedCause.get(name);
    if (own && step.action !== "skip" && loadErrors(step).length === 0) {
      step.renamed = { from: own.from, to: own.to, unfinished: own.unfinished === true };
      const p: Problem = { ...renamedProblem(own), asset: name, file: step.file };
      if (exact.has(name)) step.problems.push(p);
      else {
        skipRenamed(step, own, p);
        renamedSkip.add(name);
      }
    }
    // An input that will not exist when the step runs: never built, and not built by this run (not taken, or
    // skipped for the same reason). The step would fail with "no table named ..."; it is skipped instead, naming
    // the run that builds the input, or the rename that adopts it. An input the run takes that fails is the runner's
    // news: it skips the step.
    if (step.action !== "skip" && loadErrors(step).length === 0) {
      const via = step.inputs.find((x) => x !== name && entry(x) === null && renamedCause.has(x) && !builds(x));
      const missing = step.inputs.filter((x) => x !== name && byName.has(x) && entry(x) === null && (!taken.has(x) || notBuilding.has(x)));
      if (via !== undefined) {
        const cause = renamedCause.get(via)!;
        skipForRenamedInput(step, via, cause);
        renamedCause.set(name, cause);
        renamedSkip.add(name);
      } else if (missing.length) {
        const roots = [...new Set(missing.flatMap((x) => rootsOf(x)))];
        notBuilding.set(name, roots);
        skipForInputs(step, missing, roots);
      }
    }
    if (i.due) applyDue(step, i.due);
    else if (i.waits && step.action !== "skip") {
      const w = i.waits(step.asset, step.file);
      if (w) {
        step.hold = "retry_after";
        step.reason = `held: ${w.reason}`;
        step.problems.push(w.problem);
      }
    }
    if (step.kind === "file" && step.action !== "skip" && a.ts?.definition) {
      for (const d of fileDirsOf(i.root, a.ts.definition.config as FileIngest)) fileDirs.add(d);
    }
    steps.push(step);
  }
  return {
    steps,
    order,
    problems: project.problems.filter((p) => p.code !== "CYCLE"),
    fileDirs: [...fileDirs].filter((d) => d !== join(i.root, "files")),
    allowFailure: Object.fromEntries(project.assets.flatMap((a) =>
      a.kind === "ingest" && a.ts?.spec ? [[a.name, a.ts.spec.allowFailure === true] as const] : [])),
  };
}

/**
 * --due on one step: a transform the tick found stale that is up to date by now is skipped (another run built it
 * meanwhile); a step the scheduler must not run is held, with its reason and problem, and runs nothing, even when
 * its code does not load (an edit in progress); a due ingest notes the fire it handles.
 */
function applyDue(step: PlannedStep, due: DuePlanning): void {
  if (step.action === "skip") return;
  const transform = step.kind === "sql" || step.kind === "transform";
  if (transform && step.reasons.length === 0) {
    step.action = "skip";
    step.reason = "up to date: nothing it reads changed since the scheduler found it due";
    return;
  }
  const h = due.hold({
    asset: step.asset, file: step.file, kind: step.kind, ...(step.codeHash ? { codeHash: step.codeHash } : {}), ok: loadErrors(step).length === 0,
    ...(step.spec ? { secrets: step.spec.secrets } : {}), ...(step.approvalCarries ? { approvalCarries: true } : {}),
  });
  if (h) {
    step.hold = h.hold;
    step.reason = h.reason;
    if (h.problem) step.problems.push({ ...h.problem, asset: h.problem.asset ?? step.asset });
    return;
  }
  // Code the plan did not import is not the code a human ran: it never runs here, whatever the hold said (an
  // approval between the import and the hold).
  if (step.notImported) {
    step.hold = "code_not_run_by_hand";
    step.reason = "held: its code has not been run by hand yet";
    return;
  }
  const fire = transform ? null : due.fire({ asset: step.asset, ...(step.spec?.schedule !== undefined ? { schedule: step.spec.schedule } : {}) });
  if (fire) step.fire = fire;
}

function viewOf(a: ResolvedAsset, inputs: readonly string[], entry: (name: string) => CatalogAsset | null): StaleView {
  return {
    asset: a.name, file: a.file, kind: a.kind ?? "ingest", incremental: a.incremental.kind === "new-rows", inputs,
    ...(a.codeHash ? { codeHash: a.codeHash } : {}), ...(a.ts?.uncounted ? { uncounted: a.ts.uncounted } : {}), entry: entry(a.name),
    inputEntries: Object.fromEntries(inputs.map((x) => [x, entry(x)])),
    ...(a.timeZoneChanged ? { builtInZone: a.timeZoneChanged.from } : {}),
    ...(a.engineChanged ? { engineChanged: a.engineChanged } : {}),
  };
}

/**
 * Whether an SQL asset's bind could still change before it runs: it reads, directly or through SQL the run
 * rebuilds, an ingest or TS transform the run refreshes first, whose columns may grow or change type then.
 */
function uncertainty(byName: ReadonlyMap<string, ResolvedAsset>, inputs: ReadonlyMap<string, readonly string[]>,
  taken: ReadonlyMap<string, unknown>): (name: string) => boolean {
  const memo = new Map<string, boolean>();
  const shapeMayChange = (name: string): boolean => {
    if (!taken.has(name)) return false;                      // not run: its readers read the table as it is
    if (byName.get(name)?.kind !== "sql") return true;
    return bindMayChange(name);
  };
  const bindMayChange = (name: string): boolean => {
    const known = memo.get(name);
    if (known !== undefined) return known;
    memo.set(name, true);                                    // a cycle: unknown
    const out = (inputs.get(name) ?? []).some((x) => x !== name && byName.has(x) && shapeMayChange(x));
    memo.set(name, out);
    return out;
  };
  return bindMayChange;
}

interface StepContext {
  inputs: string[];
  readBy: string[];
  entry: (name: string) => CatalogAsset | null;
  bind: ProjectBind;
  /** The bind could still change before the step runs (uncertainty()). */
  uncertain: boolean;
  /** Index of the cycle it is on in graph.cycles (and bind.problems), or -1. */
  cycle: number;
  /** Its checks and warnings that read a table that will not exist when they run (unbuiltCheckTables). */
  checkTables: CheckTables;
}

function stepOf(a: ResolvedAsset, t: Taken, c: StepContext): PlannedStep {
  const kind = stepKindOf(a);
  const spec = a.ts?.spec;
  const rebuild = t.reasons.has("rebuild");
  // An incremental TS transform rebuilt from scratch processes every input row again: a rebuild, not an update.
  const action: PlannedStep["action"] = kind === "rows" || kind === "file" ? "fetch"
    : kind === "transform" && a.incremental.kind === "new-rows" && !rebuild ? "update" : "rebuild";
  let problems = [...a.problems];
  const r = c.bind.results.get(a.name);
  if (r) {
    const found = r.problems.filter((p) => p.code !== "INPUT_NOT_BUILT" && (!c.uncertain || INPUT_INDEPENDENT.has(p.code)));
    // The loader's SQL_SYNTAX, or the QUOTE_IDENTIFIER that replaces it (quoting a keyword fixes the parse).
    if (found.some((p) => p.code === "QUOTE_IDENTIFIER")) problems = problems.filter((p) => p.code !== "SQL_SYNTAX");
    const syntax = problems.some((p) => p.code === "SQL_SYNTAX");
    problems.push(...found.filter((p) => !(syntax && p.code === "SQL_SYNTAX")).map((p) => ({ ...p, asset: p.asset ?? a.name })));
  }
  if (c.cycle >= 0) {
    const cycle = c.bind.problems[c.cycle];
    if (cycle) problems.push({ ...cycle, asset: a.name, file: a.file });
  }
  problems.push(...c.checkTables.problems);
  const view = viewOf(a, c.inputs, c.entry);
  // A rebuild redoes the rows older code built: the warning about them does not apply to it.
  if (kind === "transform" && a.incremental.kind === "new-rows" && !rebuild) {
    const edited = editedProblem(view);
    if (edited) problems.push(edited);
  }
  const reasons = [...t.reasons];
  return {
    asset: a.name, file: a.file, path: a.path, kind, action, reasons, reason: reasonText(a, t, view), problems,
    ...(rebuild ? { rebuild: true as const } : {}), ...(a.notImported ? { notImported: true as const } : {}),
    ...(a.approvalCarries ? { approvalCarries: true as const } : {}),
    ...(t.readers.length ? { neededBy: [...t.readers] } : {}),
    ...(a.ts ? { loaded: a.ts } : {}), ...(spec ? { spec } : {}), ...(a.sql ? { sql: a.sql } : {}),
    inputs: [...c.inputs], orderAfter: [...new Set([...a.orderAfter, ...c.inputs])], readBy: c.readBy,
    checks: a.checks.filter((x) => !c.checkTables.skipped.has(x)),
    ...(a.usesHttp !== undefined ? { usesHttp: a.usesHttp } : {}), ...(a.confirmAbove !== undefined ? { confirmAbove: a.confirmAbove } : {}),
    write: a.write, key: a.key, incremental: a.incremental,
    behavior: a.behavior || behaviorLabel(a.write, a.key), words: a.words,
    ...(a.codeHash ? { codeHash: a.codeHash } : {}),
    behaviorHash: a.behaviorHash || behaviorHash(a.write, a.key, a.incremental),
    retries: spec?.retries ?? DEFAULT_RETRIES, timeoutMs: spec?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    ...(a.output ? { output: a.output } : {}),
  };
}

/** What unbuiltCheckTables finds: the step's problems, and the warnings left out of it. */
interface CheckTables { problems: Problem[]; skipped: Set<Check> }

/**
 * Checks and warnings reading a table that will not exist when they run. The check could only fail with
 * "Table ... does not exist" and a hint to correct a check that is right, so the step names the table instead:
 * - a blocking check (its table is ordered first): an asset never built that this run does not build either.
 *   It fails the step before it runs (CHECK_INVALID); `--upstream` builds such a table first;
 * - a warning (its table is not ordered first, §3f): also a table this run builds that is not built before the
 *   asset anyway (downstream of it, say). A warning never blocks, so it is left out of this run, with an info
 *   note (INPUT_NOT_BUILT); once its table is built it reads it as it is.
 */
function unbuiltCheckTables(a: ResolvedAsset, byName: ReadonlyMap<string, ResolvedAsset>,
  o: { exists: (name: string) => boolean; existsForWarning: (name: string) => boolean; builtLater: (name: string) => boolean }): CheckTables {
  const out: CheckTables = { problems: [], skipped: new Set() };
  let text: string | undefined;
  const lineOf = (c: Check) => {
    text ??= readText(a.path);
    const at = text.split("\n").findIndex((l) => l.includes(c.source));
    return at >= 0 ? { line: at + 1 } : {};
  };
  for (const c of a.checks) {
    for (const read of new Set(c.reads)) {
      const table = assetNamed(byName, read);
      if (!table || table === a.name) continue;
      if (c.blocking) {
        if (o.exists(table)) continue;
        out.problems.push(problem("CHECK_INVALID", {
          asset: a.name, file: a.file, ...lineOf(c),
          message: `${a.name}: the check ${JSON.stringify(c.source)} reads ${table}, which has never been built`,
          hint: `build ${table} first (croft run ${table}), or both in one run: croft run ${a.name} --upstream`,
          fix: { kind: "command", description: `build ${table}, then ${a.name}`, command: `croft run ${a.name} --upstream` },
          details: { check: c.source, blocking: true, table },
        }));
        continue;
      }
      if (o.existsForWarning(table) || out.skipped.has(c)) continue;
      out.skipped.add(c);
      out.problems.push(problem("INPUT_NOT_BUILT", {
        asset: a.name, file: a.file, ...lineOf(c),
        message: `${a.name}: the warning ${JSON.stringify(c.source)} reads ${table}, which has not been built yet, so it is skipped in this run`,
        hint: o.builtLater(table)
          ? `this run builds ${table}, but a warning does not wait for the tables it reads; it runs from the next run on`
          : `a warning never blocks; it runs once ${table} has been built (croft run ${table})`,
        details: { check: c.source, table },
      }));
    }
  }
  return out;
}

/** Skip a step whose inputs will not exist when it runs (planRun): INPUT_NOT_BUILT, with the run that builds
 *  `roots` (the never-built assets at the root of the missing inputs), and so the missing inputs and the step. */
function skipForInputs(step: PlannedStep, missing: readonly string[], roots: readonly string[]): void {
  const one = missing.length === 1;
  const them = listed(missing);
  const build = `croft run ${roots.join(" ")}`;
  step.action = "skip";
  // The runner shows the reason as the step's skippedBecause, so it carries the command that builds the input.
  step.reason = `input ${them} ${one ? "has" : "have"} never been built, and this run does not build ${one ? "it" : "them"} (${build} does)`;
  step.problems.push({
    ...problem("INPUT_NOT_BUILT", {
      asset: step.asset, file: step.file,
      message: `${step.asset} reads ${them}, which ${one ? "has" : "have"} never been built, and this run does not build ${one ? "it" : "them"}`,
      hint: `build ${listed(roots)} first (${build}), or both in one run: croft run ${step.asset} --upstream`,
      fix: { kind: "command", description: `build ${listed(roots)}, then what reads ${roots.length === 1 ? "it" : "them"}`, command: build },
      details: { input: missing[0]!, inputs: [...missing], notBuilt: [...roots] },
    }),
    // The asset the run was asked for is not built: more than a note.
    severity: "warning",
  });
}

/** The INPUT_NOT_BUILT a step was skipped with (skipForInputs), if it was. */
export function inputNotBuilt(step: Pick<PlannedStep, "action" | "problems">): Problem | undefined {
  return step.action === "skip" ? step.problems.find((p) => p.code === "INPUT_NOT_BUILT" && Array.isArray(p.details?.inputs)) : undefined;
}

/** The problem a step was skipped with, which the run and the dry run report: INPUT_NOT_BUILT (skipForInputs), or
 *  ASSET_RENAMED (skipRenamed). A step skipped for a renamed input has none of its own: its input's says it. */
export function skipProblem(step: Pick<PlannedStep, "action" | "problems">): Problem | undefined {
  if (step.action !== "skip") return undefined;
  return inputNotBuilt(step) ?? step.problems.find((p) => p.code === "ASSET_RENAMED");
}

/**
 * The assets findRenamed reports (project/rename.ts): the new name of each asset renamed outside croft, and both
 * names of a croft rename that did not finish, with the code hashes the plan resolved (an asset not imported is
 * hashed without running it). A project whose files or mirror cannot be read reports none: the run goes on.
 */
async function renamedIn(root: string, catalog: readonly CatalogAsset[], byName: ReadonlyMap<string, ResolvedAsset>): Promise<Map<string, RenamedAsset>> {
  const out = new Map<string, RenamedAsset>();
  try {
    const codeHash = (n: string) => {
      const a = byName.get(n);
      return a && a.loaded ? a.codeHash ?? null : undefined;
    };
    for (const r of await findRenamed(root, { catalog, codeHash })) {
      if (!out.has(r.to)) out.set(r.to, r);
      if (r.unfinished && !out.has(r.from)) out.set(r.from, r);
    }
  } catch {
    // Nothing is reported; validate and status say the same when they can read the project.
  }
  return out;
}

/** Skip a renamed asset (a bare run, a glob, or taken for another reason): ASSET_RENAMED as a warning, and the rename
 *  that adopts its table (never a run, which would build it again from scratch). */
function skipRenamed(step: PlannedStep, r: RenamedAsset, p: Problem): void {
  const rename = `croft rename ${r.from} ${r.to}`;
  const again = step.kind === "rows" || step.kind === "file" ? "fetch everything again" : "build it again from scratch";
  step.action = "skip";
  step.reason = r.unfinished
    ? `${rename} did not finish: ${step.asset} does not run until the same command finishes it`
    : `looks like ${r.from} renamed outside croft: ${rename} adopts its table and state (a run would ${again})`;
  step.problems.push({ ...p, severity: "warning" });
}

/** Skip a step that needs a renamed asset (or a step skipped for one) that has no table. */
function skipForRenamedInput(step: PlannedStep, input: string, r: RenamedAsset): void {
  const rename = `croft rename ${r.from} ${r.to}`;
  step.action = "skip";
  step.renamed = { from: r.from, to: r.to, unfinished: r.unfinished === true };
  const what = input === r.to ? "it" : `it needs ${r.to}, which`;
  step.reason = r.unfinished
    ? `input ${input} has never been built: ${rename} did not finish (the same command finishes it)`
    : `input ${input} has never been built: ${what} looks like ${r.from} renamed outside croft (${rename} adopts its table)`;
}

// ---------------------------------------------------------------------------------------------------------
// What the catalog mirror shows of an ingest's code change (§6 "Behavior changes", "Pin changes"), before a run

/** An ingest as its code says it writes now: a planned step, or a resolved asset (validate, status). */
export interface BehaviorSide {
  asset: string;
  file: string;
  kind: StepKind;
  /** The code hash now; unknown (undefined) means nothing is compared. */
  codeHash?: string;
  write: WriteMode;
  key: readonly string[];
  incremental: Incremental;
  behaviorHash: string;
  pins?: Record<string, { type: string; format?: string }>;
}

/** A resolved asset as the mirror-side checks take it (validate, status): an ingest whose definition loaded, else
 *  null (a broken one keeps default settings, which would look like a change). */
export function resolvedSide(a: ResolvedAsset): BehaviorSide | null {
  if (a.kind !== "ingest" || !a.ts?.spec) return null;
  return {
    asset: a.name, file: a.file, kind: stepKindOf(a), ...(a.codeHash ? { codeHash: a.codeHash } : {}), write: a.write, key: a.key,
    incremental: a.incremental, behaviorHash: a.behaviorHash, pins: a.pins,
  };
}

/** A change of how an ingest writes its rows, as the mirror shows it, with the problem a run would raise. */
export interface PendingBehavior {
  change: BehaviorChange;
  /** The stored rows, as the mirror has them. */
  rows: number;
  /** An append ingest gaining a key with its cursor field unchanged: the run counts the stored rows with the same key
   *  and asks to convert them in place (convert_key; applied without asking when none repeats, INGEST_CONFIG_CHANGED
   *  when one has no key). Otherwise the run fails before it fetches. */
  convertible: boolean;
  /** INGEST_CONFIG_CHANGED with the run's fixes: an error when the run would fail, a warning when it would ask. */
  problem: Problem;
}

/** Whether the mirror's entry was built by other code than the ingest's now: only then can its behavior or pins
 *  differ. An unknown hash on either side is no change (§5: unknowns are for the run to find). */
function editedIngest(a: BehaviorSide, entry: CatalogAsset | null): entry is CatalogAsset {
  return (a.kind === "rows" || a.kind === "file") && entry !== null && entry.kind === "ingest" && entry.rows > 0
    && !!a.codeHash && !!entry.codeHash && a.codeHash !== entry.codeHash;
}

/**
 * INGEST_CONFIG_CHANGED before a run, from the catalog mirror: the write mode, key and cursor field it recorded at the
 * last commit against the code now (load/config-change.ts behaviorChange, as the run compares _croft.assets). A file
 * ingest's incremental setting is not in the mirror, so only its write mode and key count here; the run checks it.
 * null when nothing that counts changed, or the table has no rows.
 */
export function pendingBehavior(a: BehaviorSide, entry: CatalogAsset | null): PendingBehavior | null {
  if (!editedIngest(a, entry)) return null;
  const stored: Incremental = entry.cursor ? { kind: "cursor", field: entry.cursor.field, lookbackMs: 0 }
    : a.kind === "file" && a.incremental.kind !== "cursor" ? a.incremental : { kind: "none" };
  const change = behaviorChange(
    // The lake's own hash, where the entry was filled from it: it covers the cursor field, which such an entry may lack.
    { kind: entry.kind, write: entry.write, key: entry.key, behaviorHash: entry.lake?.behaviorHash ?? behaviorHash(entry.write, entry.key, stored) },
    { write: a.write, key: a.key, behaviorHash: a.behaviorHash, hashWith: (w, k) => behaviorHash(w, k, a.incremental) },
  );
  if (!change) return null;
  const incremental = {
    from: entry.cursor && !(a.incremental.kind === "cursor" && a.incremental.field === entry.cursor.field) ? entry.cursor.field : null,
    to: incrementalWords(a.incremental),
  };
  const convertible = change.appendGainsKey;
  return { change, rows: entry.rows, convertible, problem: configChangedProblem(a, change, entry.rows, incremental, convertible) };
}

/** A pin that differs from its column's stored type, as the mirror has it. */
export interface PendingPin { column: string; from: string; to: string }

/**
 * Pins that differ from their column's stored type in the mirror (§6 "Pin changes"): the run tests the stored values
 * first, retypes the column directly when none would change, and asks (pin_change, the table to the trash first)
 * when some would. A NULL-only placeholder, an alias of the stored type, and a pin that is no plain type (the run's
 * ASSET_INVALID) are not listed.
 */
export function pendingPins(a: BehaviorSide, entry: CatalogAsset | null): PendingPin[] {
  if (!editedIngest(a, entry) || !a.pins) return [];
  const pins = normalizePins(a.pins);
  const out: PendingPin[] = [];
  for (const c of entry.columns) {
    if (isReservedColumn(c.name) || c.pending) continue;
    const pin = pinFor(pins, c.name, c.sourceName);
    if (!pin) continue;
    let to: string;
    try {
      to = normalizeType(safeType(pin.type, c.name));
    } catch {
      continue;
    }
    const from = normalizeType(c.type);
    if (to !== from) out.push({ column: c.name, from, to });
  }
  return out;
}

/** An ingest's incremental setting in words, as the run's INGEST_CONFIG_CHANGED says it. */
function incrementalWords(i: Incremental): string {
  return i.kind === "cursor" ? i.field : i.kind === "files" ? "new and changed files" : i.kind === "new-rows" ? "new rows" : "none";
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "merge by id", "append (key id)", "replace": how the run's INGEST_CONFIG_CHANGED names a behavior. */
function writeLabel(b: { write: WriteMode; key: readonly string[] }): string {
  const k = b.key.join(", ");
  if (b.write === "merge") return `merge by ${k}`;
  return b.key.length ? `${b.write} (key ${k})` : b.write;
}

/**
 * INGEST_CONFIG_CHANGED as validate, status and the dry run report it before a run, with the run's fixes and words
 * (load/config-change.ts configChanged): put the change back (an edit), or ask the user about `croft run x --rebuild`,
 * and for an append ingest gaining a key, about converting in place. The run's own problem also counts the duplicates
 * and the rows without a key, which only the warehouse knows.
 */
function configChangedProblem(a: BehaviorSide, change: BehaviorChange, rows: number, incremental: { from: string | null; to: string },
  convertible: boolean): Problem {
  const { asset, file } = a;
  const key = (k: readonly string[]) => (k.length ? k.join(", ") : "none");
  const parts: string[] = [];
  if (change.changed.includes("write")) parts.push(`write: ${change.from.write} → ${change.to.write}`);
  if (change.changed.includes("key")) parts.push(`key: ${key(change.from.key)} → ${key(change.to.key)}`);
  if (change.changed.includes("incremental")) {
    parts.push(incremental.from !== null ? `incremental: ${incremental.from} → ${incremental.to}` : `incremental: now ${incremental.to}`);
  }
  const what = change.changed.map((p) => (p === "write" ? "write mode" : p === "key" ? "key" : "incremental field")).join(" and ");
  const rebuild = `croft run ${asset} --rebuild refetches everything under the new rules (its table goes to the trash first, and it asks for confirmation)`;
  const fixes: Fix[] = [
    { kind: "edit", description: `put the ${what} back as it was (${parts.join("; ")})`, file },
    { kind: "manual", requiresHuman: true, description: `ask the user whether to refetch from the source: ${rebuild}` },
  ];
  const were = rows === 1 ? "was" : "were";
  const details = { changed: change.changed, from: change.from, to: change.to, rows, convertible, pending: true, fixes };
  if (convertible) {
    const k = change.to.key.join(", ");
    fixes.push({ kind: "manual", requiresHuman: true, description: `ask the user whether to convert in place: croft run ${asset} asks for confirmation, moves the table to the trash first, then keeps the latest row of each ${k}` });
    return {
      ...problem("INGEST_CONFIG_CHANGED", {
        asset, file,
        message: `${asset} now has the key ${k}, but its ${plural(rows, "stored row")} ${were} appended without one: croft run ${asset} counts the stored rows with the same ${k} and asks before converting them in place (it keeps the latest row of each ${k}, and the table goes to the trash first)`,
        hint: `ask the user; if they agree, croft run ${asset} asks for the conversion and they confirm it. Otherwise remove the key again, or ${rebuild}`,
        effect: `croft run ${asset} stops to ask before it fetches anything`,
        fix: fixes[0], details,
      }),
      severity: "warning",
    };
  }
  return problem("INGEST_CONFIG_CHANGED", {
    asset, file,
    message: `${asset}'s ${plural(rows, "stored row")} ${were} written as ${writeLabel(change.from)}, but its code now says ${writeLabel(change.to)} (${parts.join("; ")}); croft does not rewrite stored rows on its own`,
    hint: `put the ${what} back as it was in ${file}, or ${rebuild}`,
    effect: `croft run ${asset} fails before it fetches anything`,
    fix: fixes[0], details,
  });
}

/** The next step for a step skipped with INPUT_NOT_BUILT: its fix, the run that builds the never-built input. */
export function buildFirst(p: Problem): { command: string; reason: string } | null {
  if (p.fix?.kind !== "command") return null;
  const inputs = Array.isArray(p.details?.inputs) ? p.details.inputs.map(String) : [];
  const roots = Array.isArray(p.details?.notBuilt) ? p.details.notBuilt.map(String) : inputs;
  const one = roots.length === 1;
  const direct = roots.length === inputs.length && roots.every((r) => inputs.includes(r));
  const what = direct ? (one ? "it" : "them") : `${listed(inputs)}, which ${inputs.length === 1 ? "needs" : "need"} ${one ? "it" : "them"}`;
  return { command: p.fix.command, reason: `build ${listed(roots)} first: ${p.asset ?? "a step"} reads ${what}, and ${one ? "it has" : "they have"} never been built` };
}

/** "a", "a and b", "a, b and c". */
function listed(list: readonly string[]): string {
  return list.length <= 1 ? list.join("") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`;
}

/** The asset a check's table names: exactly, else the one that matches without regard to case. */
function assetNamed(byName: ReadonlyMap<string, ResolvedAsset>, name: string): string | undefined {
  if (byName.has(name)) return name;
  const hits = [...byName.keys()].filter((n) => n.toLowerCase() === name.toLowerCase());
  return hits.length === 1 ? hits[0] : undefined;
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** A few names, then how many more. */
function names(list: readonly string[], max = 3): string {
  return list.length <= max ? list.join(", ") : `${list.slice(0, max).join(", ")} and ${list.length - max} more`;
}

/** The step's reason in words (PlannedStep.reason). An ingest's is "requested": the run output and the dry run
 *  describe its window and behavior instead. */
function reasonText(a: ResolvedAsset, t: Taken, view: StaleView): string {
  const parts: string[] = [];
  const rebuild = t.reasons.has("rebuild");
  if (t.reasons.has("requested")) parts.push("requested");
  if (t.reasons.has("schedule_due")) parts.push("scheduled");
  if (rebuild) parts.push("from scratch (--rebuild)");
  if (!isTransform(a)) return parts.join("; ") || "requested";
  // Forward-only: an incremental TS transform processes new input rows only, until it is rebuilt.
  const forwardOnly = a.kind === "ts" && a.incremental.kind === "new-rows" && !rebuild;
  if (t.reasons.has("never_built")) parts.push("never built");
  const zone = a.timeZoneChanged;
  const engine = engineChangeOf(view);
  if (t.reasons.has("code_changed")) {
    parts.push(zone ? `time zone changed (${zone.from} → ${zone.to})` : engine ? engineWords(engine) : `${a.kind === "sql" ? "SQL" : "code"} changed (${a.file})`);
  }
  const entry = view.entry;
  const changed: string[] = [];
  const replaced: string[] = [];
  if (entry) {
    for (const input of view.inputs) {
      if (!view.inputEntries[input]) continue;
      const alone = staleReasons({ ...view, inputs: [input] });
      if (alone.includes("input_changed")) changed.push(input);
      if (alone.includes("input_replaced")) replaced.push(input);
    }
  }
  const are = (list: readonly string[], one: string, many: string) =>
    `${list.length === 1 ? "input" : "inputs"} ${names(list)} ${list.length === 1 ? one : many}`;
  if (changed.length) parts.push(are(changed, "has new rows", "have new rows"));
  // The rows a restore brought back are not new rows to an incremental transform (§6 "Trash, restore and delete":
  // "input restored; --rebuild offered").
  if (replaced.length) {
    parts.push(`${are(replaced, "was replaced", "were replaced")} (restored, or changed outside croft)`
      + (forwardOnly ? `: only new input rows are processed, and ${rebuildCommand(a.name)} redoes every row` : ""));
  }
  // What an input the run refreshes first may bring (a transform never built reads all of it anyway).
  const fresh = t.feeding.filter((x) => !changed.includes(x));
  if (fresh.length && !t.reasons.has("never_built")) parts.push(are(fresh, "may have new rows", "may have new rows"));
  // Taken for the SQL that reads its new output (pullReshaped): why a run that did not name it rebuilds it.
  if (t.readers.length) {
    parts.push(`${names(t.readers)} ${t.readers.length === 1 ? "reads" : "read"} ${t.reasons.has("never_built") ? "it" : "its new columns"}`);
  }
  if (forwardOnly && entry?.codeHash && a.codeHash) {
    parts.push(entry.codeHash === a.codeHash ? "(TS code unchanged)"
      : zone ? `(time zone changed from ${zone.from}: the new zone applies to new input rows only)`
        : "(code edited: the new code applies to new input rows only)");
  }
  return parts.join("; ").replace(/; \(/g, " (") || "requested";
}

// ---------------------------------------------------------------------------------------------------------
// Backfills (§8): which assets `--from` applies to

/**
 * BACKFILL_UNSUPPORTED for everything but cursor ingests; append ingests are checked against the saved
 * cursor by the ingest step (BACKFILL_WOULD_DUPLICATE). null when `--from` applies. The texts are §8's table:
 * where a rebuild is the backfill, they name --rebuild. A rebuild that trashes and asks (a file ingest, an
 * incremental TS transform) is in the hint and a human's fix, never a command fix (§4.3: a destructive command is
 * the user's to run).
 */
export function backfillUnsupported(step: Pick<PlannedStep, "asset" | "file" | "kind" | "incremental" | "write">): CroftError | null {
  const at = { asset: step.asset, file: step.file };
  const rebuild = rebuildCommand(step.asset);
  const trashFirst = "its table goes to the trash first, after confirmation";
  if (step.kind === "transform" && step.incremental.kind === "new-rows") {
    return new CroftError("BACKFILL_UNSUPPORTED", {
      ...at, message: `${step.asset} is a transform; --from applies to merge ingests`,
      hint: `use ${rebuild}: it processes every input row again with the code as it is now (${trashFirst})`,
      fix: {
        kind: "manual", requiresHuman: true,
        description: `ask the user whether ${step.asset} should process every input row again (its code may pay per row); only after a yes: ${rebuild}`,
      },
    });
  }
  if (step.kind === "sql" || step.kind === "transform") {
    return new CroftError("BACKFILL_UNSUPPORTED", {
      ...at, message: `${step.asset} is a transform; --from applies to merge ingests`,
      hint: `use ${rebuild}: a transform is recomputed from its inputs`,
      fix: { kind: "command", description: "recompute the transform", command: rebuild },
    });
  }
  if (step.kind === "file") {
    return new CroftError("BACKFILL_UNSUPPORTED", {
      ...at, message: `${step.asset} is a file ingest; --from applies to merge ingests`,
      hint: `changed files reload automatically; ${rebuild} reloads all files (${trashFirst})`,
      fix: { kind: "command", description: "load the new and changed files", command: `croft run ${step.asset}` },
    });
  }
  if (step.incremental.kind !== "cursor" || step.write === "replace") {
    return new CroftError("BACKFILL_UNSUPPORTED", {
      ...at, message: `${step.asset} is a replace ingest; --from applies to merge ingests`,
      hint: `replace ingests always fetch everything: croft run ${step.asset}`,
      fix: { kind: "command", description: "fetch everything", command: `croft run ${step.asset}` },
    });
  }
  return null;
}

/** BACKFILL_WOULD_DUPLICATE: an append ingest re-reading rows it already has. */
export function backfillWouldDuplicate(step: PlannedStep, since: string | number, saved: string): CroftError {
  return new CroftError("BACKFILL_WOULD_DUPLICATE", {
    asset: step.asset, file: step.file,
    message: `${step.asset} appends rows; --from ${since} is before its saved position ${saved}, so the rows in between would be stored twice`,
    hint: "add a key so re-read rows replace their old versions, or pass a --from after the saved position",
    fix: { kind: "edit", description: 'add key: "<the column that identifies a row>" to the asset', file: step.file },
    details: { since, saved },
  });
}

/** Problems a step's loaded asset carries, with error severity first. */
export function loadErrors(step: Pick<PlannedStep, "problems">): Problem[] {
  return step.problems.filter((p) => p.severity === "error");
}
