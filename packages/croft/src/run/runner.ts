// The run engine (DESIGN.md §5 "Processes", "Leases", "Transforms", "Crash recovery"; §6 confirmation; §8
// "Retries", "Timeout").
//
//   reconcile()     first, like every writing command: dead runs become crashed, their leases go
//   plan            discover, select, load, what each asset does and why (plan.ts); then withProjectChecks: every
//                   declared secret of the project is declared for redaction, and a TS transform input that
//                   names no asset fails its step (UNKNOWN_TABLE)
//   createRun       runs.sqlite: the run, argv, and the process that does the work
//   asset leases    all or nothing, so two runs never touch one asset (history/leases.ts)
//   steps           in dependency order: a step starts once every planned step in its orderAfter has ended. Up to
//                   `concurrency` ingests and TS transforms extract at once; SQL steps run one at a time (DuckDB
//                   parallelizes inside each query); writes queue behind the warehouse's in-process write mutex,
//                   so one write step commits at a time
//   dispatch        by step.kind (step.ts): rows | file → runIngest, sql → runSqlStep, transform → runTransform
//   downstream      a failed, held or confirmation-waiting input skips the steps that read it (skippedBecause
//                   "input open_issues failed (r_…)"), transitively; a transform whose inputs did not change after
//                   all (staleness re-checked from the catalog mirror just before it) is skipped as up to date
//   checks          every write runs checks/run.ts checksHook(step.checks), ingests included, with the check
//                   sources of the asset's last ok step (a new or edited check covers the whole table once); the
//                   warnings run after the commit under a read lease (runSqlStep runs its own)
//   confirmations   one ConfirmDecider for --allow-shrink (SHRINK_GUARD), the cost guard (LARGE_REPROCESS) and
//                   --rebuild: a y/N question on a TTY, the token `croft confirm` carries, or a new token. One token
//                   per run: a second step that needs one is skipped, with a next hint to run it afterwards (never a
//                   destructive command: that is only named in the skip)
//   --rebuild       a named ingest or incremental TS transform first goes through run/rebuild.ts, once per run:
//                   confirmation (the cost guard's rows included; for an ingest, the rows each paid incremental
//                   reader would process again, whose cost guard the run then grants for them), trash, reset; then
//                   the step runs as the asset's first build. With --allow-shrink (one ingest), its refetch may
//                   replace the table with fewer than half of its rows, as the rebuild's confirmation says. An
//                   ingest's reset rides on its first write (IngestInput.fresh: swap at commit), so a refetch that
//                   fails before it commits keeps the old table. An SQL or full-refresh TS transform
//                   just runs. A step that fails after the reset
//                   says in its hint that the asset is never built (or holds what its rebuild saved so far), that
//                   a plain run builds it again, and that `croft restore <asset>` brings the previous table back:
//                   the restore asks first, so it is never in next (afterReset)
//   renamed         a file renamed outside croft (ASSET_RENAMED, plan.ts) never runs: named, its step fails before
//                   it runs; otherwise it is skipped with the problem. next leads with `croft rename <old> <new>`
//   retries         2 by default, after 30 s and 2 min (or the server's longer Retry-After, up to 5 min), for
//                   retryable errors only. A longer wait (a Retry-After, or a spent request budget: HTTP_BUDGET_SPENT)
//                   ends the step with nextRetryAt
//   budgets         each step's ctx.http takes its requests from croft.json's http.budgets, counted in runs.sqlite
//                   across runs (http/budget.ts, D104)
//   known waits     a run by hand holds an asset whose latest step was told to wait and whose wait is not over
//                   (HTTP_WAIT, schedule/due.ts knownWaits, D105): skipped with the warning, its readers going ahead
//   no progress     no row yielded and no request completed for `timeout` (10 min) → TIMEOUT
//   signals         the caller's AbortSignal (SIGINT/SIGTERM): the step is interrupted, its transaction
//                   discarded, the run marked interrupted, exit 130
//   allowFailure    an ingest with allowFailure whose source failed for good (last-good.ts isSourceFailure; not under
//                   --from or --rebuild) and whose table is its last good load: the step stays failed, with
//                   usingLastGood; the failure is the warning SOURCE_FAILED, not an error, so the run succeeds (exit 0
//                   when nothing else failed) and the steps that read it run on the data it has. A table written by a
//                   load that did not finish is never mixed in: in this run and any later one (a wait included), its
//                   readers are skipped and the run fails with NO_GOOD_LOAD. A run that builds from an ingest it did
//                   not load says SOURCE_FAILED too when that ingest's latest load failed
//   finishRun       the whole command result goes into runs.summary, so a detached run's parent and
//                   `croft wait` print exactly what an in-process run prints
//   after the run   a run that committed a write refreshes the read copy (db/readcopy.ts); a run whose steps did not
//                   all skip regenerates .croft/types, the input row types of TS transforms (project/types-gen.ts);
//                   a scheduled run with failed steps notifies (schedule/notify.ts), and so does a run nobody watches
//                   (not at a terminal) that allowed a failure, to the webhook only: its exit code no longer says so.
//                   Each is awaited and never fails the run
//
// An unattended run (`croft run --unattended`, D213) asks nobody anything either (human false: no code is approved and
// no confirmation is asked for or minted, so a step that needs one fails), waits 30 min for asset leases and the database
// lock, and sends nothing from here: run/unattended.ts decides what one finished run is told, once.
//
// A scheduled run (trigger "schedule", `croft run --due`, §8) differs: nobody is asked anything and no code is
// approved (human false); the plan's holds (SCHEDULE_HELD, LARGE_REPROCESS, paused, leased) skip their steps, and
// what reads them, even when their code does not load; an asset another run holds is skipped, not waited for
// (overlaps skip; it stays due); the cost guard holds a transform (LARGE_REPROCESS, recorded so the tick leaves it
// alone until a person runs it) instead of failing it; the database lock is waited for up to 30 min; each attempt
// first waits for the file, then checks paused and SCHEDULE_HELD again against the code it loads now (holdAtStart:
// the wait, earlier steps and retries come after the plan), and a step held then is skipped like one the plan held;
// and each step's start records schedule_state.last_attempt_at, and the fire a due ingest handles as its
// last_fire_at, before any of its work, so a crash never makes the scheduler start it again every minute.
//
// Every step writes <state>/logs/<run>/<asset>.log; the run writes <state>/logs/<run>/events.ndjson, which
// --events copies to stderr and `croft wait` reads for progress.
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { version as duckdbVersion } from "@duckdb/node-api";
import { checksHook, runWarnings } from "../checks/run.ts";
import { CroftError, exitCodeFor, problem } from "../core/errors.ts";
import type { Confirmation, CursorType, Fix, Hold, LockHolder, Problem, Reason, StepResult } from "../core/types.ts";
import type { ExampleResult } from "../project/init.ts";
import { Confirmations } from "../safety/confirm.ts";
import { deletedByCroft, keptNoCopy, pruneTrash, retentionProblem } from "../safety/trash.ts";
import { canonicalPath } from "../db/connect.ts";
import { lakeOption } from "../db/lake.ts";
import { giveUpLease, openWarehouse, type DuckWarehouse } from "../db/warehouse.ts";
import { type Lease, lakeWaitText } from "../db/lake-lease.ts";
import { allCatalog, type CatalogAsset, cursorState, getCatalog } from "../history/catalog.ts";
import { acquire, release, tryAcquire, holderOf } from "../history/leases.ts";
import { AFTER_PENDING_RECORD, logDir, logPath, NOT_STARTED_RECORD, openLog, type LogWriter, writeRunRecord } from "../history/logs.ts";
import { reconcile } from "../history/reconcile.ts";
import { RunsDb, type RunStatus, type RunTrigger } from "../history/runs-db.ts";
import { requestBudget } from "../http/budget.ts";
import type { HttpOptions } from "../http/http.ts";
import { holderText, staticSecrets } from "../cli/commands/describe.ts";
import { currentDatabase, isReservedColumn, quoteIdent, tableRef } from "../load/evolve.ts";
import type { CheckHookResult, WriteBatchInput } from "../load/write.ts";
import { outsideCapture, setOutputRedactor } from "../core/output.ts";
import { formatInstant, now as clockNow } from "../core/time.ts";
import { assessCopyPolicy, type CloneProbe, copyCostlyProblem, type ProbeOptions, type ThresholdOption } from "../db/copy-policy.ts";
import { refreshReadCopy } from "../db/readcopy.ts";
import { fillMirror } from "../history/lake-mirror.ts";
import { planWaits, scheduleHeld, secretsCommandHeld, secretsCommandUnapproved } from "../schedule/due.ts";
import { failuresOf, notifyScheduledFailure, type ScheduledFailure } from "../schedule/notify.ts";
import { discoverAssets } from "../project/discover.ts";
import { tsFingerprint } from "../project/ts-asset.ts";
import { generateInputTypes } from "../project/types-gen.ts";
import { ProjectEnv, secretsCommandHash } from "../project/env.ts";
import { afterSecretNames, alertSecretNames, loadProject, type Project, runResources, stateDirProblem } from "../project/root.ts";
import {
  croftError, type FreshStart, fromSince, isRetryable, type ProgressSnapshot, runIngest, savedCursors, SHRINK_ACTION, shrinkCommand, StepProgress,
} from "./ingest.ts";
import { unknownInputs } from "./inputs.ts";
import { isSourceFailure, lastGoodAt, latestLoad, type LoadState, loadState, noGoodLoad, sourceFailed, usingLastGoodOf } from "./last-good.ts";
import { backfillUnsupported, buildFirst, isGlob, loadErrors, planRun, type PlannedStep, rebuildSelectors, type RunPlan, skipProblem } from "./plan.ts";
import { rebuildQuestion, Rebuilds, rebuildTrashes } from "./rebuild.ts";
import { redactValue } from "./redact.ts";
import { sendHistory } from "../history/lake-history.ts";
import { sayUnsent, takeUnsent } from "../history/lake-unsent.ts";
import { leftBehind } from "../db/lease-lost.ts";
import { testPause } from "../db/test-pause.ts";
import { stoppedEnding } from "./stop.ts";
import { overdueJobs } from "../schedule/overdue.ts";
import { runSqlStep } from "./sql.ts";
import { staleReasons } from "./staleness.ts";
import type { ConfirmDecider, ConfirmRequest, StepInput, StepOutcome } from "./step.ts";
import { pendingChunkDir, runTransform } from "./transform.ts";

export { shrinkCommand } from "./ingest.ts";

/** Delays before retries 1 and 2 (§8 "Retries"). */
export const RETRY_DELAYS_MS: readonly number[] = [30_000, 120_000];
/** The longest a run waits for a server's Retry-After before the next attempt; a longer one ends the step with
 *  nextRetryAt (like ctx.http's maxRetryAfterMs inside one attempt). */
export const RETRY_WAIT_LIMIT_MS = 300_000;

/** The wait a failed request's server asked for (HTTP_ERROR details.retryAfterMs), or the time until a spent request
 *  budget frees (HTTP_BUDGET_SPENT, D104: a Retry-After croft gives itself), or null. */
export function retryAfterOf(p: Problem): number | null {
  const v = p.code === "HTTP_ERROR" || p.code === "HTTP_BUDGET_SPENT" ? p.details?.retryAfterMs : undefined;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

/** Lease waits: off a TTY every wait is capped at 90 s (§5 "Default waits"); on a TTY a run waits 10 min. */
export const LEASE_WAIT_MS = { offTty: 90_000, tty: 600_000 } as const;

/** A scheduled run waits this long for the database lock (§5 "Default waits": scheduled writes wait 30 min). */
export const SCHEDULED_LOCK_WAIT_MS = 30 * 60_000;

/** What happens after a run ends (tests replace them). */
export interface RunHooks {
  refreshReadCopy?: (root: string) => Promise<unknown>;
  /** How the copy policy tries to clone (db/copy-policy.ts): tests give a filesystem that cannot. */
  copyProbe?: ProbeOptions & ThresholdOption & { clone?: CloneProbe };
  notifyScheduledFailure?: (root: string, failure: ScheduledFailure) => Promise<void>;
  /** .croft/types from the catalog mirror the run left (project/types-gen.ts). */
  generateInputTypes?: (root: string, stateDir: string) => unknown;
  /** The lake's maintenance, when the project has a lake and a pass is due (db/lake-pass.ts maintainIfDue). */
  maintainLake?: (project: Project, env: ProjectEnv, now: Date) => Promise<unknown>;
}

export interface Next { command: string; reason: string }

export interface RunData {
  runId: string;
  status: RunStatus;
  progress?: ProgressSnapshot;
  steps: StepResult[];
  /** How long the whole run took, from its start to its end (D164). Absent from the summary of a run that was still going, and from runs.sqlite rows made before it. */
  durationMs?: number;
}

/** A run's whole command result: what `croft run` prints, stored in runs.summary for `croft wait`. */
export interface RunSummary {
  data: RunData;
  problems: Problem[];
  next: Next[];
  confirmation?: Confirmation;
  exit: number;
  ok: boolean;
}

export type RunOutcome = RunSummary;

export interface RunEvent {
  type: "run" | "step" | "progress" | "retry" | "waiting";
  [key: string]: unknown;
}

export interface RunnerOptions {
  project: Project;
  env: ProjectEnv;
  selectors: readonly string[];
  /** The command line for the run record, without hidden flags: ["run", "github_issues"]. */
  argv: readonly string[];
  /** A detached run's id, chosen by the parent. */
  runId?: string;
  /** `croft run --unattended --job <name>`. */
  job?: string | null;
  trigger?: RunTrigger;
  /** A person started the run (a terminal, Claude Code), not the scheduler: a successful step approves its code
   *  (§6 scheduler hold), and the cost guard may ask for a confirmation. Default true. */
  human?: boolean;
  from?: string;
  allowShrink?: boolean;
  /** Makes the plan, in place of the planner: croft run's, which needs the mirror a lake project fills first (D212). */
  planner?: () => Promise<RunPlan>;
  /** --rebuild: the named assets are built from scratch (run/plan.ts PlannedStep.rebuild, run/rebuild.ts). */
  rebuild?: boolean;
  /** --only (skip downstream) and --upstream (refresh stale inputs first): handed to the planner. */
  only?: boolean;
  upstream?: boolean;
  confirmToken?: string;
  /** stdin and stdout are a terminal: longer waits, and a confirmation is a y/N question instead of a token. */
  interactive?: boolean;
  /** Asks a yes/no question on the terminal (interactive runs only). */
  prompt?: (question: string) => Promise<boolean>;
  noWait?: boolean;
  /** `croft run --unattended`: see the top of this file. The caller passes human and interactive false with it. */
  unattended?: boolean;
  /** An after command runs once this run ends well: until it has, a lake does not call the run good (D216). */
  afterFollows?: boolean;
  /** Called with every event (the line is what goes to events.ndjson). */
  onEvent?: (line: string, event: RunEvent) => void;
  /** Aborted by SIGINT/SIGTERM (the command wires them); its reason should be an INTERRUPTED CroftError. */
  signal?: AbortSignal;
  retryDelaysMs?: readonly number[];
  /** Overrides RETRY_WAIT_LIMIT_MS (tests). */
  retryWaitLimitMs?: number;
  /** Overrides how long a run by hand waits for the database file (tests). */
  lockWaitMs?: number;
  concurrency?: number;
  /** Overrides every asset's no-progress timeout (tests). */
  timeoutMs?: number;
  http?: Partial<Omit<HttpOptions, "signal" | "redact" | "log">>;
  /** CROFT_FAULT (crash tests). */
  fault?: string;
  plan?: RunPlan;
  now?: () => Date;
  /** Replace the after-run hooks (tests). */
  hooks?: RunHooks;
}

/**
 * Flag rules that need the plan: destructive flags take exact names (§6 "Guards aimed at agents": --allow-shrink
 * exactly one, --rebuild one or more, never a glob or a bare run), and --from on an asset named exactly must apply to
 * it (§8: BACKFILL_UNSUPPORTED). --rebuild never goes with --from, and with --allow-shrink only for one ingest (its
 * refetch's shrink guard, §6). A confirmation carries out
 * --allow-shrink, --rebuild, or the cost guard (LARGE_REPROCESS) of the one transform named: its token is for
 * `croft run <transform>`. Called before the run exists, by the detached parent too, so such a refusal is never a
 * run or a failed step.
 */
export function checkRunFlags(plan: RunPlan, o: Pick<RunnerOptions, "selectors" | "from" | "allowShrink" | "rebuild" | "confirmToken">): void {
  const usage = (message: string, hint: string, fix?: Fix) => new CroftError("USAGE_ERROR", { message, hint, ...(fix ? { fix } : {}) });
  const named = o.selectors.length === 1 && !isGlob(o.selectors[0]!) ? plan.steps.find((s) => s.asset === o.selectors[0]) : undefined;
  if (o.rebuild) {
    rebuildSelectors(o.selectors);
    if (o.from !== undefined) {
      throw usage("--rebuild and --from do not go together", "--rebuild builds an asset from scratch; --from backfills a merge ingest from a point: croft run <asset> --rebuild, or croft run <asset> --from <when>",
        { kind: "manual", description: "use one of the two: --rebuild to build the asset from scratch, or --from to backfill a merge ingest" });
    }
    if (o.allowShrink) {
      // The refetch of one ingest may replace its table with fewer than half of its rows (§6 shrink guard); the
      // rebuild's own confirmation says so, and the table goes to the trash first as for any rebuild.
      if (!named || (named.kind !== "rows" && named.kind !== "file")) {
        throw usage("--rebuild --allow-shrink takes exactly one ingest", "only an ingest's refetch has a shrink guard: croft run <ingest> --rebuild --allow-shrink",
          { kind: "manual", description: "name one ingest: croft run <ingest> --rebuild --allow-shrink" });
      }
      return;
    }
  }
  if (o.confirmToken !== undefined && !o.allowShrink && !o.rebuild && (!named || named.kind === "sql")) {
    throw usage("a confirmation applies only to --allow-shrink, --rebuild, the cost guard of one transform, or a key or pin change of one ingest",
      "croft confirm <token> runs the confirmed command for you");
  }
  if (o.from !== undefined && !o.allowShrink) {
    for (const s of plan.steps) {
      // A broken asset fails its own step; its planned kind says nothing about --from.
      if (!o.selectors.includes(s.asset) || loadErrors(s).length > 0) continue;
      const unsupported = backfillUnsupported(s);
      if (unsupported) throw unsupported;
    }
  }
  if (!o.allowShrink) return;
  if (o.from !== undefined) throw usage("--allow-shrink and --from do not go together", "--from backfills merge ingests; the shrink guard applies to replace ingests");
  if (o.selectors.length !== 1 || isGlob(o.selectors[0]!)) {
    throw usage("--allow-shrink takes exactly one asset name", "name the asset: croft run <asset> --allow-shrink (no globs; destructive options name one asset)");
  }
  const step = plan.steps.find((s) => s.asset === o.selectors[0]);
  if (step && step.action === "fetch" && step.spec && step.write !== "replace") {
    throw usage(`${step.asset} ${step.write === "merge" ? "merges" : "appends"} rows; only replace ingests have a shrink guard`, `run it without --allow-shrink: croft run ${step.asset}`);
  }
  if (step && (step.kind === "sql" || step.kind === "transform")) {
    throw usage(`${step.asset} is a transform; only replace ingests have a shrink guard`, `run it without --allow-shrink: croft run ${step.asset}`);
  }
}

/** Events for one run: appended to events.ndjson and handed to the caller. */
export class EventLog {
  readonly path: string;
  constructor(stateDir: string, readonly runId: string, private readonly onEvent?: (line: string, event: RunEvent) => void,
    private readonly redact: <T>(v: T) => T = (v) => v) {
    const dir = logDir(stateDir, runId);
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, "events.ndjson");
  }

  emit(event: RunEvent): void {
    const full = this.redact({ ...event, at: new Date().toISOString() });
    const line = jsonLine(full);
    try {
      appendFileSync(this.path, `${line}\n`);
    } catch {
      // Progress must never fail a run.
    }
    // Progress is emitted from inside a step's console capture (a request completing in rows()); it is croft's own
    // output, so the caller writes it outside the capture (core/output.ts).
    const onEvent = this.onEvent;
    if (onEvent) outsideCapture(() => onEvent(line, full));
  }
}

export function eventsPath(stateDir: string, runId: string): string {
  return join(logDir(stateDir, runId), "events.ndjson");
}

/** A wait for the database file that has gone on for 2 s (§5 "Lock conflicts"): who holds it, in words too. */
export function lockWaitEvent(holder: LockHolder, waitedMs: number, runId?: string): RunEvent {
  return {
    type: "waiting", ...(runId ? { runId } : {}), holder, waitedMs,
    message: holder.host ? lakeWaitText(holder, waitedMs) : `waiting for the warehouse: ${holderText(holder)} holds it (${Math.round(waitedMs / 1000)} s so far)`,
  };
}

/** The words of a lock-wait event (lockWaitEvent), or null for any other event. */
export function lockWaitText(e: RunEvent): string | null {
  return e.type === "waiting" && e.holder && typeof e.message === "string" ? e.message : null;
}

function jsonLine(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? (x >= BigInt(Number.MIN_SAFE_INTEGER) && x <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(x) : x.toString()) : x));
}

/** A JSON-safe deep copy (bigint → number or text), so a summary can go into runs.sqlite. */
export function jsonSafe<T>(v: T): T {
  return JSON.parse(jsonLine(v)) as T;
}

function emptyRows(total = 0): StepResult["rows"] {
  return { in: 0, added: 0, updated: 0, unchanged: 0, deleted: 0, total };
}

function internal(e: unknown): CroftError {
  const err = e instanceof Error ? e : new Error(String(e));
  return new CroftError("INTERNAL_ERROR", {
    message: `${err.name}: ${err.message}`,
    hint: "this is a bug in croft, not in your project; report it with the command you ran and this output",
    details: { stack: (err.stack ?? "").split("\n").slice(0, 8) },
  });
}

function timeoutError(step: PlannedStep, ms: number, progress: StepProgress): CroftError {
  const mins = ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 100) / 10} s`;
  return new CroftError("TIMEOUT", {
    asset: step.asset, file: step.file,
    message: `${step.asset} made no progress for ${mins}: no row was yielded and no request completed`,
    hint: `check that the API answers; if it is just slow, raise the asset's timeout (e.g. timeout: "30m")`,
    effect: "nothing was written; the cursor did not move",
    retryable: false,
    details: { phase: progress.phase, rowsSoFar: progress.rows, lastRequest: progress.lastRequest ?? null, timeoutMs: ms },
  });
}

/** At most `limit` holders at once; waiters are served in the order they asked. */
class Semaphore {
  #free: number;
  readonly #queue: (() => void)[] = [];

  constructor(limit: number) {
    this.#free = Math.max(1, limit);
  }

  async acquire(): Promise<() => void> {
    if (this.#free > 0) this.#free--;
    else await new Promise<void>((resolve) => this.#queue.push(resolve));
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.#queue.shift();
      if (next) next();
      else this.#free++;
    };
  }
}

/**
 * The order steps start in: every step after the planned steps in its orderAfter, ties broken by the plan's own
 * order (project/graph.ts order), then by name. A cycle, which the plan reports as CYCLE, cannot stall the run: its
 * first step in the plan's order goes first.
 */
export function runOrder(plan: Pick<RunPlan, "steps" | "order">): string[] {
  const rank = new Map<string, number>();
  plan.order.forEach((n, i) => rank.has(n) || rank.set(n, i));
  const names = plan.steps.map((s) => s.asset)
    .sort((a, b) => (rank.get(a) ?? Infinity) - (rank.get(b) ?? Infinity) || (a < b ? -1 : a > b ? 1 : 0));
  const planned = plannedNames(plan.steps);
  const deps = new Map(plan.steps.map((s) => [s.asset, new Set(planned(s.orderAfter).filter((d) => d !== s.asset))]));
  const out: string[] = [];
  const placed = new Set<string>();
  while (out.length < names.length) {
    const left = names.filter((n) => !placed.has(n));
    const next = left.find((n) => [...deps.get(n)!].every((d) => placed.has(d))) ?? left[0]!;
    placed.add(next);
    out.push(next);
  }
  return out;
}

/** Maps asset names as a step lists them (an SQL body may spell them in another case) to the planned steps'. */
function plannedNames(steps: readonly PlannedStep[]): (names: readonly string[]) => string[] {
  const byLower = new Map(steps.map((s) => [s.asset.toLowerCase(), s.asset]));
  return (names) => [...new Set(names.flatMap((n) => {
    const hit = byLower.get(n.toLowerCase());
    return hit ? [hit] : [];
  }))];
}

/** The assets a step reads (PlannedStep.inputs; an SQL file's AST inputs or a transform's declared ones if the
 *  plan left them out). */
function inputsOf(step: PlannedStep): string[] {
  if (step.inputs.length) return step.inputs;
  return step.sql?.astInputs ?? step.spec?.inputs ?? [];
}

function cursorTypes(runs: RunsDb): Record<string, CursorType> {
  const out: Record<string, CursorType> = {};
  for (const c of allCatalog(runs)) {
    const type = cursorState(c)?.type;
    if (type) out[c.asset] = type;
  }
  return out;
}

/**
 * --from against the saved cursors, before the run exists (§8). An asset named exactly that --from cannot
 * apply to refuses the whole command (BACKFILL_WOULD_DUPLICATE, or USAGE_ERROR for a --from that does not
 * parse); in a bare run or a glob such an asset is skipped instead. Returns why each skipped asset is skipped.
 */
async function checkFrom(plan: RunPlan, o: RunnerOptions, warehouse: DuckWarehouse): Promise<Map<string, string>> {
  const skips = new Map<string, string>();
  if (o.from === undefined) return skips;
  const candidates = plan.steps.filter((s) => s.action === "fetch" && loadErrors(s).length === 0);
  const saved = await savedCursors(warehouse, candidates.filter((s) => !backfillUnsupported(s)).map((s) => s.asset), o.signal);
  const now = (o.now ?? clockNow)();
  for (const s of candidates) {
    try {
      fromSince(s, o.from, saved.get(s.asset) ?? { value: null, type: null }, { timezone: o.project.timezone, now });
    } catch (e) {
      const err = croftError(e);
      if (!err || !err.code.startsWith("BACKFILL_") || o.selectors.includes(s.asset)) throw e;
      skips.set(s.asset, err.code === "BACKFILL_UNSUPPORTED" ? FROM_ONLY_MERGE : err.problem.message);
    }
  }
  return skips;
}

const FROM_ONLY_MERGE = "--from applies to merge ingests";

/** A detached child that fails before it records its run leaves the problem for its parent and `croft wait`. */
function recordNotStarted(o: RunnerOptions, e: unknown): void {
  if (!o.runId) return;
  try {
    const p = (croftError(e) ?? internal(e)).problem;
    writeRunRecord(o.project.paths.stateDir, o.runId, NOT_STARTED_RECORD, redactValue(jsonSafe({ ...p, runId: o.runId }), o.env));
  } catch {
    // The parent still reports the child's exit and output.
  }
}

function interruptedError(message = "the run was interrupted"): CroftError {
  return new CroftError("INTERRUPTED", { message, hint: "steps that had not committed saved nothing; run again to finish" });
}

/** What each confirmation action is, in the words of a skipped step. */
const ACTION_WORDS: Record<ConfirmRequest["action"], string> = {
  allow_shrink: "--allow-shrink would shrink it",
  large_reprocess: "LARGE_REPROCESS: it would process many input rows and make requests for them",
  rebuild: "--rebuild would move its table to the trash and build it from scratch",
  delete: "deleting would move rows to the trash",
  restore: "restoring would replace the current table",
  convert_key: "the new key would deduplicate its rows in place",
  pin_change: "the new pin would change stored values",
};

function nextSteps(steps: StepResult[], problems: Problem[], deferred: ReadonlyMap<string, ConfirmRequest>,
  o: { fromSkipped?: readonly string[] } = {}): Next[] {
  const next: Next[] = [];
  for (const p of problems) {
    const build = p.code === "INPUT_NOT_BUILT" && Array.isArray(p.details?.inputs) ? buildFirst(p) : null;
    if (build && !next.some((n) => n.command === build.command)) next.push(build);
    // A file renamed outside croft: the rename adopts its table (§6: a rename needs no confirmation).
    const fix = p.code === "ASSET_RENAMED" && p.fix?.kind === "command" ? p.fix : null;
    if (fix && !next.some((n) => n.command === fix.command)) next.push({ command: fix.command, reason: fix.description });
  }
  const busy = problems.find((p) => p.code === "ASSET_BUSY");
  if (busy?.runId) next.push({ command: `croft wait ${busy.runId} --timeout 100s`, reason: `${busy.asset ?? "an asset"} is held by that run` });
  for (const s of steps) {
    if (s.status !== "failed" || !s.error) continue;
    // Interrupted: nothing to read. Renamed: it failed before it ran, and its fix is in next already.
    if (s.error.code === "INTERRUPTED" || s.error.code === "ASSET_RENAMED") continue;
    next.push({ command: `croft logs ${s.asset} --failed`, reason: `see why ${s.asset} failed` });
    if (isRetryable(s.error)) {
      next.push({
        command: `croft run ${s.asset}`,
        reason: !s.nextRetryAt ? "the error is temporary; run it again later"
          : s.error.code === "HTTP_BUDGET_SPENT" ? `its request budget frees at ${s.nextRetryAt}; run it again after that`
          : `the API asks to wait; run it again after ${s.nextRetryAt}`,
      });
    }
  }
  // A step that needs a confirmation of its own, after the one this run asked for. Destructive commands never go
  // in next (§4.3): `croft run <transform>` only asks again, while `--allow-shrink` is named in skippedBecause.
  for (const [asset, req] of deferred) {
    if (req.action !== "large_reprocess") continue;
    next.push({ command: req.command, reason: `${asset} needs its own confirmation; run it after the pending one is settled` });
  }
  // A backfill (--from) runs the merge ingests only: the transforms it skipped read what it changed, and stay stale
  // until they run.
  const backfilled = steps.filter((s) => s.status === "ok" && (s.rows.added > 0 || s.rows.updated > 0)).map((s) => s.asset);
  if (backfilled.length && o.fromSkipped?.length) {
    next.push({
      command: `croft run ${o.fromSkipped.join(" ")}`,
      reason: `the backfill changed ${backfilled.join(", ")}; --from skipped what reads ${backfilled.length === 1 ? "it" : "them"}, which is stale until it runs`,
    });
  }
  const ok = steps.find((s) => s.status === "ok" && s.rows.total > 0);
  if (ok && next.length === 0) next.push({ command: `croft query "from ${ok.asset} limit 5"`, reason: `look at ${ok.asset}` });
  if (steps.length === 0 && problems.length === 0) next.push({ command: "croft new --list", reason: "assets/ has no assets yet; start from a template" });
  return next;
}

/** Codes whose warning a held step carries (the plan's --due holds). */
const HOLD_CODES: ReadonlySet<string> = new Set(["SCHEDULE_HELD", "LARGE_REPROCESS", "HTTP_WAIT"]);

/** Why a held step does not run (PlannedStep.hold). */
const HOLD_WORDS: Record<Hold, string> = {
  code_not_run_by_hand: "held: its code has not been run by hand yet",
  large_reprocess: "held: it would process too many input rows without a person's yes (LARGE_REPROCESS)",
  paused: "held: scheduling is paused",
  leased: "held: another run holds it",
  retry_after: "held: the API asked to wait (HTTP_WAIT)",
};

/** The reasons a planner gives only because the asset looked stale; the runner re-checks them. */
const STALENESS: ReadonlySet<Reason> = new Set<Reason>(["never_built", "code_changed", "input_changed", "input_replaced"]);

/**
 * A --rebuild that failed after its reset (run/rebuild.ts): the table was dropped, its previous version is in the
 * trash, and the step's error says both ways on in its hint: a plain run builds the asset again (a cursor ingest or a
 * chunked transform continues from what it saved since the reset), or `croft restore` brings the previous table back.
 * The restore replaces a table and asks first, so it is named in the hint, never in next (§4.3).
 */
function afterReset(p: Problem, step: PlannedStep, trashed: { path: string; rows: number } | null, now: CatalogAsset | null): void {
  const asset = step.asset;
  const again = step.kind === "file" ? "loads every file again" : step.kind === "rows" ? "fetches it again" : "builds it again";
  const state = now ? `${asset} holds the ${now.rows.toLocaleString("en-US")} row${now.rows === 1 ? "" : "s"} its rebuild saved so far: croft run ${asset} continues it`
    : `${asset} is never built now: croft run ${asset} ${again}`;
  const back = trashed ? `, or croft restore ${asset} brings the previous table back (it asks first)` : "";
  p.hint = `${p.hint ? `${p.hint}; ` : ""}${state}${back}`;
  p.details = { ...p.details, rebuild: { reset: true, ...(trashed ? { trashPath: trashed.path, trashedRows: trashed.rows } : {}) } };
}

/** A stamp no row carries: warnings of a write that changed no row look at no rows (only whole-table ones run). */
const NO_ROWS_STAMP = "1970-01-01T00:00:00.000000Z";

/**
 * Execute a run in this process and return its whole result. Never throws for a step's failure; throws only
 * for problems before the run exists (a broken croft.json, an unknown selector).
 */
export async function executeRun(o: RunnerOptions): Promise<RunOutcome> {
  const out = await runSteps(o);
  await afterRun(o, out);
  return out;
}

/**
 * The hooks at the end of a run, once the warehouse is closed: the read copy after a run that committed a write, and
 * a scheduled run's failure notification. Each is awaited; neither can fail the run.
 */
async function afterRun(o: RunnerOptions, out: RunOutcome): Promise<void> {
  const root = o.project.root;
  const quietly = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch {
      // The run's result stands; a hook's trouble is the hook's.
    }
  };
  // A file warehouse has no daily pass: a run is where its trash goes by age (D222). First, so that whoever follows the
  // run finds the wait it started (cli/commands/run.ts).
  if (!o.project.config.lake) await quietly(async () => pruneTrash(o.project.paths.stateDir, { now: (o.now ?? clockNow)() }));
  if (out.data.steps.some((s) => s.status === "ok")) {
    await quietly(() => (o.hooks?.refreshReadCopy ?? refreshReadCopy)(root));
  }
  // The generated input types follow the columns the run built (an unchanged file is not rewritten). A step that
  // failed may still have committed (an incremental transform's chunks), so only a run whose steps all skipped
  // leaves them alone.
  if (out.data.steps.some((s) => s.status !== "skipped")) {
    const stateDir = o.project.paths.stateDir;
    await quietly(async () => (o.hooks?.generateInputTypes ?? ((r: string, s: string) => generateInputTypes(r, { stateDir: s })))(root, stateDir));
  }
  // A lake keeps itself short (D150): a pass runs here when the last one is old enough. It never fails the run; a pass that fails is kept
  // for croft status and croft doctor. It comes last, so the run's own result and its notification never wait for it.
  const maintain = async () => {
    // A lake the run could not read is not attached again for its maintenance, and a stopped run starts nothing more.
    if (!o.project.config.lake || o.signal?.aborted || leftBehind.lake || out.problems.some((p) => p.code === "LAKE_UNREAD")) return;
    const now = (o.now ?? clockNow)();
    // A stop during a pass does not wait for one that a silent lake leaves hanging: the alert comes after this.
    const ending = stoppedEnding(o.signal, { onLeft: () => { leftBehind.lake = true; } });
    await ending(() => quietly(async () => {
      if (o.hooks?.maintainLake) return o.hooks.maintainLake(o.project, o.env, now);
      const { maintainIfDue, retryKnob } = await import("../db/lake-pass.ts");
      // A lake another machine holds by now is left to a later pass: a run does not wait for it here.
      return maintainIfDue(o.project, o.env, { now, isTTY: false, waitMs: 0, ...retryKnob(process.env) });
    }));
  };
  const scheduled = o.trigger === "schedule";
  const told = failuresOf(out);
  // A failure that was allowed leaves the exit code 0, so whatever waits on the run (cron, CI) learns it from the
  // webhook alone. A person at a terminal reads it in the result.
  // So is a run whose only failure is a report not rebuilt: nothing was tried that anyone saw fail.
  const { webhook, webhookSecret } = o.project.config.notify;
  const unwatched = !scheduled && o.interactive !== true && Boolean(webhook ?? webhookSecret)
    && (told.some((f) => f.usingLastGood) || (told.length > 0 && !out.data.steps.some((s) => s.status === "failed")));
  // An unattended run is told by its caller, once, after its after command: nothing from here (D213).
  if (o.unattended !== true && ((scheduled && told.length > 0) || unwatched)) {
    const failure: ScheduledFailure = { project: root, runId: out.data.runId, failed: told, ...(scheduled ? {} : { scheduled: false }) };
    // The run's own ProjectEnv: its declared secrets and what secret() handed out are redacted too.
    await quietly(() => o.hooks?.notifyScheduledFailure
      ? o.hooks.notifyScheduledFailure(root, failure)
      : notifyScheduledFailure(root, failure, { env: o.env }));
  }
  await maintain();
  await quietly(async () => {
    const notice = retentionProblem(o.project.paths.stateDir, (o.now ?? clockNow)(), o.project.timezone);
    if (notice) out.problems.push(notice);
  });
}

/**
 * Take the lake's lease (D215), then fill the mirror from the lake, through the run's own warehouse, trying again as a
 * failed step would when trying can help (a catalog that restarts). Returns why it could not be read, or the lease,
 * which the run holds to its end (none on a lake that has none). A lake another machine holds for longer than the run
 * waits is not such a failure: it is thrown, and the command is refused before the run exists, as a held file refuses one.
 */
async function readTheLake(o: RunnerOptions, warehouse: DuckWarehouse, events: EventLog | undefined, redact: <T>(v: T) => T): Promise<{ why: CroftError } | { lease: Lease | null }> {
  const delays = o.noWait ? [] : o.retryDelaysMs ?? RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    let lease: Lease | null = null;
    try {
      // Attached first, so that a catalog that is away, a login or a certificate refused is said as every command says it.
      await warehouse.read(async () => {}, { purpose: "read what the lake records", attachOnly: true, ...(o.signal ? { signal: o.signal } : {}) });
      lease = await warehouse.holdLease({
        what: o.unattended ? "an unattended run" : o.trigger === "schedule" ? "a scheduled run" : "a run by hand",
        runId: o.runId ?? null, ...(o.noWait ? { waitMs: 0 } : {}), ...(o.signal ? { signal: o.signal } : {}),
      });
      await testPause("held");
      // Read with the lease held: what is read is what the run decides from, and nothing else writes meanwhile.
      await fillMirror(o.project, () => o.env, { writes: true, warehouse, required: true, always: true, ...(lease ? { lease } : {}), ...(o.signal ? { signal: o.signal } : {}) });
      return { lease };
    } catch (e) {
      if (lease) await giveUpLease(lease);
      const err = croftError(e);
      if (!err || err.code === "DB_BUSY" || err.code === "LAKE_LEASE_LOST" || err.code === "INTERRUPTED") throw e;
      // Every delay is tried, also after an attach that waited out its connect timeouts: a host that was away that
      // long may be back after the next one, and a run that waits is better than one that fails.
      const delay = delays[attempt];
      if (!err.problem.retryable || delay === undefined) return { why: err };
      const event: RunEvent = { type: "retry", asset: "the lake", code: err.code, nextRetryAt: formatInstant(new Date(Date.now() + delay), o.project.timezone) };
      if (events) events.emit(event);
      else if (o.onEvent) {
        const full = redact({ ...event, at: new Date().toISOString() });
        outsideCapture(() => o.onEvent!(jsonLine(full), full));
      }
      await sleep(delay, undefined, o.signal ? { signal: o.signal } : {}).catch(() => {});
      if (o.signal?.aborted) throw croftError(o.signal.reason) ?? interruptedError();
    }
  }
}

/** The assets a run was asked for, from the files alone (a run that could not plan has nothing else), and which of
 *  them it records as failed: the ingests, as when their step cannot open the lake, with what reads them skipped; all
 *  of them when none is an ingest. */
async function askedFor(project: Project, selectors: readonly string[]): Promise<{ name: string; failed: boolean }[]> {
  const { sniffKind } = await import("../project/resolve.ts");
  const found = (await discoverAssets(project.root, { assetsDir: project.paths.assetsDir })).assets;
  const globs = selectors.map((s) => new Bun.Glob(s.replace(/^\+|\+$/g, "")));
  const asked = selectors.length === 0 ? found : found.filter((a) => globs.some((g) => g.match(a.name)));
  const ingests = new Set(asked.filter((a) => sniffKind(a) === "ingest").map((a) => a.name));
  return asked.map((a) => ({ name: a.name, failed: ingests.size === 0 || ingests.has(a.name) }));
}

/** A run of a lake project that could not read the lake: its record, a step for each asset it was asked for (the
 *  failed ones are what status shows, what the scheduler waits on before it tries again and what it notifies), and
 *  nothing else. */
async function ranNothing(o: RunnerOptions, runs: RunsDb, why: CroftError, events: EventLog | undefined, redact: <T>(v: T) => T): Promise<RunOutcome> {
  const { project } = o;
  const asked = await askedFor(project, o.selectors);
  const run = runs.createRun({
    ...(o.runId ? { id: o.runId } : {}), trigger: o.trigger ?? "manual", human: o.human ?? true, argv: [...o.argv], timeZone: project.timezone,
    job: o.job ?? null,
  });
  const runId = run.id;
  const log = events ?? new EventLog(project.paths.stateDir, runId, o.onEvent, redact);
  const cause: Problem = { ...why.problem, severity: "error", runId };
  const unread: Problem = {
    ...new CroftError("LAKE_UNREAD", {
      message: "croft could not read what the lake records, so it ran nothing",
      hint: cause.hint ?? "fix the other error of this run, then run it again", ...(cause.fix ? { fix: cause.fix } : {}),
      retryable: cause.retryable === true, details: { cause: cause.code },
    }).problem,
    runId,
  };
  const reason = "the lake could not be read";
  const steps: StepResult[] = asked.map(({ name: asset, failed }) => {
    const attempt = failed ? 1 : 0;
    const error: Problem = { ...cause, asset };
    runs.startStep({ runId, asset, attempt, reason });
    runs.finishStep(runId, asset, attempt, failed ? { status: "failed", error: redact(jsonSafe(error)) } : { status: "skipped", reason });
    const result: StepResult = {
      asset, status: failed ? "failed" : "skipped", reason, behavior: "", attempt, maxAttempts: 1, rows: emptyRows(getCatalog(runs, asset)?.rows ?? 0),
      schemaChanges: [], checks: [], logsCommand: failed ? `croft logs ${asset} --failed` : `croft logs ${asset}`, durationMs: 0,
      ...(failed ? { error } : { skippedBecause: reason }),
    };
    log.emit({ type: "step", runId, asset, attempt, status: result.status, result });
    return result;
  });
  const problems = [cause, unread];
  const summary: RunSummary = jsonSafe({
    data: { runId, status: "failed" as const, steps, durationMs: 0 },
    problems, next: nextSteps(steps, problems, new Map()), exit: exitCodeFor(problems), ok: false,
  });
  const stored = redact(summary);
  runs.finishRun(runId, "failed", stored);
  log.emit({ type: "run", runId, status: "failed", exit: summary.exit });
  return stored;
}

async function runSteps(o: RunnerOptions): Promise<RunOutcome> {
  const { project, env } = o;
  const paths = project.paths;
  // Asset output that escapes its step's scope reaches stderr redacted with this project's .env (core/output.ts).
  setOutputRedactor((t) => env.redact(t));
  mkdirSync(paths.stateDir, { recursive: true });
  // runs.sqlite follows the project clock (CROFT_NOW), like run ids, _loaded_at and the scheduler's fires: a run by
  // hand at 11:05 has handled the 11:00 fire.
  const clock = o.now ?? (() => clockNow());
  const runs = RunsDb.open(paths.stateDir, { now: clock });
  let warehouse: DuckWarehouse | undefined;
  /** A lake project, once the run has read what the lake records. */
  let lakeRead = false;
  const ending = stoppedEnding(o.signal, { left: () => leftBehind.lake, onLeft: () => { leftBehind.lake = true; } });
  /** A lake on Postgres: held from before that read to the run's end. */
  let lease: Lease | null = null;
  const redact = <T>(v: T): T => redactValue(v, env);
  // Where the run's events go. A detached run's id is known before the run exists, so its first lock wait (reconcile
  // opens the file) already reaches its events.ndjson, which its parent follows; a run in this process without an
  // id hands such an early event to the caller only.
  let eventLog: EventLog | undefined = o.runId ? new EventLog(paths.stateDir, o.runId, o.onEvent, redact) : undefined;
  const onLockWait = (holder: LockHolder, waitedMs: number): void => {
    // Fairness (§5 "Leases"): a writer that sees waiters yields between its write steps (ingest.ts).
    runs.registerWaiter(`croft run${o.runId ? ` ${o.runId}` : ""}`);
    // After 2 s the holder is printed (§5 "Lock conflicts"): the command prints the event's words.
    const e = lockWaitEvent(holder, waitedMs, eventLog?.runId);
    if (eventLog) return eventLog.emit(e);
    const full = redact({ ...e, at: new Date().toISOString() });
    const onEvent = o.onEvent;
    if (onEvent) outsideCapture(() => onEvent(jsonLine(full), full));
  };
  try {
    const interactive = o.interactive === true;
    const scheduled = o.trigger === "schedule";
    // Everything that can refuse the command happens before the run exists: a refusal is never a run or a
    // failed step. A detached child records it for its parent and `croft wait` (recordNotStarted).
    let plan: RunPlan;
    let rec: Awaited<ReturnType<typeof reconcile>>;
    let fromSkips: Map<string, string>;
    try {
      // No file-ingest directories in the sandbox: extractFiles snapshots every file into the state folder, and
      // the write reads only those snapshots (a `file: "*.csv"` ingest would otherwise open the whole root).
      warehouse = openWarehouse({
        path: paths.database, mode: "read_write", timezone: project.timezone, root: project.root, stateDir: paths.stateDir,
        ...lakeOption(project, env), ...runResources(project.config), isTTY: interactive, ...(o.runId ? { runId: o.runId } : {}),
        // --no-wait: a held database file is exit 4 at once, like a held asset. A scheduled or unattended run waits 30 min.
        ...(o.noWait ? { waits: { offTtyMs: 0, ttyReadMs: 0, ttyWriteMs: 0 } }
          : scheduled || o.unattended ? { waits: { offTtyMs: SCHEDULED_LOCK_WAIT_MS, ttyReadMs: SCHEDULED_LOCK_WAIT_MS, ttyWriteMs: SCHEDULED_LOCK_WAIT_MS } }
          : o.lockWaitMs !== undefined ? { waits: { offTtyMs: o.lockWaitMs, ttyReadMs: o.lockWaitMs, ttyWriteMs: o.lockWaitMs } } : {}),
        lookupHolder: (pid) => {
          const h = runs.getLockHolder();
          return h && h.pid === pid ? h : null;
        },
        onWait: onLockWait,
      });
      // A lake project reads what the lake records before anything is decided from the mirror (D212), through the
      // warehouse the run writes with. One that cannot read it does nothing.
      if (project.config.lake) {
        const read = await readTheLake(o, warehouse, eventLog, redact);
        if ("why" in read) return await ranNothing(o, runs, read.why, eventLog, redact);
        lease = read.lease;
        lakeRead = true;
      }
      // --only and --upstream are the planner's; they go through as they are (plan.ts PlanInput).
      const narrowing = { ...(o.only ? { only: true } : {}), ...(o.upstream ? { upstream: true } : {}), ...(o.rebuild ? { rebuild: true } : {}) };
      // A run by hand holds an asset inside a known wait (D105); a scheduled run is handed the plan with its own holds.
      plan = o.plan ?? (o.planner ? await o.planner() : await planRun({
        root: project.root, timezone: project.timezone, selectors: o.selectors, cursorTypes: cursorTypes(runs), ...narrowing,
        ...(scheduled ? {} : { waits: planWaits(runs, project, clock()) }),
      }));
      checkRunFlags(plan, o);
      plan = await withProjectChecks(plan, project, env);
      rec = await reconcile({ db: runs, warehouse, ...(o.signal ? { signal: o.signal } : {}) });
      for (const dir of rec.stagingDirs) rmSync(dir, { recursive: true, force: true });
      pruneStaging(paths.stateDir, runs);
      fromSkips = await checkFrom(plan, o, warehouse);
    } catch (e) {
      recordNotStarted(o, e);
      throw e;
    }

    // Said before this run is one of them: what was overdue as it began (D216).
    const overdue = overdueJobs(project.config, runs, clock());
    const run = runs.createRun({
      ...(o.runId ? { id: o.runId } : {}), trigger: o.trigger ?? "manual", human: o.human ?? true, argv: [...o.argv], timeZone: project.timezone,
      job: o.job ?? null,
    });
    const runId = run.id;
    const runStartedMs = Date.now();
    const events = eventLog ?? new EventLog(paths.stateDir, runId, o.onEvent, redact);
    eventLog = events;
    const runAc = new AbortController();
    const onOuterAbort = () => runAc.abort(croftError(o.signal?.reason) ?? interruptedError());
    if (o.signal?.aborted) onOuterAbort();
    else o.signal?.addEventListener("abort", onOuterAbort, { once: true });
    const runSignal = runAc.signal;
    // A run that loses the lake stops fetching and writes nothing more (D215).
    const onLeaseLost = () => runAc.abort(lease!.signal.reason);
    if (lease?.signal.aborted) onLeaseLost();
    else lease?.signal.addEventListener("abort", onLeaseLost, { once: true });
    if (lease) {
      const held = lease;
      await ending(() => held.tag(runId));
    }

    const reserved = stateDirProblem(project);
    const problems: Problem[] = [...(reserved ? [reserved] : []), ...rec.problems, ...plan.problems, ...overdue];
    const results = new Map<string, StepResult>();
    /** A scheduled run: assets another run held when this one took its leases (overlaps skip, §8), by holder. */
    const leasedBy = new Map<string, string>();
    /** A scheduled run: steps the cost guard held (LARGE_REPROCESS), instead of failing them. */
    const heldByGuard = new Set<string>();
    /** Ingests with allowFailure that failed with a table that is not a good load: why their readers are skipped. */
    const notToRead = new Map<string, string>();
    /** A scheduled run: steps held as they started (holdAtStart), and why. */
    const heldAtStart = new Map<string, string>();
    /** Steps not built because an input they would read is not a good load (oldInputs), and why. */
    const notBuilt = new Map<string, string>();
    const confirms = new ConfirmState();
    /** --rebuild: what each rebuilt asset's confirmation, trash and reset got to (a retry goes on from there). */
    const rebuilds = new Rebuilds();
    const order = runOrder(plan);
    const byName = new Map(plan.steps.map((s) => [s.asset, s]));
    // Under --from only the ingests it applies to run; everything else is skipped with the reason (§8).
    const fromSkip = (s: PlannedStep) => fromSkips.get(s.asset) ?? (o.from !== undefined && s.action !== "fetch" ? FROM_ONLY_MERGE : undefined);
    const mayRun = (s: PlannedStep) => s.action !== "skip" && !s.hold && loadErrors(s).length === 0 && fromSkip(s) === undefined;
    const runnable = order.map((n) => byName.get(n)!).filter(mayRun);
    /** The transforms --from skipped that read, directly or not, an ingest the backfill changed. */
    const skippedReaders = (done: readonly StepResult[]): string[] => {
      const changed = new Set(done.filter((s) => s.status === "ok" && (s.rows.added > 0 || s.rows.updated > 0)).map((s) => s.asset));
      const out: string[] = [];
      for (const n of order) {
        const s = byName.get(n)!;
        if ((s.kind === "sql" || s.kind === "transform") && fromSkip(s) !== undefined && s.inputs.some((x) => changed.has(x))) {
          changed.add(s.asset);
          out.push(s.asset);
        }
      }
      return out;
    };
    const finish = async (): Promise<RunOutcome> => {
      const steps = order.map((n) => results.get(n)).filter((r): r is StepResult => r !== undefined);
      const interrupted = runSignal.aborted && (croftError(runSignal.reason)?.code ?? "INTERRUPTED") === "INTERRUPTED";
      if (interrupted && !problems.some((p) => p.code === "INTERRUPTED")) problems.push({ ...(croftError(runSignal.reason) ?? interruptedError()).problem, runId });
      // Also when no step was running as the lease went: the run did not end as one that held the lake.
      const lost = lease?.signal.aborted ? croftError(lease.signal.reason) : undefined;
      if (lost && !problems.some((p) => p.code === lost.code && p.asset === undefined)) problems.push({ ...lost.problem, runId });
      // An allowed failure (usingLastGood) is a warning: it does not fail the run.
      const failed = steps.some((s) => s.status === "failed" && !s.usingLastGood) || problems.some((p) => p.severity === "error" && p.code !== "CONFIRMATION_REQUIRED");
      const status: RunStatus = interrupted ? "interrupted" : failed ? "failed" : "succeeded";
      // Server mode past its copy limit (D121): the copy is still refreshed, and every run that changed data says what it costs.
      if (o.project.config.serverMode.enabled && o.project.config.readCopy && steps.some((s) => s.status === "ok")) {
        const policy = assessCopyPolicy(o.project, o.hooks?.copyProbe);
        if (policy.refused) problems.push({ ...copyCostlyProblem(policy, "limit"), severity: "warning", runId });
      }
      // A croft that takes no turns wrote while this one did: rows may be there twice (D215).
      const unleased = warehouse?.unleasedWrite;
      if (unleased) {
        problems.push({
          ...problem("LAKE_OTHER_WRITER", {
            message: `another machine, ${unleased.host || unleased.machine}, wrote this lake without taking turns, at ${unleased.at}${unleased.run ? ` (run ${unleased.run})` : ""}: its croft was older when it wrote, so both could write at once and rows can be doubled or lost`,
            hint: "if a machine that writes this lake is not upgraded yet, upgrade it; then check the tables that machine writes; croft docs LAKE_OTHER_WRITER",
            fix: { kind: "manual", description: "make sure the other machine runs this croft or later, or stop it writing this lake", requiresHuman: true },
            details: { machine: unleased.machine, host: unleased.host, at: unleased.at, run: unleased.run },
          }),
          severity: "warning", runId,
        });
      }
      const clean = dedupe(problems);
      const confirmation = confirms.pending;
      const summary: RunSummary = jsonSafe({
        data: { runId, status, steps, durationMs: Date.now() - runStartedMs },
        problems: clean,
        next: nextSteps(steps, clean, confirms.deferred, { fromSkipped: o.from === undefined ? [] : skippedReaders(steps) }),
        ...(confirmation ? { confirmation } : {}),
        exit: exitCodeFor(clean, { pendingConfirmation: confirmation !== undefined }),
        ok: !clean.some((p) => p.severity === "error"),
      });
      release(runs, runId);
      const stored = redactValue(summary, env);
      if (o.afterFollows && status === "succeeded" && summary.exit === 0 && !confirmation) writeRunRecord(paths.stateDir, runId, AFTER_PENDING_RECORD, {});
      // Into the lake before runs.sqlite says ended: whoever sees the run ended finds it there (D216). A run that lost
      // the lake is refused it (db/lease-lost.ts), and its next run sends it.
      let sent: (() => void) | null = null;
      if (lakeRead && warehouse) {
        const lake = warehouse;
        const answered = await ending(() => sendHistory({ project, env, warehouse: lake, runs, ending: { runId, status, summary: stored }, heldSinceRead: true }));
        if (answered) sent = answered.value;
        else sayUnsent("the run was stopped, and the lake did not answer in time");
      }
      // On the run's own result, so that whoever follows it or asks `croft wait` is told.
      stored.problems.push(...redactValue(takeUnsent(), env));
      runs.finishRun(runId, status, stored);
      sent?.();
      // Whatever the run's end: a failed run kept its staging for 3 days "for inspection" (7 MB in a lake trial), and nothing reads it: the
      // error is in `croft logs`, and a rerun extracts again. What a process that died leaves is reconcile's and pruneStaging's (D164).
      rmSync(join(paths.stateDir, "staging", runId), { recursive: true, force: true });
      events.emit({ type: "run", runId, status, exit: summary.exit });
      return stored;
    };

    events.emit({ type: "run", runId, status: "running", assets: order });

    /** A step that did not run: its result, with the table's rows as the mirror has them. */
    const skipped = (step: PlannedStep, skippedBecause: string, o2: { record?: boolean } = {}): StepResult => {
      const result: StepResult = {
        asset: step.asset, status: "skipped", reason: step.reason, skippedBecause, behavior: step.behavior, attempt: 0,
        maxAttempts: step.retries + 1, rows: emptyRows(getCatalog(runs, step.asset)?.rows ?? 0), schemaChanges: [], checks: [],
        logsCommand: `croft logs ${step.asset}`, durationMs: 0,
      };
      results.set(step.asset, result);
      // A step skipped for its input is this run's news about the asset (status shows it); a step with nothing to
      // do is not, and leaves the asset's last run as it was.
      if (o2.record) {
        runs.startStep({ runId, asset: step.asset, attempt: 0, reason: step.reason, ...(codeHashOf(step) ? { codeHash: codeHashOf(step) } : {}) });
        runs.finishStep(runId, step.asset, 0, { status: "skipped", reason: step.reason });
        events.emit({ type: "step", runId, asset: step.asset, attempt: 0, status: "skipped", result });
      }
      return result;
    };

    try {
      // Leases: all or nothing. A scheduled run never waits: what another run holds is skipped and stays due, and
      // the run takes the rest.
      if (runnable.length > 0 && scheduled) {
        let wanted = runnable.map((s) => s.asset);
        for (;;) {
          const r = tryAcquire(runs, wanted, runId);
          if (r.ok) break;
          for (const b of r.busy) leasedBy.set(b.asset, b.runId);
          wanted = wanted.filter((a) => !leasedBy.has(a));
        }
      } else if (runnable.length > 0) {
        try {
          await acquire(runs, runnable.map((s) => s.asset), runId, {
            waitMs: o.unattended ? SCHEDULED_LOCK_WAIT_MS : interactive ? LEASE_WAIT_MS.tty : LEASE_WAIT_MS.offTty, noWait: o.noWait === true, signal: runSignal,
            onWait: (busy) => events.emit({ type: "waiting", runId, assets: busy.map((b) => b.asset), heldBy: busy.map((b) => b.runId) }),
          });
        } catch (e) {
          const err = croftError(e) ?? internal(e);
          problems.push({ ...err.problem, runId: err.problem.runId ?? runId });
          const why = err.code === "ASSET_BUSY" ? `${err.problem.asset} is busy (run ${err.problem.runId})` : err.problem.message;
          for (const s of plan.steps) skipped(s, why);
          return await finish();
        }
      }

      const delays = o.retryDelaysMs ?? RETRY_DELAYS_MS;
      const decider = confirmDecider(o, runs, confirms);

      const attemptStep = async (step: PlannedStep, attempt: number, maxAttempts: number) => {
        const asset = step.asset;
        // A scheduled step first waits for the file (up to 30 min), then checks its holds again while it has it
        // (holdAtStart), right before its code runs: the step then reads its state without a second wait (the
        // warehouse stays open between leases). A wait that fails fails the attempt below, as the step's own would.
        let beforeStart: unknown;
        if (scheduled) {
          try {
            const held = await warehouse!.read(() => holdAtStart(step, runs, project, clock()),
              { purpose: `check that ${asset} may still run`, signal: runSignal });
            if (held) return { ok: null, held };
          } catch (e) {
            beforeStart = e ?? new Error("the wait for the warehouse failed");
          }
        }
        // Part of the attempt, so a wait for a busy file that fails here is recorded and retried like the step's own.
        if (beforeStart === undefined) {
          try {
            const old = await oldInputs(step);
            if (old) return { ok: null, old };
          } catch (e) {
            beforeStart = e ?? new Error("the wait for the warehouse failed");
          }
        }
        const codeHash = codeHashOf(step);
        const log = openLog(paths.stateDir, runId, asset, { redact: (t) => env.redact(t) });
        if (scheduled) recordAttempt(runs, step, attempt, clock());
        runs.startStep({ runId, asset, attempt, reason: step.reason, ...(codeHash ? { codeHash } : {}), logPath: logPath(paths.stateDir, runId, asset) });
        noteSource(runs, step);
        // What the asset's top-level code printed when the plan imported it (core/output.ts).
        if (attempt === 1) for (const line of step.output ?? []) log.write(line);
        log.write(`${formatInstant(new Date(), project.timezone)} ${asset} attempt ${attempt} of ${maxAttempts} (run ${runId}): ${step.behavior}`);
        events.emit({ type: "step", runId, asset, attempt, status: "running" });
        const progress = new StepProgress(asset, (p) => {
          events.emit({ type: "progress", runId, ...p });
          // status and context read a live run's {asset, phase, rowsFetched, requests, elapsedMs} from
          // runs.summary.progress; StepProgress reports at most every 500 ms, and a change inside a window at its end.
          try {
            runs.setRunProgress(runId, p);
          } catch {
            // Progress must never fail a run (a busy runs.sqlite, say).
          }
        });
        const stepAc = new AbortController();
        const signal = AbortSignal.any([runSignal, stepAc.signal]);
        const timeoutMs = o.timeoutMs ?? step.timeoutMs;
        const watchdog = setInterval(() => {
          if (progress.paused || stepAc.signal.aborted) return;
          if (Date.now() - progress.lastAt >= timeoutMs) stepAc.abort(timeoutError(step, timeoutMs, progress));
        }, Math.max(10, Math.min(1000, Math.floor(timeoutMs / 4))));
        const started = Date.now();
        // The check sources of the asset's last ok step: a check not among them is new or edited (§3f). The blocking
        // checks count only blocking ones, so a warning made blocking covers the whole table once (D107).
        const previous = runs.lastCheckSources(asset, { runId });
        const previousBlocking = runs.lastCheckSources(asset, { blocking: true, runId });
        try {
          if (beforeStart !== undefined) throw beforeStart;
          // --rebuild of an ingest or an incremental TS transform: confirmation, trash and reset first, once per run;
          // then the step is the asset's first build (run/rebuild.ts).
          let out: StepOutcome | undefined;
          /** --rebuild of an ingest: its old table stays until the refetch's first write replaces it (rebuild.ts). */
          let fresh: FreshStart | undefined;
          if (step.rebuild && rebuildTrashes(step)) {
            // Copying a large table to the trash is DuckDB's work, not a stalled source: the watchdog waits.
            progress.setPhase("write");
            const prep = await rebuilds.prepare({
              step, warehouse: warehouse!, runs, runId, stateDir: canonicalPath(paths.stateDir), attempt, maxAttempts, signal, log,
              ...(o.human ?? true ? { confirm: decider } : {}), ...(o.fault ? { fault: o.fault } : {}), ...(o.allowShrink ? { allowShrink: true } : {}),
            }).finally(() => progress.setPhase("extract"));
            if (prep.kind === "pending") out = prep.outcome;
            else {
              // One token for both (§6): the cost guard's question for the rows the rebuild's impact counted is answered.
              if (prep.guard) confirms.grant("large_reprocess", asset, prep.guard.pending);
              // An ingest's rebuild counted the rows each paid reader would process again: that yes covers their guard.
              for (const r of prep.paid ?? []) confirms.grant("large_reprocess", r.asset, r.rows);
              fresh = prep.fresh;
            }
          }
          if (!out) {
            // croft.json's per-host request budgets, counted in this runs.sqlite across runs (D104).
            const budget = requestBudget(runs, project.config.http.budgets, { runId, asset });
            const input: StepInput = {
              step, project, env, warehouse: warehouse!, runs, runId, attempt, maxAttempts, signal, progress, log,
              ...(budget ? { budget } : {}), ...withChecks(step, previousBlocking), ...withReadBy(step, getCatalog(runs, asset)),
              ...(o.http ? { http: o.http } : {}), ...(o.fault ? { fault: o.fault } : {}), ...(o.now ? { now: o.now } : {}),
            };
            if (step.kind === "sql") {
              out = await runSqlStep(input);
            } else if (step.kind === "transform") {
              // The cost guard asks a person; a scheduled run has nobody to ask, so the guard fails the step.
              out = await runTransform({ ...input, ...(o.human ?? true ? { confirm: decider } : {}) });
            } else {
              // A changed key or pin asks a person too (load/config-change.ts); a scheduled run has nobody to ask, so it
              // fails. A --rebuild starts from scratch, so it has no change to settle.
              out = await runIngest({
                ...input, ...(o.from !== undefined ? { from: o.from } : {}), ...(o.allowShrink ? { confirm: decider } : {}),
                ...(o.human ?? true ? { confirmChange: decider } : {}), ...(step.rebuild ? { rebuild: true } : {}), ...(fresh ? { fresh } : {}),
              });
            }
            const trashed = rebuilds.trashed(asset);
            if (trashed) out.result.trashed = { path: trashed.path, rows: trashed.rows };
          }
          out = confirms.settle(step, out, log);
          // Warnings after the commit (§3f). runSqlStep runs its own.
          if (step.kind !== "sql" && out.result.status === "ok") {
            const late = await lateWarnings({ step, warehouse: warehouse!, log, progress, signal }, out, previous);
            out.result.checks.push(...late.results);
            out.warnings.push(...late.problems.map((w) => ({ ...w, asset: w.asset ?? asset, runId })));
          }
          runs.finishStep(runId, asset, attempt, { status: out.result.status, reason: out.result.reason, rows: out.result.rows });
          const ran = out.result.status === "ok" || out.result.status === "unchanged";
          // A scheduled run approves too when the approval carried over from an older DuckDB (run/engine-change.ts).
          if (ran && ((o.human ?? true) || step.approvalCarries) && codeHash) {
            runs.approveCode(asset, codeHash);
            noteSource(runs, step);
          }
          // A person ran an asset that reads secrets under croft.json's secretsFrom command: the scheduler may run it (D108).
          if (ran && (o.human ?? true) && step.spec?.secrets.length && project.config.secretsFrom) {
            runs.approveSecretsCommand(secretsCommandHash(project.config.secretsFrom));
          }
          events.emit({ type: "step", runId, asset, attempt, status: out.result.status, result: out.result });
          return { ok: true as const, out };
        } catch (e) {
          const err = croftError(e) ?? internal(e);
          const p: Problem = { ...err.problem, asset: err.problem.asset ?? asset, runId };
          // The cost guard in a scheduled run: nobody can say yes, so the transform is held until a person runs it.
          // The step is recorded skipped with the guard's problem, which the tick reads (schedule/due.ts).
          if (scheduled && p.code === "LARGE_REPROCESS") {
            const held: Problem = { ...p, severity: "warning" };
            const why = `held (LARGE_REPROCESS): ${p.message}; a person has to run it: croft run ${asset}`;
            runs.finishStep(runId, asset, attempt, { status: "skipped", reason: why, error: redactValue(jsonSafe(held), env) });
            log.write(`skipped: ${why}`);
            heldByGuard.add(asset);
            const result: StepResult = {
              asset, status: "skipped", reason: step.reason, skippedBecause: why, behavior: step.behavior, attempt, maxAttempts,
              rows: emptyRows(getCatalog(runs, asset)?.rows ?? 0), schemaChanges: [], checks: [], logsCommand: `croft logs ${asset}`,
              durationMs: Date.now() - started,
            };
            events.emit({ type: "step", runId, asset, attempt, status: "skipped", result });
            return { ok: true as const, out: { result, warnings: [held], problems: [] } };
          }
          const interrupted = p.code === "INTERRUPTED";
          // A rebuild that failed after its reset: the old version is in the trash, and a plain run builds it again.
          const reset = rebuilds.effect(asset);
          if (reset) p.effect = p.effect ? `${reset}; ${p.effect}` : reset;
          const trashed = rebuilds.trashed(asset);
          if (reset) afterReset(p, step, trashed, getCatalog(runs, asset));
          runs.finishStep(runId, asset, attempt, { status: interrupted ? "interrupted" : "failed", error: redactValue(jsonSafe(p), env) });
          log.write(`${p.code}: ${p.message}${p.hint ? `\nhint: ${p.hint}` : ""}`);
          const result: StepResult = {
            asset, status: "failed", reason: step.reason, behavior: step.behavior, attempt, maxAttempts,
            rows: emptyRows(getCatalog(runs, asset)?.rows ?? 0), schemaChanges: [], requests: progress.requests, checks: failedChecks(p),
            ...(trashed ? { trashed: { path: trashed.path, rows: trashed.rows } } : {}),
            logsCommand: `croft logs ${asset} --failed`, durationMs: Date.now() - started, error: p,
          };
          events.emit({ type: "step", runId, asset, attempt, status: "failed", result });
          return { ok: false as const, result, error: p };
        } finally {
          clearInterval(watchdog);
          progress.close();
          log.close();
        }
      };

      /** The warning of an ingest whose readers use its last good load, and its step's record of that. */
      const usingLastGood = (step: PlannedStep, result: StepResult, error: Problem, loadedAt: string): void => {
        const used = lastGoodAt(loadedAt, project.timezone, clock());
        result.usingLastGood = used;
        runs.setStepError(runId, step.asset, result.attempt, redactValue(jsonSafe({ ...error, details: { ...error.details, usingLastGood: used } }), env));
        const warning = sourceFailed({ asset: step.asset, file: step.file, runId, error, used });
        problems.push(warning);
        const log = openLog(paths.stateDir, runId, step.asset, { redact: (t) => env.redact(t) });
        log.write(`${warning.code}: ${warning.message}`);
        log.close();
      };

      /** SOURCE_FAILED for an ingest this run did not load, whose latest load failed at its source: said once. */
      const sayOldData = (asset: string, file: string | undefined, loadedAt: string): void => {
        const latest = latestLoad(runs, asset);
        if (latest?.status !== "failed" || !latest.error || !isSourceFailure(latest.error)) return;
        if (problems.some((p) => p.code === "SOURCE_FAILED" && p.asset === asset)) return;
        problems.push(sourceFailed({ asset, ...(file ? { file } : {}), runId, error: latest.error, used: lastGoodAt(loadedAt, project.timezone, clock()) }));
      };

      /** NO_GOOD_LOAD, once per ingest. */
      const sayNoGoodLoad = (asset: string, file: string | undefined, state: LoadState): void => {
        if (problems.some((p) => p.code === "NO_GOOD_LOAD" && p.asset === asset)) return;
        problems.push(noGoodLoad({ asset, ...(file ? { file } : {}), runId, state, timezone: project.timezone, now: clock() }));
      };

      /** A step that failed with no attempt left: its error is the run's, unless the asset allows it (last-good.ts). */
      const failedForGood = async (step: PlannedStep, result: StepResult, error: Problem): Promise<void> => {
        results.set(step.asset, result);
        // --from and --rebuild: what a person asked for did not happen, which a warning would understate.
        const allowed = step.spec?.allowFailure === true && !step.rebuild && o.from === undefined && !runSignal.aborted && isSourceFailure(error);
        if (!allowed) {
          problems.push(error);
          return;
        }
        let state: LoadState;
        try {
          state = await loadState(warehouse!, runs, step.asset);
        } catch {
          // Not known, so not allowed: the failure stands as it is.
          problems.push(error);
          return;
        }
        if (state.kind === "good") return usingLastGood(step, result, error, state.loadedAt);
        problems.push(error);
        notToRead.set(step.asset, state.kind === "partial"
          ? `a newer load of ${step.asset} was saved only in part, so what reads it keeps what it was built on`
          : `${step.asset} may fail, but no good load of it is on record to use: a load that finishes records one`);
        if (state.kind !== "absent") sayNoGoodLoad(step.asset, step.file, state);
      };

      /**
       * Whether a step may be built from the ingests this run did not load (not selected, or held in a wait), of those
       * with allowFailure. Why not, when one's table is not a good load; null otherwise, saying SOURCE_FAILED for one
       * whose latest load failed, also when a transform that is not rebuilt stands between.
       */
      const oldInputs = async (step: PlannedStep): Promise<string | null> => {
        const stepNamed = new Map(plan.steps.map((s) => [s.asset.toLowerCase(), s]));
        const loaded = new Map(Object.entries(plan.allowFailure ?? {}).map(([name, may]) => [name.toLowerCase(), may]));
        const seen = new Set<string>();
        const walk = inputsOf(step).map((name) => ({ name, direct: true }));
        for (const { name: input, direct } of walk) {
          const other = stepNamed.get(input.toLowerCase());
          const name = other?.asset ?? input;
          if (seen.has(name)) continue;
          seen.add(name);
          // Loaded by this run, or failed in it: settle has decided what reads it.
          const ran = results.get(name)?.status;
          if (ran === "ok" || ran === "unchanged" || ran === "failed") continue;
          const entry = getCatalog(runs, name);
          if (other ? other.kind === "sql" || other.kind === "transform" : entry !== null && entry.kind !== "ingest") {
            walk.push(...(other ? inputsOf(other) : entry?.reads ?? []).map((n) => ({ name: n, direct: false })));
            continue;
          }
          // The definition says whether it may fail; for an ingest the run did not import, the warehouse and its history
          // do. An ingest defined without it costs no read of the warehouse.
          const defined = loaded.get(name.toLowerCase());
          if (defined === false) continue;
          const state = await loadState(warehouse!, runs, name, runSignal);
          const mayFail = defined ?? (state.mayFail || usingLastGoodOf(latestLoad(runs, name)?.error) !== null);
          if (!mayFail || state.kind === "absent") continue;
          if (state.kind === "good") {
            sayOldData(name, other?.file, state.loadedAt);
            continue;
          }
          if (!direct) continue;
          // A load still going on holds only part of itself too, and nothing has failed.
          const holder = holderOf(runs, name);
          if (holder && holder.runId !== runId) return `input ${name} is being loaded by run ${holder.runId}, which has saved only part of that load so far`;
          sayNoGoodLoad(name, other?.file, state);
          return state.kind === "partial"
            ? `input ${name} holds part of a load that did not finish, so this keeps what it was built on`
            : `input ${name} has no good load on record, so this keeps what it was built on`;
        }
        return null;
      };

      const runStep = async (step: PlannedStep): Promise<void> => {
        const maxAttempts = step.retries + 1;
        for (let attempt = 1; ; attempt++) {
          const a = await attemptStep(step, attempt, maxAttempts);
          if (a.ok === null && a.old !== undefined) {
            skipped(step, a.old, { record: true });
            notBuilt.set(step.asset, a.old);
            return;
          }
          if (a.ok === null) {
            // Held as it started (holdAtStart): skipped like a step the plan held, with no attempt recorded (it stays due).
            skipped(step, a.held.why);
            heldAtStart.set(step.asset, a.held.why);
            if (a.held.problem) problems.push({ ...a.held.problem, runId });
            return;
          }
          if (a.ok) {
            results.set(step.asset, a.out.result);
            problems.push(...a.out.warnings.map((w) => ({ ...w, asset: w.asset ?? step.asset, runId })), ...a.out.problems.map((p) => ({ ...p, runId })));
            return;
          }
          const lockBusy = a.error.code === "DB_BUSY" || a.error.code === "DB_HELD_BY_OTHER_PROGRAM";
          const retry = attempt < maxAttempts && isRetryable(a.error) && !runSignal.aborted && !(lockBusy && o.noWait);
          if (!retry) return failedForGood(step, a.result, a.error);
          // A server's Retry-After (HTTP_ERROR details.retryAfterMs, §3a) is honored: never retry inside its window.
          // A wait longer than a run holds on for ends the step now, saying when the server allows the next try.
          const asked = retryAfterOf(a.error);
          if (asked !== null && asked > (o.retryWaitLimitMs ?? RETRY_WAIT_LIMIT_MS)) {
            a.result.nextRetryAt = new Date(Date.now() + asked).toISOString();
            return failedForGood(step, a.result, a.error);
          }
          const delay = Math.max(delays[Math.min(attempt - 1, delays.length - 1)] ?? 0, asked ?? 0);
          const nextRetryAt = new Date(Date.now() + delay).toISOString();
          a.result.nextRetryAt = nextRetryAt;
          results.set(step.asset, a.result);
          events.emit({ type: "retry", runId, asset: step.asset, attempt, nextRetryAt, code: a.error.code, message: a.error.message });
          try {
            await sleep(delay, undefined, { signal: runSignal });
          } catch {
            problems.push(a.error);
            return;
          }
        }
      };

      /** A step whose load failed: it fails without running (the rest of the run goes ahead). */
      const failLoad = (step: PlannedStep, errors: Problem[]): void => {
        const first = errors[0]!;
        // An asset that printed while it failed to load keeps that output, with the error, in its step log.
        const loadLog = step.output?.length ? openLog(paths.stateDir, runId, step.asset, { redact: (t) => env.redact(t) }) : null;
        if (loadLog) {
          for (const line of step.output!) loadLog.write(line);
          loadLog.write(`${first.code}: ${first.message}${first.hint ? `\nhint: ${first.hint}` : ""}`);
          loadLog.close();
        }
        const codeHash = codeHashOf(step);
        runs.startStep({ runId, asset: step.asset, attempt: 1, reason: step.reason, ...(codeHash ? { codeHash } : {}), ...(loadLog ? { logPath: loadLog.path } : {}) });
        runs.finishStep(runId, step.asset, 1, { status: "failed", error: redactValue(jsonSafe(first), env) });
        results.set(step.asset, {
          asset: step.asset, status: "failed", reason: step.reason, behavior: step.behavior, attempt: 1, maxAttempts: 1,
          rows: emptyRows(getCatalog(runs, step.asset)?.rows ?? 0), schemaChanges: [], checks: [], logsCommand: `croft logs ${step.asset} --failed`,
          durationMs: 0, error: { ...first, runId },
        });
        problems.push(...step.problems.map((p) => ({ ...p, runId })));
      };

      // Why the steps that read an asset are skipped (null: they may run), once its own step has ended.
      const blockers = new Map<string, string | null>();
      const planned = plannedNames(plan.steps);
      const slots = new Semaphore(Math.max(1, o.concurrency ?? project.config.concurrency));
      const sqlLock = new Semaphore(1);

      /** Decide and run one step, once the steps it comes after have ended; returns its blocker. */
      const settle = async (step: PlannedStep): Promise<string | null> => {
        const asset = step.asset;
        // Nothing to do: the steps that read it go ahead.
        const idle = fromSkip(step) ?? (step.action === "skip" ? step.reason : undefined);
        if (idle !== undefined) {
          skipped(step, idle);
          // Skipped for an input that will not exist, or as a file renamed outside croft: the run says so, with the
          // run that builds the input or the rename that adopts the table (as the dry run does).
          const why = fromSkip(step) === undefined ? skipProblem(step) : undefined;
          if (why) problems.push({ ...why, asset: why.asset ?? asset, runId });
          return null;
        }
        // A held step runs nothing, even when its code does not load (the scheduler met an edit in progress): the
        // hold is the news, with its problem as a warning.
        if (step.hold || leasedBy.has(asset)) {
          const hp = step.problems.find((p) => HOLD_CODES.has(p.code) && p.severity !== "error");
          const held = hp ? `held (${hp.code}): ${step.reason.replace(/^held: /, "")}`
            : step.hold ? (step.reason.startsWith("held: ") ? step.reason : HOLD_WORDS[step.hold] ?? `held: ${step.hold}`)
            : `held: run ${leasedBy.get(asset)} holds it; it stays due`;
          skipped(step, held);
          // A wait that follows an allowed failure: the run still says how old the data in use is. An unattended run
          // says it of every source and transform it holds, on the HTTP_WAIT itself (run/unattended.ts oldSources).
          const waiting = step.hold === "retry_after";
          const listed = waiting && o.unattended === true;
          let state: LoadState | undefined;
          if (listed || (waiting && step.spec?.allowFailure)) {
            // Only what is said is at stake: each reader checks the table in its own attempt, so a busy file here is
            // not the step's failure.
            try {
              state = await loadState(warehouse!, runs, asset, runSignal);
            } catch {}
          }
          if (hp) {
            const at = listed ? {
              kind: step.kind === "rows" || step.kind === "file" ? "ingest" : "transform",
              ...(state?.kind === "good" ? lastGoodAt(state.loadedAt, project.timezone, clock()) : { loadedAt: null, ageSeconds: null }),
            } : null;
            problems.push({ ...hp, asset: hp.asset ?? asset, runId, ...(at ? { details: { ...hp.details, ...at } } : {}) });
          }
          if (step.spec?.allowFailure && state?.kind === "good") sayOldData(asset, step.file, state.loadedAt);
          // A known wait (D105) keeps the asset's table as it is, which is what its readers read anyway; every other
          // hold stops them, since the held code may change what they would read.
          return step.hold === "retry_after" ? null : `input ${asset} is ${held}`;
        }
        const errors = loadErrors(step);
        if (errors.length > 0) {
          failLoad(step, errors);
          return `input ${asset} failed (${runId})`;
        }
        const interrupted = () => {
          skipped(step, lease?.signal.aborted ? "the run lost its hold on the lake before this step started" : "the run was interrupted before this step started");
          return null;
        };
        if (runSignal.aborted) return interrupted();
        const blocked = planned(inputsOf(step)).map((n) => blockers.get(n)).find((b) => typeof b === "string");
        if (blocked) {
          skipped(step, blocked, { record: true });
          return `input ${asset} was not built: ${blocked}`;
        }
        const free = await (step.kind === "sql" ? sqlLock : slots).acquire();
        try {
          if (runSignal.aborted) return interrupted();
          const fresh = upToDate(step, runs);
          if (fresh) {
            skipped(step, fresh);
            return null;
          }
          problems.push(...step.problems.filter((p) => p.severity !== "error").map((p) => ({ ...p, runId })));
          await runStep(step);
        } finally {
          free();
        }
        const old = notBuilt.get(asset);
        if (old) return `input ${asset} was not built: ${old}`;
        const r = results.get(asset);
        if (!r || (r.status === "failed" && !r.usingLastGood)) {
          const why = notToRead.has(asset) ? `; ${notToRead.get(asset)}` : "";
          return `input ${asset} failed (${runId})${why}`;
        }
        if (r.status === "skipped" && heldAtStart.has(asset)) return `input ${asset} is ${heldAtStart.get(asset)}`;
        if (r.status === "skipped" && heldByGuard.has(asset)) return `input ${asset} is held (LARGE_REPROCESS)`;
        if (r.status === "skipped") {
          const pending = confirms.pending?.impact.asset === asset && !confirms.deferred.has(asset) ? confirms.pending : undefined;
          return pending ? `input ${asset} is waiting for confirmation ${pending.token}` : `input ${asset} needs a confirmation first`;
        }
        return null;
      };

      const index = new Map(order.map((n, i) => [n, i]));
      const ended = new Map(order.map((n) => [n, Promise.withResolvers<void>()]));
      await Promise.all(order.map(async (name) => {
        const step = byName.get(name)!;
        const own = ended.get(name)!;
        try {
          const after = planned(step.orderAfter).filter((d) => d !== name && index.get(d)! < index.get(name)!);
          await Promise.all(after.map((d) => ended.get(d)!.promise));
          blockers.set(name, await settle(step));
        } catch (e) {
          // A croft bug around one step (runs.sqlite, the catalog mirror): it fails that step, not the run.
          const p = { ...(croftError(e) ?? internal(e)).problem, asset: name, runId };
          problems.push(p);
          if (!results.has(name) || results.get(name)!.status !== "failed") {
            results.set(name, {
              asset: name, status: "failed", reason: step.reason, behavior: step.behavior, attempt: 0, maxAttempts: step.retries + 1,
              rows: emptyRows(), schemaChanges: [], checks: [], logsCommand: `croft logs ${name} --failed`, durationMs: 0, error: p,
            });
          }
          blockers.set(name, `input ${name} failed (${runId})`);
        } finally {
          own.resolve();
        }
      }));
      return await finish();
    } catch (e) {
      // A croft bug outside any step: record it and end the run, rather than leave it "running" until reconcile.
      problems.push({ ...(croftError(e) ?? internal(e)).problem, runId });
      return await finish();
    } finally {
      o.signal?.removeEventListener("abort", onOuterAbort);
      release(runs, runId);
      runs.unregisterWaiter();
    }
  } finally {
    // What this run wrote, and any other machine meanwhile, so that the next command need not read it again.
    if (lakeRead && warehouse) {
      const lake = warehouse;
      await ending(() => fillMirror(project, () => env, { writes: true, warehouse: lake, ...(lease ? { lease } : {}) }).catch(() => {}));
    }
    // Given up once the run has written the last of it; its maintenance takes it again.
    if (lease) {
      const held = lease;
      await ending(() => held.release(), { anyway: true });
    }
    // A run refused before it existed may have waited for the file too.
    try {
      runs.unregisterWaiter();
    } catch {
      // runs.sqlite trouble: the next reconcile has the same table.
    }
    runs.close();
    await warehouse?.close();
  }
}

/**
 * The plan checked against every asset of the project, not only the ones it takes. A run and a preview call it
 * after planning. The asset files are discovered, not imported, so the top-level code of an unrelated ingest
 * still never runs.
 * - A TS transform whose declared inputs name no asset (a typo) gets UNKNOWN_TABLE with validate's did-you-mean
 *   fix (inputs.ts unknownInputs), so its step fails before its code runs, instead of reading a table that can
 *   never be built and pointing at `croft run <typo>`.
 * - With `env`: every secret the project's assets declare is declared for data redaction (ProjectEnv.redactData,
 *   §4.3 redactedValues), as `croft query` declares them. A value declared by an asset outside the plan (an
 *   upstream ingest that echoes a password) is then hidden from check samples, the stored summary and the events
 *   like any other. A planned step's loaded spec is exact; every TS file is also read for the names in its
 *   `secrets: [...]` and `secret("…")` (describe.ts staticSecrets).
 */
export async function withProjectChecks(plan: RunPlan, project: Project, env?: ProjectEnv): Promise<RunPlan> {
  const assets = (await discoverAssets(project.root, { assetsDir: project.paths.assetsDir })).assets;
  if (env) {
    // The addresses alerts go to and what the after command is handed: hidden from whatever a run records (D213).
    env.declare([...alertSecretNames(project.config), ...afterSecretNames(project.config)]);
    for (const s of plan.steps) if (s.spec) env.declare(s.spec.secrets);
    for (const a of assets) if (a.kind === "ts") env.declare(staticSecrets(readText(a.path)));
  }
  const names = assets.map((a) => a.name);
  const steps = plan.steps.map((s) => {
    if (s.kind !== "transform" || !s.spec || s.action === "skip") return s;
    // One the planner already reports (the resolved asset's own problem) is not reported twice.
    const known = new Set(s.problems.filter((p) => p.code === "UNKNOWN_TABLE").map((p) => p.details?.table));
    const unknown = unknownInputs({ asset: s.asset, file: s.file, path: s.path, inputs: s.spec.inputs }, names)
      .filter((p) => !known.has(p.details?.table));
    return unknown.length ? { ...s, problems: [...s.problems, ...unknown] } : s;
  });
  return { ...plan, steps };
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** The code hash a step runs: the loaded TS module's, or the SQL file's fingerprint. */
/** An SQL step's code hash with the source and engine it came from (run/engine-change.ts). */
function noteSource(runs: RunsDb, step: PlannedStep): void {
  if (step.sql?.codeHash && step.sql.sourceHash) runs.noteCodeSource(step.sql.codeHash, step.sql.sourceHash, duckdbVersion());
}

function codeHashOf(step: PlannedStep): string | undefined {
  return step.codeHash ?? step.sql?.codeHash;
}

/**
 * A scheduled step's holds, again, as an attempt starts (§8, §6). The plan checked them before the run waited for the
 * file (up to 30 min), and before earlier steps and retries. Held now:
 * - scheduling paused or off since;
 * - code that is not the code a person last ran (SCHEDULE_HELD): the code the plan loaded, and for a TS asset its
 *   files as they are now, since code rows() imports as it runs is read then;
 * - an asset that declares secrets while croft.json's secretsFrom command is not one a person has run (SCHEDULE_HELD,
 *   D108): its secret() calls would run that command.
 * null: the step may start.
 */
export async function holdAtStart(step: PlannedStep, runs: RunsDb, project: Pick<Project, "root" | "timezone" | "config">, now: Date): Promise<{ why: string; problem?: Problem } | null> {
  const scheduling = runs.getScheduling();
  if (scheduling.state === "paused") return { why: HOLD_WORDS.paused };
  if (scheduling.state === "off") return { why: "held: scheduling is off" };
  const approved = runs.approvedCode(step.asset);
  const planned = codeHashOf(step);
  const current = step.kind === "sql" ? planned
    : await tsFingerprint(step.path, { root: project.root, timezone: project.timezone }).catch(() => undefined);
  // croft delete removed its table since the plan: held whatever the approval (a build from scratch needs a person).
  const deleted = deletedByCroft(runs, step.asset);
  // An SQL asset whose approved code is this source under an older DuckDB keeps its approval (run/engine-change.ts).
  const carries = step.kind === "sql" && step.approvalCarries === true && current === planned;
  if (!deleted && approved !== null && ((planned === approved && current === approved) || carries)) {
    if (!(step.spec?.secrets.length && secretsCommandUnapproved(project, runs))) return null;
    const h = secretsCommandHeld({ asset: step.asset, file: step.file, secretsFrom: project.config.secretsFrom! });
    return { why: `held (SCHEDULE_HELD): ${h.reason}`, problem: h.problem };
  }
  let editedAt: number | null = null;
  try {
    editedAt = statSync(step.path).mtimeMs;
  } catch {
    // Gone: the hold says it does not load.
  }
  const h = scheduleHeld({ asset: step.asset, file: step.file, approved, editedAt, loads: current !== undefined, now, deleted, noCopy: deleted && keptNoCopy(runs, step.asset) });
  return { why: `held (SCHEDULE_HELD): ${h.reason}`, problem: h.problem };
}

/**
 * A scheduled step's attempt starts (§8): last_attempt_at, and on its first attempt the fire a due ingest handles as
 * last_fire_at (never moved back). Before any of its work, so a step that crashes is not started again every minute.
 * runs.sqlite trouble never stops the step.
 */
function recordAttempt(runs: RunsDb, step: PlannedStep, attempt: number, now: Date): void {
  try {
    const had = runs.scheduleState(step.asset)?.lastFireAt ?? null;
    const fire = attempt === 1 && step.fire && (had === null || step.fire > had) ? step.fire : undefined;
    runs.putScheduleState(step.asset, { lastAttemptAt: now.toISOString(), ...(fire ? { lastFireAt: fire } : {}) });
  } catch {
    // The run goes ahead; the tick's own record of the fire stands.
  }
}

/**
 * The blocking checks for the step's writes (checks/run.ts checksHook). `previous` is what the asset's last ok
 * step ran; once this step's first write has committed its checks, a chunked transform's later chunks count them
 * as run, so a new check covers the whole table once, not in every chunk.
 */
function withChecks(step: PlannedStep, previous: string[] | null): { checks?: NonNullable<WriteBatchInput["checks"]> } {
  if (!step.checks.some((c) => c.blocking)) return {};
  let seen = previous;
  return {
    checks: async (tx, ctx) => {
      const out = await checksHook(step.checks, { file: step.file, previous: seen })(tx, ctx);
      seen = [...new Set([...(seen ?? []), ...step.checks.filter((c) => c.blocking).map((c) => c.source)])];
      return out;
    },
  };
}

/** Downstream readers per column (COLUMN_STOPPED_ARRIVING): every column the table has is read by every asset
 *  that reads the table. */
function withReadBy(step: PlannedStep, entry: CatalogAsset | null): { readBy?: Record<string, string[]> } {
  if (!step.readBy.length || !entry) return {};
  const readBy: Record<string, string[]> = {};
  for (const c of entry.columns) if (!isReservedColumn(c.name)) readBy[c.name] = [...step.readBy];
  return { readBy };
}

/** CHECK_FAILED's results as the failed step's checks: every blocking check's (checks/run.ts details.results), or
 *  the one check a write refused (a duplicate key). */
function failedChecks(p: Problem): StepResult["checks"] {
  if (p.code !== "CHECK_FAILED") return [];
  const results = p.details?.results;
  if (Array.isArray(results)) return results as StepResult["checks"];
  const check = p.details?.check;
  if (typeof check !== "string") return [];
  const failing = p.details?.failing;
  const sample = p.details?.sample;
  return [{ check, ok: false, ...(typeof failing === "number" ? { failing } : {}), ...(Array.isArray(sample) ? { sample: sample as StepResult["checks"][number]["sample"] } : {}) }];
}

/**
 * A transform planned only because it looked stale, which is not stale now that the steps before it ran (its
 * input's fetch brought nothing new, say): why it is skipped. null when it runs: it is stale, or was asked for
 * by name (a reason other than staleness).
 */
function upToDate(step: PlannedStep, runs: RunsDb): string | null {
  if (step.kind !== "sql" && step.kind !== "transform") return null;
  if (step.reasons.length === 0 || step.reasons.some((r) => !STALENESS.has(r))) return null;
  const catalog = new Map(allCatalog(runs).map((c) => [c.asset.toLowerCase(), c]));
  const inputs = inputsOf(step);
  const inputEntries = Object.fromEntries(inputs.map((n) => [n, catalog.get(n.toLowerCase()) ?? null]));
  const codeHash = codeHashOf(step);
  const reasons = staleReasons({
    asset: step.asset, file: step.file, kind: step.kind === "sql" ? "sql" : "ts", incremental: step.incremental.kind === "new-rows",
    inputs, ...(codeHash ? { codeHash } : {}), entry: catalog.get(step.asset.toLowerCase()) ?? null, inputEntries,
  });
  if (reasons.length > 0) return null;
  return inputs.length ? `up to date: ${inputs.join(", ")} did not change` : "up to date";
}

interface WarningInput { step: PlannedStep; warehouse: DuckWarehouse; log: LogWriter; progress: StepProgress; signal: AbortSignal }

/**
 * The step's warnings (non-blocking checks) after its commit, on a read lease (§3f): a failing one is a warning
 * and a result, never the step's failure; one that cannot run is a warning too. The rows "this write changed" are
 * those stamped with the write's _loaded_at (IngestOutcome.loadedAt). A transform may commit in chunks and does
 * not say its stamps: its newest stamp covers its rows when it carries all of them, else every warning covers
 * the whole table.
 */
async function lateWarnings(i: WarningInput, out: StepOutcome, previous: string[] | null): Promise<CheckHookResult> {
  const list = i.step.checks.filter((c) => !c.blocking);
  if (list.length === 0) return { problems: [], results: [] };
  i.progress.setPhase("checks");
  const asset = i.step.asset;
  try {
    return await i.warehouse.read(async (db) => {
      const table = tableRef(await currentDatabase(db), asset);
      let loadedAt = out.loadedAt;
      let prev = previous;
      if (loadedAt === undefined) {
        const changed = out.result.rows.added + out.result.rows.updated;
        const stamp = out.catalog?.lastLoadedAt ?? null;
        if (changed === 0 || !stamp) loadedAt = NO_ROWS_STAMP;
        else {
          loadedAt = stamp;
          const [r] = await db.all<{ n: unknown }>(`SELECT count(*) AS n FROM ${table} WHERE ${quoteIdent("_loaded_at")} = $1::TIMESTAMPTZ`, [stamp]);
          if (Number(r?.n ?? 0) !== changed) prev = null;
        }
      }
      return runWarnings(db, { asset, table, loadedAt, rows: out.result.rows }, list, { file: i.step.file, previous: prev });
    }, { purpose: `check the warnings of ${asset}`, signal: i.signal });
  } catch (e) {
    const p = (croftError(e) ?? internal(e)).problem;
    i.log.write(`the warnings of ${asset} did not run: ${p.code}: ${p.message}`);
    return {
      problems: [{ ...p, severity: "warning", asset, file: p.file ?? i.step.file, message: `the warnings of ${asset} did not run (its rows are written): ${p.message}` }],
      results: [],
    };
  }
}

/** Staging that a run left because its process died, and chunks waiting for a commit, are kept this long (§5 step 4; a run that ends, failed or not,
 *  removes its own staging, D164). */
export const STAGING_KEEP_MS = 3 * 86_400_000;

/** <state>/staging/_chunks: incremental transforms' chunks staged and not yet committed (transform.ts). */
const CHUNKS_DIR = basename(dirname(pendingChunkDir("", "x")));

/**
 * Delete staging folders of runs that ended more than 3 days ago (and of runs runs.sqlite never knew). The
 * chunks incremental transforms staged and could not commit (staging/_chunks/<asset>/) are no run's: each is kept
 * until nothing in it has changed for 3 days, since the next attempt commits it without running the code again.
 */
export function pruneStaging(stateDir: string, runs: RunsDb, now: number = Date.now()): string[] {
  const root = join(stateDir, "staging");
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const removed: string[] = [];
  // A run's end is on the project clock (CROFT_NOW), a file's time on the real one: `now` is real.
  const skew = runs.now().getTime() - Date.now();
  const drop = (dir: string) => {
    rmSync(dir, { recursive: true, force: true });
    removed.push(dir);
  };
  for (const name of names) {
    const dir = join(root, name);
    try {
      if (name === CHUNKS_DIR) {
        for (const asset of readdirSync(dir)) {
          const chunk = join(dir, asset);
          if (now - newestMtime(chunk) >= STAGING_KEEP_MS) drop(chunk);
        }
        continue;
      }
      const run = runs.getRun(name);
      if (run?.status === "running") continue;
      const ended = run?.finishedAt ? Date.parse(run.finishedAt) - skew : statSync(dir).mtimeMs;
      if (now - ended < STAGING_KEEP_MS) continue;
      drop(dir);
    } catch {
      // A folder that cannot be read or removed is left for the next run.
    }
  }
  return removed;
}

/** The latest change to a folder or anything in it. */
function newestMtime(path: string): number {
  const st = statSync(path);
  if (!st.isDirectory()) return st.mtimeMs;
  let newest = st.mtimeMs;
  for (const name of readdirSync(path)) newest = Math.max(newest, newestMtime(join(path, name)));
  return newest;
}

function dedupe(problems: Problem[]): Problem[] {
  const seen = new Set<string>();
  const out: Problem[] = [];
  for (const p of problems) {
    const key = `${p.code}\u0000${p.asset ?? ""}\u0000${p.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Confirmations: --allow-shrink and the cost guard

/** What a run's ConfirmDecider has decided so far. */
class ConfirmState {
  /** The one token this run issued: the result's `confirmation`. */
  pending?: Confirmation;
  /** Steps that asked after it: skipped, each with a next hint to run it once the pending one is settled. */
  readonly deferred = new Map<string, ConfirmRequest>();
  /** Grants that hold for the rest of the run, by action and asset: the rows granted. */
  readonly granted = new Map<string, number>();
  /** Steps run side by side; the terminal asks one question at a time. */
  readonly asking = new Semaphore(1);

  /** A grant for the rest of the run without asking: a confirmed --rebuild of a paid transform covers its cost
   *  guard's question for the rows its impact counted (one token for both, §6). */
  grant(action: ConfirmRequest["action"], asset: string, rows: number): void {
    this.granted.set(`${action}\u0000${asset}`, rows);
  }

  /** A stand-in for a step that asked after the run's token was issued: the step skips itself as for any pending
   *  confirmation, and settle() then rewrites its result. It is never stored, shown or valid. */
  standIn(req: ConfirmRequest): Confirmation {
    this.deferred.set(req.asset, req);
    return { token: `(after ${this.pending!.token})`, expiresAt: this.pending!.expiresAt, command: req.command, impact: req.impact };
  }

  /** A step's outcome with a stand-in confirmation replaced by a skip that says why. */
  settle(step: PlannedStep, out: StepOutcome, log: LogWriter): StepOutcome {
    const req = this.deferred.get(step.asset);
    if (!req || !out.confirmation || out.confirmation === this.pending) return out;
    // A destructive command is named here, never in next (§4.3); the cost guard's `croft run <transform>` goes in next.
    const named = req.action === "allow_shrink" || req.action === "rebuild";
    const why = `${step.asset} needs a confirmation too (${ACTION_WORDS[req.action]}); croft asks for one at a time, so run it after confirmation ${this.pending!.token} is settled${named ? `: ${req.command}` : ""}`;
    log.write(`skipped: ${why}`);
    const { confirmation: _c, ...rest } = out;
    return {
      ...rest,
      result: { ...out.result, status: "skipped", reason: "needs confirmation", skippedBecause: why },
      problems: out.problems.filter((p) => p.code !== "CONFIRMATION_REQUIRED"),
    };
  }
}

/**
 * The run's ConfirmDecider (step.ts) for both guarded actions: --allow-shrink's SHRINK_GUARD override and an
 * incremental transform's LARGE_REPROCESS. In order:
 * - a grant already made in this run holds (a retry after a busy database must not spend a token or ask twice;
 *   a cost-guard grant covers fewer rows too, as chunks commit);
 * - the token `croft confirm` carries, when it is for this request's command: spent here, and CONFIRMATION_STALE
 *   when the impact changed;
 * - on a TTY, a y/N question;
 * - otherwise a new token (exit 5), once per run: a later request is deferred (ConfirmState.standIn).
 */
function confirmDecider(o: RunnerOptions, runs: RunsDb, state: ConfirmState): ConfirmDecider {
  return async (req) => {
    const key = `${req.action}\u0000${req.asset}`;
    const had = state.granted.get(key);
    if (had !== undefined && (req.action === "large_reprocess" ? req.impact.rows <= had : req.impact.rows === had)) return { kind: "granted" };
    const grant = () => {
      state.granted.set(key, req.impact.rows);
      return { kind: "granted" as const };
    };
    const confirmations = new Confirmations(runs);
    if (o.confirmToken !== undefined) {
      const stored = confirmations.get(o.confirmToken);
      if (!stored || stored.command === req.command) {
        await confirmations.consume(o.confirmToken, () => req.impact);
        return grant();
      }
    }
    if (o.interactive && o.prompt) {
      const done = await state.asking.acquire();
      try {
        return (await o.prompt(question(req))) ? grant() : { kind: "declined" };
      } finally {
        done();
      }
    }
    if (state.pending) return { kind: "pending", confirmation: state.standIn(req) };
    state.pending = confirmations.create({ command: req.command, impact: req.impact });
    return { kind: "pending", confirmation: state.pending };
  };
}

/** The y/N question on a TTY: the impact, then "Proceed? [y/N] ". */
function question(req: ConfirmRequest): string {
  if (req.action === "rebuild") return rebuildQuestion(req);
  const { asset, impact } = req;
  const down = impact.downstream.length ? [`  then: ${impact.downstream.join(", ")} update`] : [];
  if (req.action === "allow_shrink") {
    const after = Number(req.problem.details?.rowsAfter ?? 0);
    return [
      `${asset} would go from ${impact.rows} rows to ${after} (${SHRINK_ACTION})`,
      `  first: the current ${impact.rows} rows go to the trash (.croft/trash/${asset}/)`,
      ...down,
      "Proceed? [y/N] ",
    ].join("\n");
  }
  return [req.problem.message, ...down, "Proceed? [y/N] "].join("\n");
}

// ---------------------------------------------------------------------------------------------------------
// croft init: HOOK(example)

/**
 * Run a new project's example ingest through the engine (croft init, after bun install). Read-write, behind
 * a write intent, like every writer. Never throws: a failure is reported in the result.
 */
export async function runExample(root: string, o: { env?: Record<string, string | undefined>; asset?: string } = {}): Promise<ExampleResult> {
  const asset = o.asset ?? "example_sales";
  try {
    const project = loadProject({ root, env: o.env });
    const env = ProjectEnv.load(project.root, o.env ?? process.env, { settings: o.env });
    const out = await executeRun({ project, env, selectors: [asset], argv: ["run", asset], trigger: "manual", human: true, interactive: false });
    const step = out.data.steps.find((s) => s.asset === asset);
    const ok = step !== undefined && (step.status === "ok" || step.status === "unchanged");
    const checksFailed = step?.checks.some((c) => !c.ok) === true || step?.error?.code === "CHECK_FAILED";
    const problems = out.problems.filter((p) => p.severity === "error");
    return { ran: true, ok, asset, rows: step?.rows.total ?? 0, checks: checksFailed ? "failed" : "ok", ...(problems.length ? { problems } : {}) };
  } catch (e) {
    const err = croftError(e) ?? internal(e);
    return { ran: true, ok: false, asset, rows: 0, checks: "ok", problems: [err.problem] };
  }
}

/** A run that could not start at all, in the run's result shape (for the detached parent). */
export function failedToStart(runId: string, p: Problem): RunSummary {
  return { data: { runId, status: "failed", steps: [] }, problems: [p], next: [], exit: exitCodeFor([p]), ok: false };
}
