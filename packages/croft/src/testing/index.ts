// @zabaca/croft/test: build assets from made-up rows (testing/api.d.ts says what a test sees).
//
// Not a second implementation of a run. The plan is run/plan.ts's, and every asset is built by the step a run uses
// (runIngest, runSqlStep, runTransform) in a warehouse in a temporary folder, the way `croft preview` builds in its
// own database. So SQL loading, the gate, the session and its time zone, types, dependency order and checks are the
// ones `croft run` has. What differs:
//   - a given asset runs as a rows ingest that yields the given rows, under the asset's name, key and declared
//     columns;
//   - checks run after the write, not inside it (as in a preview), so the rows of a failed check can be read; what
//     reads the asset is still not built;
//   - the warehouse is a new file, whatever croft.json says: a lake project's catalog and bucket are not opened,
//     and secretsFrom is not run;
//   - the loaded project is kept between builds while its files are unchanged, and the TypeScript a build runs is
//     run again for it (testing/code.ts);
//   - fetch, the hidden names of process.env and, when asked, Date are swapped under the asset's code
//     (testing/sandbox.ts).
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checksHook, runWarnings } from "../checks/run.ts";
import { type Code, CroftError, problem } from "../core/errors.ts";
import { leavingFds } from "../core/output.ts";
import { now as clockNow } from "../core/time.ts";
import type { Check, Problem, StepResult } from "../core/types.ts";
import { closeWarehousesUnder, type DuckWarehouse, openWarehouse } from "../db/warehouse.ts";
import { LogWriter } from "../history/logs.ts";
import { newRunId, RunsDb } from "../history/runs-db.ts";
import { normalizeType, quoteIdent, safeType } from "../load/evolve.ts";
import { cleanColumnName, STAGE_FILE } from "../load/stage.ts";
import { normalizePins, pinFor, type Pin } from "../load/types.ts";
import { declaredShape } from "../project/declared.ts";
import { ProjectEnv, staticSecrets } from "../project/env.ts";
import { findRoot, loadProject, notFound, type Project, runResources } from "../project/root.ts";
import { didYouMean } from "../project/suggest.ts";
import type { LoadedTsAsset, TsAssetSpec } from "../project/ts-asset.ts";
import { croftError, runIngest, StepProgress } from "../run/ingest.ts";
import { scanImportGraph } from "../project/ts-asset.ts";
import { loadErrors, type PlannedStep } from "../run/plan.ts";
import { withProjectChecks } from "../run/runner.ts";
import { runSqlStep } from "../run/sql.ts";
import type { StepInput, StepOutcome } from "../run/step.ts";
import { runTransform } from "../run/transform.ts";
import type { FileIngest, IngestContext, RowsIngest, RowSource, TransformConfig, TransformContext } from "../types.ts";
import type { BuildOptions, Built, ColumnPin, GivenRows, Row, TestCheck, TestColumn } from "./api.d.ts";
import { awaitRefusal, dotenvNames, importAnew, type Imported, inEnvironment, type ProjectCode, projectCode, refuseUnseen, spelledIn } from "./code.ts";
import { atTime, hideFrom, isKey, newRequests, type Requests, withClock, withRequests } from "./sandbox.ts";

export type * from "./api.d.ts";

/** A build that failed. The message starts with croft's code, so a test can expect one. */
export class BuildError extends Error {
  override name = "BuildError";
  readonly code: string;
  constructor(readonly problem: Problem) {
    const where = problem.file ? ` (${problem.file}${problem.line !== undefined ? `:${problem.line}` : ""})` : "";
    super(`${problem.code}: ${problem.message}${where}${problem.hint ? `\nhint: ${problem.hint}` : ""}`);
    this.code = problem.code;
  }
}

function fail(code: Code, message: string, hint: string, extra: { asset?: string; file?: string } = {}): never {
  throw new BuildError(problem(code, { message, hint, ...extra }));
}

interface Result {
  rows: Row[];
  columns: TestColumn[];
  checks: TestCheck[];
  warnings: Problem[];
  log: string;
  /** Why it was not built. */
  skipped?: string;
  /** A blocking check failed: what reads it is not built. */
  blocks: boolean;
}

export async function build(assets: string | readonly string[], options: BuildOptions = {}): Promise<Built> {
  const targets = typeof assets === "string" ? [assets] : [...assets];
  const from = resolve(options.root ?? process.cwd());
  const root = findRoot(from);
  // bun test run from a repository's top folder is outside the project.
  if (!root) throw new BuildError({ ...notFound(from, options.root !== undefined).problem, hint: "pass the project's folder, or one under it: build(..., { root: import.meta.dir })" });
  const time = options.now === undefined ? undefined : new Date(options.now).getTime();
  if (Number.isNaN(time)) fail("USAGE_ERROR", `now is not a time: ${JSON.stringify(options.now)}`, 'pass a Date or ISO-8601 text such as "2026-01-31T12:00:00Z"');

  const dir = realpathSync(mkdtempSync(join(tmpdir(), "croft-test-")));
  const requests = newRequests({ stub: options.http, values: new Map(Object.entries(options.secrets ?? {})) });
  const found: { code?: ProjectCode } = {};
  try {
    // The code of an asset runs when it is loaded too: fetch is guarded from before that. The test runner writes to
    // the process meanwhile, so fds 1 and 2 are left to it.
    const results = await leavingFds(() => withRequests(requests, () => {
      const work = () => buildIn(dir, scratchProject(root, dir), targets, options, time, requests, found);
      return time === undefined ? work() : withClock(work);
    }));
    return reader(results);
  } catch (e) {
    const said = (error: BuildError) => saysHidden(error, root, requests.hidden, found.code, options);
    if (e instanceof BuildError) throw said(e);
    const err = croftError(e);
    // The run's hint is to set it in .env, which a test does not read.
    if (err?.code === "SECRET_MISSING") throw new BuildError({ ...err.problem, hint: "pass it to build(): secrets: { NAME: \"a test value\" }" });
    if (err) throw said(new BuildError(missedColumn(err.problem, options.given ?? {})));
    throw e;
  } finally {
    await closeWarehousesUnder(dir);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The project as croft.json has it, with its warehouse and state folder in `dir`, and no lake, secrets command or
 *  request budget: nothing of the project's own is opened for writing, and nothing outside the machine is reached. */
function scratchProject(root: string, dir: string): Project {
  const p = loadProject({ root, env: {} });          // croft.json alone: a server's settings are not the test's (D214)
  return {
    ...p,
    config: { ...p.config, lake: null, secretsFrom: null, http: { budgets: {} } },
    paths: { ...p.paths, database: join(dir, "warehouse.duckdb"), readCopy: join(dir, "warehouse.read.duckdb"), stateDir: join(dir, "state") },
  };
}

async function buildIn(dir: string, project: Project, targets: string[], options: BuildOptions, time: number | undefined,
  requests: Requests, found: { code?: ProjectCode }): Promise<Map<string, Result>> {
  // Only test secrets: neither .env, the shell nor secretsFrom is read for a value, through ctx.secret() or through
  // process.env, which has what bun loaded from .env.
  const env = new ProjectEnv({ root: project.root, fileValues: new Map(Object.entries(options.secrets ?? {})), shell: {} });
  // Every asset, as a first `croft run` would plan it, with nothing of the project's run state.
  const code = found.code = await projectCode(project);
  hideFrom(requests, [...dotenvNames(project), ...code.declared]);
  let plan = await withProjectChecks(code.plan, project, env);
  let byName = new Map(plan.steps.map((s) => [s.asset, s]));
  const given = options.given ?? {};
  let needed = closure(byName, plan.problems, targets, given, options);
  // TypeScript that did not load for the kept plan, as code that checks a key's form will not with a stand-in for it:
  // planned again from how it loads in this build, until no more of it is needed.
  const unloaded = new Set(plan.steps.filter((s) => s.kind !== "sql" && loadErrors(s).length).map((s) => s.asset));
  // Their declarations are not known until they load, and their top level runs again below. Where a secret may be
  // declared through something other than a string, what their own files spell is hidden when it does.
  const spelled = new Map(!code.indirect ? [] : [...unloaded].map((name) =>
    [name, inEnvironment(spelledIn(scanImportGraph(byName.get(name)!.path, project.root).files))] as const));
  let imported = new Map<string, Imported>();
  for (let done = new Set<string>(); ;) {
    for (const name of needed) {
      const step = byName.get(name)!;
      const at = step.kind === "sql" ? undefined : code.awaits.get(realpathSync(step.path));
      if (at === undefined) continue;
      const why = awaitRefusal(step.file, at);
      fail("ASSET_INVALID", why.message, why.hint, { asset: name, file: step.file });
    }
    // The code this build runs, run for it. Planned again, the given assets' too: the plan reads each as it last
    // ran, which was for another build.
    const replan = [...needed].some((n) => unloaded.has(n));
    // A build that needs none of them does not run them, and reads everything else as it would without them.
    if (replan) hideFrom(requests, [...spelled.values()].flat());
    const wanted = plan.order.filter((n) => needed.has(n) && byName.get(n)!.kind !== "sql" && (replan || !Object.hasOwn(given, n)));
    if (wanted.every((n) => done.has(n))) break;
    done = new Set(wanted);
    const loaded = await importAnew(project, code, wanted.map((n) => byName.get(n)!), requests, time, replan);
    imported = loaded.imported;
    if (!loaded.plan) break;
    refuseUnseen(loaded.plan, requests.hidden);
    plan = await withProjectChecks(loaded.plan, project, env);
    byName = new Map(plan.steps.map((s) => [s.asset, s]));
    needed = closure(byName, plan.problems, targets, given, options);
  }
  const outputs = await sqlOutputs(code, Object.keys(given).filter((n) => byName.get(n)!.kind === "sql"));
  for (const name of plan.order.filter((n) => needed.has(n) && !Object.hasOwn(given, n) && byName.get(n)!.kind !== "sql")) {
    const step = byName.get(name)!;
    const { loaded, output, unstubbable } = imported.get(name)!;
    const broken = loaded.problems.find((p) => p.severity === "error");
    if (broken) throw new BuildError(didNotLoad(broken, step));
    if (unstubbable) {
      fail("HTTP_ERROR", `${name} imports ${unstubbable.package} (in ${unstubbable.file}), whose requests a test cannot stub`,
        "use ctx.http or fetch there, or give this asset's rows in `given`. Nothing was run", { asset: name, file: step.file });
    }
    byName.set(name, { ...step, loaded, spec: loaded.spec!, ...(output.length ? { output } : {}) });
  }

  const stateDir = project.paths.stateDir;
  const warehouse = openWarehouse({
    path: project.paths.database, mode: "read_write", writeIntent: false, register: false, label: "the test warehouse",
    // Made-up rows are few, and a thread for each core costs more than it does on them.
    timezone: project.timezone, root: project.root, stateDir, threads: 1, ...runResources(project.config), isTTY: false,
  });
  const runs = RunsDb.open(stateDir);
  const results = new Map<string, Result>();
  const runId = `t${newRunId(clockNow(), project.timezone).slice(1)}`;
  const stamp = time === undefined ? undefined : () => new Date(time);
  try {
    for (const name of plan.order.filter((n) => needed.has(n))) {
      const step = byName.get(name)!;
      const isGiven = Object.hasOwn(given, name);
      const reads = isGiven ? checkReads(step, byName) : step.orderAfter.filter((x) => x !== name && byName.has(x));
      const stopped = reads.find((x) => results.get(x)?.blocks);
      if (stopped !== undefined) {
        const why = results.get(stopped)!.skipped !== undefined ? "was not built" : "failed a check";
        results.set(name, { rows: [], columns: [], checks: [], warnings: [], log: "", blocks: true, skipped: `${name} was not built: ${stopped} ${why}` });
        continue;
      }
      const broken = isGiven && step.kind === "sql" ? undefined : loadErrors(step)[0];
      if (broken) throw new BuildError(step.kind === "sql" ? { ...broken, asset: name, file: broken.file ?? step.file } : didNotLoad(broken, step));

      const logFile = join(dir, "logs", `${name}.log`);
      const log = new LogWriter(logFile, { redact: (t) => env.redact(t) });
      for (const line of step.output ?? []) log.write(line);
      const seeded = isGiven ? seed(step, given[name]!, outputs.get(name)) : null;
      const run: PlannedStep = { ...(seeded ? seeded.step : underTest(step, options.since?.[name], time)), checks: [] };
      const progress = new StepProgress(name);
      const input: StepInput = {
        step: run, project, env, warehouse, runs, runId, attempt: 1, maxAttempts: 1, signal: new AbortController().signal, progress, log,
        // Nobody is at a test to ask: the cost guard's yes costs nothing where no request leaves.
        confirm: async () => ({ kind: "granted" }),
        // The waits a run accepts are accepted, and none is slept.
        http: { sleep: async () => {} }, ...(stamp ? { now: stamp } : {}),
      };
      let out: StepOutcome | null = null;
      let refused: CroftError | null = null;
      try {
        out = run.kind === "sql" ? await runSqlStep(input) : run.kind === "transform" ? await runTransform(input) : await runIngest(input);
      } catch (e) {
        const err = croftError(e);
        // A transform's repeated key is the check its key implies, found before the write.
        if (err?.code !== "CHECK_FAILED") {
          stubFailure(requests, step);
          throw e;
        }
        refused = err;
      } finally {
        progress.close();
        log.close();
      }
      stubFailure(requests, step);
      const printed = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
      if (refused) {
        const d = refused.problem.details ?? {};
        results.set(name, {
          rows: [], columns: [], warnings: [], log: printed, blocks: true, skipped: `${name} was not built: ${refused.message}`,
          checks: [{ check: String(d.check), ok: false, blocking: true, ...(typeof d.failing === "number" ? { failing: d.failing } : {}), ...(Array.isArray(d.sample) ? { sample: d.sample as Row[] } : {}) }],
        });
        continue;
      }
      if (seeded) await refuseGuesses(warehouse, step, seeded);
      results.set(name, await readResult(warehouse, step, out!, printed, seeded));
    }
  } finally {
    runs.close();
  }
  return results;
}

/** A TypeScript asset's load error, saying that the keys its top level reads are the test's to pass. */
function didNotLoad(broken: Problem, step: PlannedStep): Problem {
  const hint = `${broken.hint ? `${broken.hint}. ` : ""}A test hides real keys and .env values from process.env: pass one its top level needs to build(), in secrets`;
  return { ...broken, hint, asset: step.asset, file: broken.file ?? step.file };
}

/**
 * The error of an asset's own code, saying which variables that code names were hidden from it, and why: an ordinary
 * one the kit took for a key reads as unset, which the code's own message does not say. Read outside the build, where
 * process.env is the real one.
 */
function saysHidden(e: BuildError, root: string, hidden: ReadonlySet<string>, code: ProjectCode | undefined, options: BuildOptions): BuildError {
  const { code: at, asset, file } = e.problem;
  if (!code || !asset || !file || (at !== "ASSET_INVALID" && at !== "ASSET_CODE_ERROR")) return e;
  const names = [...hidden].filter((n) => process.env[n] !== undefined && !Object.hasOwn(options.secrets ?? {}, n));
  if (names.length === 0) return e;
  let texts: string[];
  try {
    texts = scanImportGraph(join(root, file), root).files.map((f) => readFileSync(f, "utf8"));
  } catch {
    return e;
  }
  // What the asset lists itself it knows is a secret.
  const own = staticSecrets(texts[0]!);
  const named = names.filter((n) => !own.includes(n) && texts.some((t) => new RegExp(`(?<![\\w])${n.replace(/[.\-]/g, "\\$&")}(?![\\w])`).test(t)));
  if (named.length === 0) return e;
  const said = named.sort().map((n) => `${n} (${code.why(n) ?? "a secret of this project"})`).join(", ");
  const hint = `${e.problem.hint ? `${e.problem.hint}. ` : ""}The test kit hid ${said}, so it read as unset. If the code needs it, pass a test value: build(..., { secrets: { ${named[0]}: "..." } })`;
  return new BuildError({ ...e.problem, hint });
}

/** The assets to build or seed: the targets, what they read (directly or not) down to the given ones, and the
 *  given ones. An ingest among them that is neither named nor given stops the build: its rows would be a request. */
function closure(byName: ReadonlyMap<string, PlannedStep>, problems: readonly Problem[], targets: readonly string[],
  given: Readonly<Record<string, GivenRows>>, options: BuildOptions): Set<string> {
  const known = (name: string, as: string) => {
    if (byName.has(name)) return;
    const refused = problems.find((p) => p.file?.split("/").pop()?.replace(/\.(ts|sql)$/, "") === name);
    if (refused) throw new BuildError(refused);
    const guess = didYouMean(name, [...byName.keys()]);
    fail("USAGE_ERROR", `${as} names ${name}, which is no asset of this project`, guess ? `did you mean ${guess}?` : `the assets are: ${[...byName.keys()].join(", ")}`);
  };
  if (targets.length === 0) fail("USAGE_ERROR", "build() needs the name of an asset to build", 'for example build("daily_revenue", { given: { orders: [] } })');
  for (const t of targets) {
    known(t, "build()");
    if (Object.hasOwn(given, t)) fail("USAGE_ERROR", `${t} is both built and given`, `leave it out of given to build it, or out of build() to take its rows as given`);
  }
  for (const g of Object.keys(given)) known(g, "given");
  for (const s of Object.keys(options.since ?? {})) known(s, "since");

  const needed = new Set<string>();
  const missing = new Map<string, string>();
  const queue: [string, string | null][] = [...targets, ...Object.keys(given)].map((n) => [n, null]);
  while (queue.length) {
    const [name, reader] = queue.shift()!;
    if (needed.has(name)) continue;
    const step = byName.get(name)!;
    const isGiven = Object.hasOwn(given, name);
    const ingest = step.kind === "rows" || step.kind === "file";
    if (ingest && !isGiven && reader !== null && !targets.includes(name)) {
      missing.set(name, reader);
      continue;
    }
    needed.add(name);
    const reads = isGiven ? checkReads(step, byName) : step.orderAfter.filter((x) => x !== name && byName.has(x));
    for (const x of reads) queue.push([x, name]);
  }
  if (missing.size) {
    const names = [...missing.keys()].sort();
    const [first] = names;
    fail("USAGE_ERROR",
      `${names.join(", ")} ${names.length === 1 ? "is an ingest" : "are ingests"} the build reads and was not given`,
      `give its rows: given: { ${names.map((n) => `${n}: [...]`).join(", ")} }. To run the ingest's own code instead, name it too: build([${JSON.stringify(first)}, ...], { http })`,
      { asset: missing.get(first!)!, file: byName.get(missing.get(first!)!)!.file });
  }
  for (const s of Object.keys(options.since ?? {})) {
    const step = byName.get(s)!;
    if (step.kind !== "rows" || !needed.has(s) || Object.hasOwn(given, s)) {
      fail("USAGE_ERROR", `since is for an API ingest the build runs, and ${s} is not one`, `name ${s} in build() and leave it out of given`);
    }
  }
  return needed;
}

/** The tables a step's checks read besides its own. */
function checkReads(step: PlannedStep, byName: ReadonlyMap<string, PlannedStep>): string[] {
  return [...new Set(step.checks.flatMap((c) => c.reads))].filter((x) => x !== step.asset && byName.has(x));
}

/** A made-up table has less than the real one may: said where a column is missed. */
function missedColumn(p: Problem, given: Readonly<Record<string, GivenRows>>): Problem {
  if (p.code !== "UNKNOWN_COLUMN" || !Object.keys(given).length) return p;
  const also = "A given table has only the columns its rows carry, as a run's has: put a column the source sends in the rows (null will do), or name it in given.<asset>.columns";
  return { ...p, hint: p.hint ? `${p.hint}. ${also}` : also };
}

/** The columns each given SQL asset's SELECT has over the declared columns of what it reads, when they are certain
 *  (the bind check `croft validate` makes with nothing built). */
async function sqlOutputs(code: ProjectCode, given: readonly string[]): Promise<Map<string, Outputs>> {
  const out = new Map<string, Outputs>();
  if (!given.length) return out;
  const bound = await code.bound();
  for (const name of given) {
    const columns = bound.outputs.get(name);
    if (!columns || bound.open.has(name) || bound.guessed.has(name)) continue;
    out.set(name, {
      names: columns.map((c) => c.name),
      pins: Object.fromEntries(columns.flatMap((c) => {
        const type = pinnable(c.type);
        return type === null ? [] : [[c.name, { type }]];
      })),
    });
  }
  return out;
}

/** A SELECT's type as a pin can say it, or null for one a pin cannot (a STRUCT, a LIST): the rows then type it. A
 *  sum of decimals is wider than a made-up JSON number may be typed. */
function pinnable(type: string): string | null {
  try {
    safeType(type, "");
  } catch {
    return null;
  }
  const wide = /^DECIMAL\((\d+),(\d+)\)$/.exec(type);
  if (wide && Number(wide[1]) > 15) return Number(wide[2]) > 15 ? "DOUBLE" : `DECIMAL(15,${wide[2]})`;
  return type;
}

/** What a given SQL asset's SELECT gives: every column's name, and the types a pin can say. */
interface Outputs {
  names: string[];
  pins: Record<string, Pin>;
}

interface Seed {
  step: PlannedStep;
  /** By lower-cased column name. A column not listed was inferred. */
  from: Map<string, "declared" | "given">;
  rows: number;
}

/** A given asset as the step that loads its rows: a rows ingest under the asset's name, key and columns. */
function seed(step: PlannedStep, given: GivenRows, output: Outputs | undefined): Seed {
  const name = step.asset;
  const isList = Array.isArray(given);
  const rows = (isList ? given : (given as { rows?: unknown }).rows) as readonly Row[];
  const columns = (isList ? {} : (given as { columns?: Record<string, ColumnPin> }).columns ?? {});
  const bad = (message: string, hint: string): never => fail("USAGE_ERROR", `given.${name}: ${message}`, hint, { asset: name, file: step.file });
  if (!Array.isArray(rows)) bad("there is no list of rows", `write ${name}: [...] or ${name}: { rows: [...], columns: { ... } }`);

  // The column a field or a declared name lands in, as a run names it (§7 "Column names").
  const key = (raw: string) => cleanColumnName(raw, 1).toLowerCase();
  const declared: Record<string, Pin> = step.spec?.pins ?? output?.pins ?? {};
  const pins: Record<string, Pin> = { ...declared };
  const from = new Map<string, "declared" | "given">(Object.keys(declared).map((c) => [key(c), "declared"]));
  // What `columns` here names is in the table whether or not a row carries it.
  const named: string[] = [];
  for (const [column, pin] of Object.entries(normalizePins(columns))) {
    named.push(column);
    const own = pinFor(declared, column);
    if (own === undefined) {
      pins[column] = pin;
      from.set(key(column), "given");
    } else if (normalizeType(own.type) !== pin.type) {
      bad(`${column} is ${own.type} by ${step.file}, not ${pin.type}`, `give ${column} the asset's own type, or leave it out of columns`);
    }
  }

  const present = new Set<string>();
  const list = rows.map((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) bad("every row is an object of column: value", `for example ${name}: [{ id: 1 }]`);
    if (Object.keys(row).some((k) => k.toLowerCase() === "_loaded_at")) bad("croft writes _loaded_at itself", "leave it out of the rows; the now option sets it");
    for (const k of Object.keys(row)) present.add(key(k));
    // A file ingest's _file is the path its row came from, which a run adds the same way.
    if (step.kind !== "file" || !Object.hasOwn(row, "_file")) return row;
    const { _file, ...rest } = row;
    return { ...rest, [STAGE_FILE]: _file } as Row;
  });
  if (output) {
    const extra = [...present].filter((c) => c !== "_file" && !output.names.some((o) => key(o) === c));
    if (extra.length) bad(`${step.file} has no column ${extra.join(", ")}; its SELECT gives ${output.names.join(", ")}`, "correct the column in the made-up rows");
  }
  // As in a run: a SELECT's table has all its columns, and an ingest's or transform's only those a row carries, or
  // all it declares when it has no row.
  const absent = (step.kind === "sql" ? Object.keys(pins) : named).filter((c) => !present.has(key(c)));
  if (absent.length && list.length) list[0] = { ...list[0], ...Object.fromEntries(absent.map((c) => [c, null])) };
  if (!list.length && !Object.keys(pins).length) bad("no rows and no declared columns, so the table would have none", `give the columns: ${name}: { rows: [], columns: { id: "BIGINT" } }`);

  const spec = { ...step.spec, pins, secrets: [], allowShrink: false } as unknown as TsAssetSpec;
  const loaded = { definition: { __croft: "ingest", config: { rows: () => [list] } } } as unknown as LoadedTsAsset;
  return {
    step: { ...step, kind: "rows", action: "fetch", problems: [], incremental: { kind: "none" }, inputs: [], spec, loaded },
    from, rows: list.length,
  };
}

/** A column that is NULL in every made-up row and typed by nothing would get a type guessed from its name, and a
 *  test that passes on a guess says nothing about the real column. */
async function refuseGuesses(warehouse: DuckWarehouse, step: PlannedStep, seeded: Seed): Promise<void> {
  const guessed = await warehouse.read((db) => db.all<{ name: string }>(
    `SELECT name FROM _croft.columns WHERE asset = $1 AND pending AND NOT coalesce(pinned, false)`, [step.asset]));
  const names = guessed.map((r) => r.name).filter((n) => !seeded.from.has(n.toLowerCase()));
  if (!names.length) return;
  fail("USAGE_ERROR",
    `given.${step.asset}: ${names.join(", ")} ${names.length === 1 ? "is" : "are"} NULL in every row, so the type would be a guess`,
    `give the type: ${step.asset}: { rows: [...], columns: { ${names.map((n) => `${n}: "VARCHAR"`).join(", ")} } }, or declare it in ${step.file}`,
    { asset: step.asset, file: step.file });
}

/** The step of an asset whose own code runs: since as the test says it, and the test's time around the code. */
function underTest(step: PlannedStep, since: string | number | undefined, time: number | undefined): PlannedStep {
  const def = step.loaded?.definition;
  if (step.kind === "sql" || !def || (since === undefined && time === undefined)) return step;
  const config = def.config as RowsIngest | FileIngest | TransformConfig;
  const wrapped: Record<string, unknown> = { ...config };
  if ("rows" in config && typeof config.rows === "function") {
    const rows = config.rows as (ctx: IngestContext | TransformContext) => RowSource;
    wrapped.rows = (ctx: IngestContext | TransformContext) => {
      const own = since === undefined ? ctx : Object.freeze({ ...ctx, since });
      return timed(atTime(time, () => rows.call(config, own)), time);
    };
  }
  if ("map" in config && typeof config.map === "function") {
    const map = config.map;
    wrapped.map = (row: Row) => atTime(time, () => map.call(config, row));
  }
  return { ...step, loaded: { ...step.loaded!, definition: { ...def, config: wrapped as unknown as RowsIngest } } };
}

/** A RowSource whose code runs at `time` each time it is asked for more: a generator's body runs in the context of
 *  whoever calls next(). Anything that is not one is passed through, for staging to report. */
function timed(source: unknown, time: number | undefined): RowSource {
  if (time === undefined || !source || typeof source !== "object") return source as RowSource;
  const make = (source as AsyncIterable<unknown>)[Symbol.asyncIterator] ?? (source as Iterable<unknown>)[Symbol.iterator];
  if (typeof make !== "function") return source as RowSource;
  const it = make.call(source) as Iterator<unknown> | AsyncIterator<unknown>;
  const at = <T>(call: () => T) => atTime(time, call);
  return (async function* () {
    let done = false;
    try {
      for (;;) {
        const next = await at(() => it.next());
        if (next.done) {
          done = true;
          return;
        }
        yield next.value;
      }
    } finally {
      if (!done) await at(() => it.return?.());
    }
  })() as RowSource;
}

/** A request nothing answered, or a stub that threw, fails the build even where the code caught the error. */
function stubFailure(requests: Requests, step: PlannedStep): void {
  if (requests.thrown.length) throw requests.thrown[0];
  if (requests.refused.length) {
    fail("HTTP_ERROR", `${step.asset} made a request a test cannot answer, ${[...new Set(requests.refused)].join(", ")}`,
      "only ctx.http and fetch reach the stub; give this asset's rows in `given` instead. Nothing was sent", { asset: step.asset, file: step.file });
  }
  if (!requests.unanswered.length) return;
  const all = [...new Set(requests.unanswered)];
  fail("HTTP_ERROR", `${step.asset} made ${all.length === 1 ? "a request" : "requests"} the test did not stub: ${all.join(", ")}`,
    "answer it in build()'s http option: http: (request) => request.url.startsWith(...) ? rows : undefined. Nothing was sent",
    { asset: step.asset, file: step.file });
}

const HIDDEN = new Set(["_loaded_at", "_file"]);

async function readResult(warehouse: DuckWarehouse, step: PlannedStep, out: StepOutcome, log: string, seeded: Seed | null): Promise<Result> {
  const asset = step.asset;
  const table = `main.${quoteIdent(asset)}`;
  const warnings: Problem[] = [...out.warnings, ...out.problems];
  return warehouse.read(async (db) => {
    const described = await db.all<{ name: string; type: string }>(
      `SELECT column_name AS name, data_type AS type FROM duckdb_columns()
       WHERE database_name = current_database() AND schema_name = 'main' AND table_name = $1 ORDER BY column_index`, [asset]);
    // No table: a file ingest that found no file.
    if (!described.length) return { rows: [], columns: [], checks: [], warnings, log, blocks: false };
    const shown = described.filter((c) => !HIDDEN.has(c.name.toLowerCase()));
    const columns: TestColumn[] = shown.map((c) => ({ name: c.name, type: normalizeType(c.type), from: seeded ? seeded.from.get(c.name.toLowerCase()) ?? "inferred" : "built" }));
    const rows = shown.length
      ? (await db.query(`SELECT ${shown.map((c) => quoteIdent(c.name)).join(", ")} FROM ${table}`, [], "json")).rows
      : [];
    const checks = await runChecks(db, step, table, out.result.rows);
    const failed = checks.filter((c) => !c.ok && c.blocking);
    const counts = new Set(step.checks.filter((c) => c.kind === "min_rows").map((c) => c.source));
    return { rows, columns, checks, warnings, log, blocks: failed.some((c) => !counts.has(c.check)) };
  });
}

/** Every check and warning of the asset on the whole table, through the functions a run calls (checks/run.ts). */
async function runChecks(db: Parameters<typeof runWarnings>[0], step: PlannedStep, table: string, counts: StepResult["rows"]): Promise<TestCheck[]> {
  const ctx = { asset: step.asset, table, loadedAt: "1970-01-01T00:00:00Z", rows: counts };
  const out: TestCheck[] = [];
  const list: Check[] = step.checks;
  if (list.some((c) => c.blocking)) {
    try {
      const r = await checksHook(list, { file: step.file })(db, { ...ctx, batch: "" });
      if (r && !Array.isArray(r)) out.push(...r.results as TestCheck[]);
    } catch (e) {
      const err = croftError(e);
      if (err?.code !== "CHECK_FAILED") throw e;
      out.push(...err.problem.details!.results as TestCheck[]);
    }
  }
  // `previous: null`: every check is new to this table, so each covers all of it, not one write's rows.
  const late = await runWarnings(db, ctx, list, { file: step.file, previous: null });
  // A warning that could not run at all is a mistake in the asset, not a result about the rows.
  const invalid = late.problems.find((p) => p.code === "CHECK_INVALID");
  if (invalid) throw new BuildError({ ...invalid, severity: "error", asset: step.asset });
  // A passed check has no failing rows to speak of.
  return [...out, ...late.results as TestCheck[]].map(({ check, ok, blocking, failing, sample }) =>
    ({ check, ok, blocking: blocking !== false, ...(failing ? { failing } : {}), ...(sample?.length ? { sample } : {}) }));
}

function reader(results: ReadonlyMap<string, Result>): Built {
  const of = (asset: string): Result => {
    const r = results.get(asset);
    if (!r) fail("USAGE_ERROR", `${asset} was not part of this build`, `this build made: ${[...results.keys()].join(", ")}`);
    return r;
  };
  // What a failed check left out has no rows to assert on: an empty list would pass a test that expects none.
  const made = (asset: string): Result => {
    const r = of(asset);
    if (r.skipped !== undefined && !r.checks.length) fail("CHECK_FAILED", r.skipped, "assert on the checks of the asset that failed, or correct the made-up rows");
    return r;
  };
  return {
    rows: <T extends object = Row>(asset: string) => {
      const r = of(asset);
      if (r.skipped !== undefined) fail("CHECK_FAILED", r.skipped, "assert on the failed check, or correct the made-up rows");
      return structuredClone(r.rows) as T[];
    },
    checks: (asset) => structuredClone(made(asset).checks),
    columns: (asset) => structuredClone(made(asset).columns),
    warnings: (asset) => structuredClone(made(asset).warnings),
    log: (asset) => of(asset).log,
  };
}
