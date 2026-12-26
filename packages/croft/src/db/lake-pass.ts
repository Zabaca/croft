// The lake's maintenance for a project (DESIGN.md D149 to D152; option 07, slice 3): when a pass is due, running it under croft's lock on the
// lake's writes, and what croft remembers of it (runs.sqlite, setting `lake.maintenance`) for `croft status` and `croft doctor`.
//
// The steps and the promise they keep are db/lake-maintenance.ts. This module is the project around them:
// - a pass is due `lake.maintenance.everyHours` after the last one that worked (an hour after one that failed, so a store that was down
//   is tried again soon); a lake croft has not yet seen is stamped when first looked at, so a new lake is not maintained on its first
//   day, and a project whose tests run in minutes never runs a pass (the clock is CROFT_NOW-aware, so a test advances it);
// - it runs after a run (run/runner.ts), from the scheduler's tick (a detached `croft maintain --due`, schedule/tick.ts) and on demand
//   (`croft maintain`); each asks whether one is due, and a pass takes the lake's write lock for its whole body, so it never runs while a
//   write holds the lock and a write waits for it;
// - a pass that fails never fails the run or the tick that started it: the failure is kept (state.lastError) and shown by `croft status`
//   and `croft doctor`; the lake is as the failed step left it, which every step is safe to run again from;
// - a backup that is copying the bucket (db/lake.ts markBackupRunning) keeps passes from running meanwhile;
// - the trash is pruned first, then the snapshots its versions pin are asked for: the lake keeps what the trash keeps.
import { CroftError, problem } from "../core/errors.ts";
import { currentIdentity, type ProcessIdentity, recordAlive } from "../core/proc.ts";
import type { LockHolder, Problem } from "../core/types.ts";
import { RunsDb } from "../history/runs-db.ts";
import type { ProjectEnv } from "../project/env.ts";
import { bucketPath } from "../project/lake-config.ts";
import { type Project, runResources } from "../project/root.ts";
import { expiredRows, importLocalTrash, pruneLakeTrash, readLakeTrash, type TrashHeld, trashHeld } from "../safety/lake-trash.ts";
import { mirrorRows } from "../safety/lake-trash-mirror.ts";
import { listTrash, pinnedSnapshots, pruneTrash, setLakeRetention } from "../safety/trash.ts";
import { backupRunning, lakeInexactColumns, lakeRefusedColumns, lakeOption, MAINTENANCE_LOCK_LABEL } from "./lake.ts";
import {
  ageBasedExpiryOptions, countSuperseded, DEFAULT_RETRY, deleteOrphans, type ExpiryOption, lakeStats, type LakeStats, listOrphans, type PassReport, planExpiry, putLakeWait, type RetryPolicy, readLakeWait, readSnapshots, lakeWait, runPass, waitHere,
  type StepName,
} from "./lake-maintenance.ts";
import { lakeFolder, markerStatement } from "./modes.ts";
import { lakeNow, syncHistory } from "../history/lake-history.ts";
import { ensureState, MAINTENANCE_RETRY, maintenanceDue, passCauseProblem, type MaintenanceState, type PassSummary, writeState } from "./lake-maintenance-state.ts";
import { storeTlsProblem } from "./store-tls.ts";
import { openWarehouse } from "./warehouse.ts";
import type { Lease } from "./lake-lease.ts";
import { testPause } from "./test-pause.ts";

// ---- Running a pass ------------------------------------------------------------------------------------------------

export type PassStatus =
  /** The pass ran, and every step worked. */
  | "ran"
  /** A step still failed after its retries: the report says which; the lake is usable. */
  | "failed"
  /** Nobody has written the lake yet: nothing to maintain. */
  | "no_lake"
  /** A write (or another pass) held the lake's lock for the whole wait: not an attempt; the next try goes on. */
  | "busy"
  /** A backup is copying the bucket: a pass would delete files it needs. */
  | "backup_running"
  /** Another pass is running, started by another process. */
  | "running";

export interface PassOutcome {
  status: PassStatus;
  report?: PassReport;
  /** The problem that ended a pass that failed, redacted. */
  problem?: Problem;
}

export interface MaintainInput {
  now: Date;
  /** The project's runs.sqlite, when the caller has it open; else it is opened here, and closed. */
  runs?: RunsDb;
  isTTY: boolean;
  /** How long to wait for the lake's lock (default: a write's own wait). */
  waitMs?: number;
  retry?: RetryPolicy;
  onStep?: (step: StepName) => void | Promise<void>;
  onWait?: (holder: LockHolder, waitedMs: number) => void;
  /** Put what the trash holds in the report: for a pass a person asked for. A run's own pass shows it to nobody, and each look costs trips. */
  sizeTrash?: boolean;
}

/** Test knob: CROFT_MAINTAIN_RETRY_MS="5" makes a step's retries wait 5 ms, then 10, 20 (default 750 ms, doubling), instead of seconds. */
export function retryKnob(env: Record<string, string | undefined>): { retry?: RetryPolicy } {
  const ms = Number(env.CROFT_MAINTAIN_RETRY_MS);
  return Number.isFinite(ms) && ms > 0 ? { retry: { ...DEFAULT_RETRY, baseMs: ms } } : {};
}

/** A pass summary without the details only the report has. */
function summarize(r: PassReport): PassSummary {
  return {
    startedAt: r.startedAt, tookMs: r.tookMs, ok: r.ok, expired: r.plan.expired,
    steps: r.steps.map((s) => ({ step: s.step, status: s.status, tookMs: s.tookMs, attempts: s.attempts })), before: r.before, after: r.after,
  };
}

/**
 * Run one pass now, whether or not one is due: the trash pruned and its pins read, then the steps under croft's lock on the lake's
 * writes. The outcome is recorded in runs.sqlite, except for a pass that never started (busy, a backup copying, nothing to maintain).
 */
export async function maintainProject(project: Project, env: ProjectEnv, o: MaintainInput): Promise<PassOutcome> {
  const stateDir = project.paths.stateDir;
  if (backupRunning(stateDir)) return { status: "backup_running" };
  const ownRuns = o.runs === undefined;
  const runs = o.runs ?? RunsDb.open(stateDir);
  try {
    // A lake nobody has written is not made by a pass. A catalog or a store that cannot even be reached is a failed attempt like any other:
    // it is kept, so that status and doctor say so and the next try waits the hour.
    try {
      if (!(await lakeExists(project, env))) return { status: "no_lake" };
    } catch (e) {
      const p = e instanceof CroftError ? e.problem : problem("LAKE_MAINTENANCE_FAILED", {
        message: `the lake's maintenance could not reach the lake: ${String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, 300)}`,
        hint: MAINTENANCE_RETRY, retryable: true,
      });
      const failed: PassOutcome = { status: "failed", problem: p };
      finish(runs, o.now, failed, true);
      return failed;
    }
    const id = currentIdentity();
    const claimed = claim(runs, o.now, id);
    if (!claimed) return { status: "running" };
    let outcome: PassOutcome = { status: "failed" };
    let attempted = true;
    const warehouse = openWarehouse({
      path: project.paths.database, mode: "read_write", timezone: project.timezone, root: project.root, stateDir, ...lakeOption(project, env),
      ...runResources(project.config), isTTY: o.isTTY, register: false, ...(o.onWait ? { onWait: o.onWait } : {}),
    });
    /** A lake on Postgres: held for the pass, so that it runs while no other machine writes (D215). */
    let held: Lease | null = null;
    try {
      held = await warehouse.holdLease({ what: "lake maintenance", ...(o.waitMs !== undefined ? { waitMs: o.waitMs } : {}) });
      // Its steps are not fenced as a write is, so the lease is asked about before each, and so is a backup copying on
      // another machine, which names files a step would delete.
      const before = async (step: StepName) => {
        await held?.check();
        if (held && await held.backups()) throw backupBusy();
        await o.onStep?.(step);
      };
      // The backup is looked for again with the lock held: one that took its dump while this pass waited for the lock is mirroring the folder
      // now, and a pass would delete files it has yet to copy (a backup marks itself under the lock, so this cannot miss one).
      const lake = project.config.lake;
      const report = await warehouse.write(MAINTENANCE_LOCK_LABEL, async (sql) => {
        if (backupRunning(stateDir) || (held && await held.backups())) return null;
        if (lake?.kind === "postgres") await markFolder(sql, runs, o.now, bucketPath(lake.bucket));
        const at = await lakeNow(sql, o.now, lake?.kind === "postgres");
        // This machine's trash files go into the lake, where every machine finds them, and their days count from now, by
        // the lake's clock. Only what the lake could not take is then pruned here: before the import, a machine that comes
        // late would let go what the lake is about to keep.
        try {
          await importLocalTrash(sql, listTrash(stateDir), { now: at, unfit: (columns) => lakeRefusedColumns(columns).length > 0 || lakeInexactColumns(columns).length > 0 });
          pruneTrash(stateDir, { now: o.now });
        } catch {
          // The files stay where they are, and are restorable there; the next pass tries again.
        }
        // The first pass that would remove something by the 30 days waits a week instead, and says so (D224).
        const folder = lakeFolder(warehouse.options.lake!.mode("write"))!;
        let wait = waitHere(await readLakeWait(sql), folder);
        if (!wait) {
          wait = await lakeWait(sql, at, expiredRows(await readLakeTrash(sql), at).length > 0, pinnedSnapshots(stateDir, { now: o.now }));
          if (wait) await putLakeWait(sql, { ...wait, folder });
        }
        if (wait) setLakeRetention(stateDir, wait);
        const waitingUntil = wait && at.getTime() < Date.parse(wait.from) ? wait.from : undefined;
        if (!waitingUntil) {
          await held?.check();
          await pruneLakeTrash(sql, at);
        }
        mirrorRows(stateDir, await readLakeTrash(sql));
        // Trash files the lake could not take stay on this machine, each with the snapshot it holds.
        const pins = pinnedSnapshots(stateDir, { now: o.now });
        const done = await runPass(sql, { now: o.now, postgres: lake?.kind === "postgres", pins, ...(waitingUntil ? { waitingUntil } : {}), ...(o.retry ? { retry: o.retry } : {}), onStep: before });
        // A figure to read: a pass that stopped on a lake it cannot read is reported without it.
        const trash = o.sizeTrash ? await trashHeld(sql).catch(() => undefined) : undefined;
        return trash ? { ...done, trash } : done;
      }, { runId: "maintenance", transaction: false, touchesLake: false, ...(o.waitMs !== undefined ? { waitMs: o.waitMs } : {}) });
      if (report === null) {
        attempted = false;
        outcome = { status: "backup_running" };
        return outcome;
      }
      // A step's error reached us as text the lake's own code produced: the credentials are taken out before it is kept or shown.
      for (const s of report.steps) if (s.error) s.error = warehouse.redact(s.error);
      outcome = { status: report.ok ? "ran" : "failed", report };
      if (!report.ok) {
        const bad = report.steps.find((s) => s.status === "failed");
        const tls = bad?.error ? storeTlsProblem(new Error(bad.error)) : null;
        // A store whose certificate does not check out is the same clear code and fix as in every other command (D160); a pass is a warning.
        const message = `the lake's maintenance pass failed at the ${bad?.step ?? "first"} step after ${bad?.attempts ?? 1} ${bad?.attempts === 1 ? "try" : "tries"}: ${bad?.error ?? "unknown"}`;
        outcome.problem = tls ? { ...tls, severity: "warning" } : passCauseProblem(bad?.code, message) ?? problem("LAKE_MAINTENANCE_FAILED", {
          message,
          hint: `the failed pass lost nothing and the lake is usable; ${MAINTENANCE_RETRY} (croft docs LAKE_MAINTENANCE_FAILED)`,
          retryable: true,
          details: { step: bad?.step ?? null, attempts: bad?.attempts ?? null, steps: report.steps.map((s) => ({ step: s.step, status: s.status })) },
        });
      }
    } catch (e) {
      if (e instanceof CroftError && (e.code === "DB_BUSY" || e.code === "DB_HELD_BY_OTHER_PROGRAM")) {
        attempted = false;
        outcome = { status: "busy", problem: e.problem };
      } else {
        const p = e instanceof CroftError ? e.problem : problem("LAKE_MAINTENANCE_FAILED", {
          message: `the lake's maintenance pass could not run: ${warehouse.redact(String((e as Error)?.message ?? e).split("\n")[0]!).slice(0, 300)}`,
          hint: MAINTENANCE_RETRY, retryable: true,
        });
        outcome = { status: "failed", problem: p };
      }
    } finally {
      finish(runs, o.now, outcome, attempted);
      // The clock every machine of the lake goes by, while the lake is still held (D216).
      if (attempted && !held?.signal.aborted) await syncHistory({ project, env, warehouse, runs, clock: true, now: o.now });
      await held?.release();
      await warehouse.close();
    }
    return outcome;
  } finally {
    if (ownRuns) runs.close();
  }
}

const backupBusy = (command = "croft maintain") => new CroftError("DB_BUSY", {
  message: "a backup of the lake is copying its bucket now", hint: `run ${command} again when it has finished`, retryable: true,
});

/** A lake made before the marker, or whose creation stopped short of it, gets it here: the pass has attached the lake with this folder
 *  and the catalog took it, so the folder is this lake's own. Once for each folder, so that a pass makes no request for it again; a
 *  write the store refuses is tried at the next pass. A local lake needs no pass: any writing attach marks it (db/modes.ts). */
async function markFolder(sql: Parameters<typeof runPass>[0], runs: RunsDb, now: Date, folder: string): Promise<void> {
  const s = ensureState(runs, now);
  if (s.marked === folder) return;
  try {
    await sql.exec(markerStatement(folder));
    writeState(runs, { ...s, marked: folder });
  } catch {
    // Not the pass's work, so not its failure.
  }
}

/** Mark a pass as running in runs.sqlite, unless a live process already has; true when this process now holds the claim. */
function claim(runs: RunsDb, now: Date, id: ProcessIdentity): boolean {
  return runs.transaction(() => {
    const s = ensureState(runs, now);
    if (s.running && s.running.pid !== id.pid && recordAlive(s.running)) return false;
    writeState(runs, { ...s, running: { ...id, at: now.toISOString() } });
    return true;
  });
}

/** Record how the pass ended, and release the claim. A pass that never got to run (busy) is not an attempt. */
function finish(runs: RunsDb, now: Date, outcome: PassOutcome, attempted: boolean): void {
  try {
    runs.transaction(() => {
      const s = ensureState(runs, now);
      const next: MaintenanceState = { ...s, running: null, spawnedAt: null };
      if (attempted) {
        next.lastAttemptAt = now.toISOString();
        if (outcome.status === "ran" && outcome.report) {
          next.lastOkAt = now.toISOString();
          next.last = summarize(outcome.report);
          next.lastError = null;
        } else {
          const bad = outcome.report?.steps.find((x) => x.status === "failed");
          if (outcome.report) next.last = summarize(outcome.report);
          next.lastError = {
            at: now.toISOString(), step: bad?.step ?? null, code: outcome.problem?.code ?? "LAKE_MAINTENANCE_FAILED",
            message: (outcome.problem?.message ?? bad?.error ?? "the pass failed").slice(0, 500),
          };
        }
      }
      writeState(runs, next);
    });
  } catch {
    // The pass is done; its record is housekeeping.
  }
}

/** Whether the lake has been written: a read-only attach finds it (a lake nobody has written is DB_NOT_FOUND with `notCreated`). */
export async function lakeExists(project: Project, env: ProjectEnv): Promise<boolean> {
  const { join } = await import("node:path");
  const probe = openWarehouse({
    path: join(project.paths.stateDir, "lake-maintenance.probe"), mode: "read_only", profile: "query", timezone: project.timezone, root: project.root,
    stateDir: project.paths.stateDir, ...lakeOption(project, env), isTTY: false, register: false, noticeAfterMs: Number.MAX_SAFE_INTEGER,
  });
  try {
    // Attached is all it asks: an attach to a lake nobody has written is what says so (DB_NOT_FOUND, notCreated), and the transaction, the `USE` and the
    // format check that every other read makes would cost the catalog seconds at a distance to learn nothing more.
    await probe.read(async () => undefined, { purpose: "lake maintenance", waitMs: 30_000, attachOnly: true });
    return true;
  } catch (e) {
    if (e instanceof CroftError && e.code === "DB_NOT_FOUND" && e.problem.details?.notCreated === true) return false;
    throw e;
  } finally {
    await probe.close();
  }
}

/**
 * The hook after a run and from the scheduler: run a pass if one is due. Returns null when none was due (or maintenance is off, or this
 * is no lake). Never throws: a pass that fails is recorded, and a failure to even look is the caller's no concern.
 */
export async function maintainIfDue(project: Project, env: ProjectEnv, o: MaintainInput): Promise<PassOutcome | null> {
  const lake = project.config.lake;
  if (!lake || !lake.maintenance.enabled) return null;
  const ownRuns = o.runs === undefined;
  let runs: RunsDb | undefined;
  try {
    runs = o.runs ?? RunsDb.open(project.paths.stateDir);
    const state = ensureState(runs, o.now);
    if (!maintenanceDue(state, lake.maintenance, o.now).due) return null;
    return await maintainProject(project, env, { ...o, runs });
  } catch (e) {
    const p = e instanceof CroftError ? e.problem : problem("LAKE_MAINTENANCE_FAILED", {
      message: `the lake's maintenance could not start: ${String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, 300)}`,
      hint: MAINTENANCE_RETRY, retryable: true,
    });
    return { status: "failed", problem: p };
  } finally {
    if (ownRuns) runs?.close();
  }
}

// ---- What a pass would do, without doing it ---------------------------------------------------------------------------

export interface MaintenancePlan {
  stats: LakeStats;
  /** The snapshots the promise lets go, how many stay, and why. */
  expire: number;
  total: number;
  kept: number;
  because: { window: number; windowStart: number; pinned: number; latest: number };
  /** Nothing is expired before this: the wait before the 30 days first remove something from a lake. */
  waitingUntil?: string;
  /** The snapshots the trash pins. */
  pins: number[];
  /** Expiry options another tool stored on the lake: a CHECKPOINT by anyone would expire by them. */
  expiryOptions: ExpiryOption[];
  /** Rows of croft's bookkeeping log that a newer row of the same key has superseded: what the pass's first step removes (D154). */
  supersededLogRows: number;
  /** What the trash holds. */
  trash: TrashHeld;
}

/** Read the lake with the read-only login and say what a pass would expire; nothing is written. Null when nobody has written the lake. */
export async function planProject(project: Project, env: ProjectEnv, o: { now: Date }): Promise<MaintenancePlan | null> {
  const { join } = await import("node:path");
  const stateDir = project.paths.stateDir;
  const w = openWarehouse({
    path: join(stateDir, "lake-maintenance.probe"), mode: "read_only", profile: "query", timezone: project.timezone, root: project.root, stateDir,
    ...lakeOption(project, env), isTTY: false, register: false, noticeAfterMs: Number.MAX_SAFE_INTEGER,
  });
  try {
    // The trash as the pass would find it: its expired versions do not pin anything.
    const pins = pinnedSnapshots(stateDir, { now: o.now });
    return await w.read(async (db) => {
      const stats = await lakeStats(db);
      const at = await lakeNow(db, o.now, project.config.lake!.kind === "postgres");
      const plan = planExpiry(await readSnapshots(db), { now: at, pins });
      const wait = waitHere(await readLakeWait(db), lakeFolder(w.options.lake!.mode("read"))!)
        ?? await lakeWait(db, at, expiredRows(await readLakeTrash(db), at).length > 0, pins);
      const waitingUntil = wait && at.getTime() < Date.parse(wait.from) ? wait.from : undefined;
      const expiryOptions = await ageBasedExpiryOptions(db);
      const supersededLogRows = await countSuperseded(db);
      const trash = await trashHeld(db);
      return { stats, expire: waitingUntil ? 0 : plan.expire.length, total: plan.total, kept: waitingUntil ? plan.total : plan.kept, because: plan.because, ...(waitingUntil ? { waitingUntil } : {}), pins, expiryOptions, supersededLogRows, trash };
    }, { purpose: "lake maintenance", waitMs: 60_000 });
  } catch (e) {
    if (e instanceof CroftError && e.code === "DB_NOT_FOUND" && e.problem.details?.notCreated === true) return null;
    throw e;
  } finally {
    await w.close();
  }
}

// ---- Files that are not the lake's own ---------------------------------------------------------------------------------

/** The files in the lake's folder that the catalog does not name and that are older than `cutoff` (orphanCutoff), listed and not touched.
 *  The read-only login lists. */
export async function listOrphansOf(project: Project, env: ProjectEnv, cutoff: Date, o: { retry?: RetryPolicy } = {}): Promise<string[] | null> {
  const { join } = await import("node:path");
  const stateDir = project.paths.stateDir;
  const w = openWarehouse({
    path: join(stateDir, "lake-maintenance.probe"), mode: "read_only", profile: "query", timezone: project.timezone, root: project.root, stateDir,
    ...lakeOption(project, env, { listsBucket: true }), isTTY: false, register: false, noticeAfterMs: Number.MAX_SAFE_INTEGER,
  });
  try {
    return await w.read((db) => listOrphans(db, cutoff, o.retry).then((r) => r.files), { purpose: "lake orphans", waitMs: 60_000 });
  } catch (e) {
    if (e instanceof CroftError && e.code === "DB_NOT_FOUND" && e.problem.details?.notCreated === true) return null;
    throw e;
  } finally {
    await w.close();
  }
}

/** Delete the orphans the person was shown (listed with this `cutoff`), under croft's lock on the lake's writes; null when the files found now
 *  with the same cutoff are not exactly those. */
export async function deleteOrphansOf(project: Project, env: ProjectEnv, shown: readonly string[], cutoff: Date, o: { isTTY: boolean; waitMs?: number; retry?: RetryPolicy }): Promise<string[] | null> {
  const stateDir = project.paths.stateDir;
  const busy = () => backupBusy("croft maintain --orphans");
  if (backupRunning(stateDir)) throw busy();
  const warehouse = openWarehouse({
    path: project.paths.database, mode: "read_write", timezone: project.timezone, root: project.root, stateDir, ...lakeOption(project, env, { listsBucket: true }), ...runResources(project.config), isTTY: o.isTTY, register: false,
  });
  let held: Lease | null = null;
  try {
    held = await warehouse.holdLease({ what: "lake maintenance", ...(o.waitMs !== undefined ? { waitMs: o.waitMs } : {}) });
    const done = await warehouse.write(MAINTENANCE_LOCK_LABEL, async (sql) => {
      // Looked for again under the lock, as a pass does.
      if (backupRunning(stateDir) || (held && await held.backups())) throw busy();
      await held?.check();
      await testPause("orphans");
      return deleteOrphans(sql, shown, cutoff, o.retry);
    }, {
      runId: "maintenance", transaction: false, touchesLake: false, ...(o.waitMs !== undefined ? { waitMs: o.waitMs } : {}),
    });
    return done ? done.files : null;
  } finally {
    await held?.release();
    await warehouse.close();
  }
}
