// croft delete <asset> [--where "<expr>"] (DESIGN.md §4.1, §6 "Destructive operations need confirmation", "Trash,
// restore and delete", "Guards aimed at agents"). Its spec (usage, --where) is in commands/index.ts; the work is
// safety/delete.ts.
//
// A destructive command, so:
// - It names one table exactly: a pattern (`orders_*`) or anything that is not an asset name is USAGE_ERROR.
// - It asks first. On a terminal (and without --json) it prints the impact and asks `Proceed? [y/N]`. Off a
//   terminal it changes nothing and exits 5 with `confirmation: {token, expiresAt, command, impact}`; the delete
//   then runs only through `croft confirm <token>`, which hands this command the token in-process (main.ts
//   Dispatch). Here the impact is counted again under the asset's lease and Confirmations.consume() spends the
//   token, or refuses it with CONFIRMATION_STALE when the impact changed (the scheduler added rows, say).
// - The rows go to the trash first (their own commit), then the delete commits. A whole table goes with its
//   _croft state and its catalog mirror entry, so `status` shows the asset as never built (its file stays); the
//   entry is kept in the trash version's sidecar for a restore.
// - A whole-table delete holds the asset from the scheduler (§6 "The scheduler only runs code a human has run"): its
//   approved code hash is cleared before the table goes, so no scheduled fire refetches its history (or reprocesses,
//   and re-bills, every input row) behind the person's back; only `croft run <asset>` by hand builds it again. The
//   confirmation says so. The hash is kept in the trash version's sidecar, and a restore of that version puts it
//   back. A --where delete leaves the schedule alone: the asset is still built.
// - The impact carries the table's generation (safety/delete.ts tableGeneration), hashed into the token: a token
//   minted before the table was written, rebuilt or restored is stale. Carrying out a delete spends every other open
//   token for the same command, including when a person said yes at the terminal (Confirmations.supersede).
// - An incremental TS transform that read the deleted rows keeps what it made from them; a plain run processes new
//   input rows only. The text names `croft run <t> --rebuild` for it (it asks first); next[] never does.
// - Like a run, it starts with reconcile(), takes the asset's lease (waiting for a run that holds it) and records
//   itself in runs.sqlite: a run (trigger manual, or confirm) with one step whose reason is "deleted" (the whole
//   table) or "deleted rows", and a log for `croft logs <asset>`. A delete never appears in next[] (§4.3).
//
// The session and carryOut() below are shared with croft restore (restore.ts).
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { createInterface } from "node:readline/promises";
import { CroftError, problem } from "../../core/errors.ts";
import type { AssetKind, Confirmation, Impact, LockHolder, Problem, StepResult } from "../../core/types.ts";
import { lakeOption } from "../../db/lake.ts";
import { refreshReadCopy } from "../../db/readcopy.ts";
import { type DuckWarehouse, openWarehouse } from "../../db/warehouse.ts";
import { type Lease, lakeWaitText } from "../../db/lake-lease.ts";
import { baseFrom, type CatalogAsset, getCatalog, putCatalog, readCatalogEntry } from "../../history/catalog.ts";
import { testPause } from "../../db/test-pause.ts";
import { syncHistory } from "../../history/lake-history.ts";
import { fillMirror } from "../../history/lake-mirror.ts";
import { acquire, release } from "../../history/leases.ts";
import { logPath, openLog } from "../../history/logs.ts";
import { reconcile } from "../../history/reconcile.ts";
import { RunsDb } from "../../history/runs-db.ts";
import { NAME_PATTERN } from "../../project/discover.ts";
import { unfinishedRename } from "../../project/rename.ts";
import { type Project, warehouseExists } from "../../project/root.ts";
import { Confirmations, type HashedImpact, impactHash, shownImpact } from "../../safety/confirm.ts";
import { deleteImpact, deleteTable, deleteWhere, type DeleteImpact, type DeleteResult } from "../../safety/delete.ts";
import { annotateVersion, plannedTrashPath } from "../../safety/trash.ts";
import type { CommandImpl, CommandResult, Ctx, Next } from "../command.ts";
import { dispatchOf, shellQuote } from "../main.ts";
import { formatCount } from "../render.ts";

// ---------------------------------------------------------------------------------------------------------
// Shared with croft restore

async function askYesNo(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^\s*y(es)?\s*$/i.test(await rl.question(question));
  } finally {
    rl.close();
  }
}

/** How a terminal asks `Proceed? [y/N]` (tests replace it). */
export const prompter = { ask: askYesNo };

/** How long a delete or restore waits for a run that holds the asset (§5 "Default waits"); tests shorten it. */
export const MAINTAIN_WAITS = { ttyMs: 600_000, offTtyMs: 90_000 };

const PATTERN = /[*?[\]{}]/;

/** The one asset a destructive command names: an exact table name, never a pattern (§6 "Guards aimed at agents"). */
export function exactAsset(command: "delete" | "restore", name: string | undefined, usage: string): string {
  const fix = { kind: "command" as const, description: "list the assets and their tables", command: "croft status" };
  if (name === undefined || name.trim() === "") {
    throw new CroftError("USAGE_ERROR", { message: `croft ${command} needs the name of one asset`, hint: `usage: ${usage}`, fix });
  }
  if (PATTERN.test(name)) {
    throw new CroftError("USAGE_ERROR", {
      message: `croft ${command} takes one exact asset name, not a pattern: ${name}`,
      hint: `name one table exactly (croft status lists them); croft ${command} never takes patterns, so one command cannot touch several tables`,
      fix, details: { asset: name },
    });
  }
  if (!NAME_PATTERN.test(name)) {
    throw new CroftError("USAGE_ERROR", {
      message: `"${name}" is not an asset name: asset names are lowercase letters, digits and _, starting with a letter`,
      hint: "name the table exactly as croft status lists it",
      fix, details: { asset: name },
    });
  }
  return name;
}

/** A path as a person reads it: relative to the project when inside it. */
export function shownPath(project: Project, path: string): string {
  const rel = relative(project.root, path);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
}

/** "daily, report" (or "nothing"). */
export function names(list: readonly string[]): string {
  return list.length ? list.join(", ") : "nothing";
}

/**
 * The assets among `downstream` that a plain run does not redo after `asset`'s rows were deleted or restored:
 * incremental TS transforms (newRows()) that read it directly. They process new input rows only, so only
 * `croft run <t> --rebuild` (destructive: it asks first) redoes their work. From the asset definitions; [] when
 * they cannot be read.
 */
export async function rebuildReaders(project: Project, asset: string, downstream: readonly string[]): Promise<string[]> {
  if (!downstream.length) return [];
  try {
    const { resolveAssets } = await import("./status.ts");
    const { resolved } = await resolveAssets(project);
    return (resolved?.assets ?? [])
      .filter((a) => downstream.includes(a.name) && a.kind === "ts" && a.incremental.kind === "new-rows" && a.incremental.inputs.includes(asset))
      .map((a) => a.name).sort();
  } catch {
    return [];
  }
}

/** "croft run a --rebuild" (, "croft run b --rebuild"): the commands the text names for rebuildReaders. */
export function rebuildCommands(list: readonly string[]): string {
  return list.map((t) => `croft run ${t} --rebuild`).join(", ");
}

export const plural = (n: number, word: string) => `${formatCount(n)} ${word}${n === 1 ? "" : "s"}`;

/** What a delete or restore works with: runs.sqlite, the warehouse (read-write, a writing command's), reconciled. */
export interface Session {
  project: Project;
  runs: RunsDb;
  warehouse: DuckWarehouse;
  /** A terminal on both ends and no --json: the command asks y/N instead of issuing a token. */
  ask: boolean;
  /** The token `croft confirm` carries, when it runs this command. */
  token: string | undefined;
  /** reconcile()'s own problems (a crashed run it could not check). */
  problems: Problem[];
}

/** The line said while the warehouse is waited for: another machine's lake, or a holder on this one. */
export function warehouseWaitText(h: LockHolder, waitedMs: number): string {
  return h.host ? lakeWaitText(h, waitedMs) : `waiting for the warehouse: ${holderWords(h)} holds it (${Math.round(waitedMs / 1000)} s so far)`;
}

function holderWords(h: LockHolder): string {
  if (h.runId) return `croft (${h.runId})`;
  return `${h.program ?? "another program"}${h.pid !== null ? ` (PID ${h.pid})` : ""}`;
}

/** Open the session: every command that writes starts with reconcile() (§5 "Crash recovery"). */
export async function openSession(ctx: Ctx, label: string): Promise<Session> {
  const project = ctx.project;
  const paths = project.paths;
  mkdirSync(paths.stateDir, { recursive: true });
  // runs.sqlite keeps its own clock, as croft confirm reads it: a token's 15 minutes are real minutes.
  const runs = RunsDb.open(paths.stateDir);
  const tty = ctx.isTTY.stdin && ctx.isTTY.stdout;
  let warehouse: DuckWarehouse | undefined;
  try {
    warehouse = openWarehouse({
      path: paths.database, mode: "read_write", timezone: project.timezone, root: project.root, stateDir: paths.stateDir, isTTY: tty,
      ...lakeOption(project, ctx.env),
      lookupHolder: (pid) => {
        const h = runs.getLockHolder();
        return h && h.pid === pid ? h : null;
      },
      onWait: (h, ms) => {
        runs.registerWaiter(label);
        ctx.render.progress(warehouseWaitText(h, ms));
      },
    });
    const rec = await reconcile({ db: runs, warehouse });
    for (const dir of rec.stagingDirs) rmSync(dir, { recursive: true, force: true });
    // A lake project: the entry a delete or restore starts from is the lake's, whichever machine wrote it.
    await fillMirror(project, () => ctx.env, { writes: true, warehouse, required: true });
    return { project, runs, warehouse, ask: tty && !ctx.json, token: dispatchOf(ctx)?.confirmToken, problems: rec.problems };
  } catch (e) {
    runs.close();
    await warehouse?.close();
    throw e;
  }
}

export async function closeSession(s: Session): Promise<void> {
  try {
    s.runs.unregisterWaiter();
  } catch {
    // The next reconcile tidies it.
  }
  s.runs.close();
  await s.warehouse.close();
}

/** The confirmation of a pending destructive command (exit 5): nothing was changed. `first` says what goes to the
 *  trash first (null: nothing); `then`, a consequence the person must hear before saying yes. */
export function confirmationProblem(c: Confirmation, message: string, first: string | null, then: string | null = null): Problem {
  return problem("CONFIRMATION_REQUIRED", {
    asset: c.impact.asset,
    message: `needs confirmation: ${message}`,
    hint: `${first ? `first ${first}; ` : ""}${then ? `then ${then}; ` : ""}ask the user, and only if they agree: croft confirm ${c.token} (valid 15 min)`,
    effect: "nothing was changed",
    fix: { kind: "manual", requiresHuman: true, description: `show the user this impact; only after an explicit yes: croft confirm ${c.token}` },
    details: { token: c.token, expiresAt: c.expiresAt, command: c.command, impact: c.impact },
  });
}

function changedSinceAsked(asked: HashedImpact, current: HashedImpact, command: string): CroftError {
  // The generation is hashed, never shown.
  const shown = shownImpact(asked);
  const now = shownImpact(current);
  const same = shown.rows === now.rows && shown.action === now.action;
  return new CroftError("CONFIRMATION_STALE", {
    asset: shown.asset,
    message: same
      ? `the impact changed while you were answering: ${now.asset} was written or replaced meanwhile`
      : `the impact changed while you were answering: now ${now.action} of ${now.asset}, ${plural(now.rows, "row")} (you said yes to ${plural(shown.rows, "row")})`,
    hint: `nothing was changed; run ${command} again to see the impact now`,
    effect: "nothing was changed",
    fix: { kind: "command", description: "see the impact now", command },
    details: { impact: now, previousImpact: shown },
  });
}

/** What the run record of a delete or restore says about its one step. */
export interface StepRecord {
  reason: string;
  behavior: string;
  rows: StepResult["rows"];
  trashed: { path: string; rows: number } | null;
  /** Lines for the step's log (croft logs <asset>). */
  lines: string[];
}

export interface CarryOut<T> {
  asset: string;
  /** The command a person runs again: shown in CONFIRMATION_STALE's fix. */
  command: string;
  /** runs.argv of the record: the command's own arguments. */
  argv: string[];
  /** The lock holder's action, for other processes that wait on the file. */
  action: string;
  /** The impact the person said yes to at the terminal; null with a token (consume() compares the stored one). */
  shown: HashedImpact | null;
  /** The impact now, under the asset's lease. */
  impact(): Promise<HashedImpact>;
  /** `lost` aborts if this command loses the lake (D215): every write of the action takes it. */
  act(runId: string, lost: AbortSignal | undefined): Promise<T>;
  record(value: T): StepRecord;
}

/**
 * Carry out a confirmed delete or restore, like one step of a run: a run record, the asset's lease (waiting as a
 * run waits), the impact again, the consent (the token spent, or the terminal's yes checked against the impact
 * now), then the action, and the step and its log. A failure fails the run record and is rethrown.
 */
export async function carryOut<T>(ctx: Ctx, s: Session, a: CarryOut<T>): Promise<{ value: T; runId: string }> {
  const started = Date.now();
  const stateDir = s.project.paths.stateDir;
  const run = s.runs.createRun({ trigger: s.token !== undefined ? "confirm" : "manual", human: true, argv: a.argv, timeZone: s.project.timezone });
  const runId = run.id;
  /** A lake on Postgres: held across the record of what is taken away and the change (D215). */
  let lake: Lease | null = null;
  try {
    lake = await s.warehouse.holdLease({ what: `croft ${a.argv[0]}`, runId });
    // What another machine wrote while this command asked or waited: the impact is computed from it.
    if (lake) await fillMirror(s.project, () => ctx.env, { writes: true, warehouse: s.warehouse, required: true });
    await acquire(s.runs, [a.asset], runId, {
      waitMs: s.ask ? MAINTAIN_WAITS.ttyMs : MAINTAIN_WAITS.offTtyMs,
      onWait: (busy) => ctx.render.progress(`waiting for ${a.asset}: run ${busy.map((b) => b.runId).join(", ")} holds it`),
    });
    s.runs.setRunProgress(runId, { asset: a.asset, phase: "write", rowsFetched: 0, requests: 0, elapsedMs: 0 });
    const impact = await a.impact();
    if (s.token !== undefined) await new Confirmations(s.runs).consume(s.token, () => impact);
    else if (!a.shown || impactHash(impact) !== impactHash(a.shown)) throw changedSinceAsked(a.shown ?? impact, impact, a.command);
    s.runs.setLockHolder({ runId, asset: a.asset, action: a.action });
    let value: T;
    try {
      value = await a.act(runId, lake?.signal);
    } finally {
      s.runs.clearLockHolder();
    }
    // Said yes at the terminal: a token issued earlier for the same command carries consent to this one action,
    // which is done (consume() does the same for a token).
    if (s.token === undefined) {
      try {
        new Confirmations(s.runs).supersede(a.command, null);
      } catch {
        // The action committed; a token left open still meets a changed impact (the generation).
      }
    }
    // It committed: from here on, bookkeeping trouble must not report the command as failed. A run left running
    // by a failure here is marked crashed by the next reconcile, which is all it would say.
    try {
      const rec = a.record(value);
      const log = openLog(stateDir, runId, a.asset, { redact: (t) => ctx.env.redact(t) });
      try {
        for (const line of rec.lines) log.write(line);
      } finally {
        log.close();
      }
      s.runs.startStep({ runId, asset: a.asset, attempt: 1, reason: rec.reason, logPath: logPath(stateDir, runId, a.asset) });
      const step: StepResult = {
        asset: a.asset, status: "ok", reason: rec.reason, behavior: rec.behavior, attempt: 1, maxAttempts: 1, rows: rec.rows,
        schemaChanges: [], checks: [], ...(rec.trashed ? { trashed: rec.trashed } : {}), logsCommand: `croft logs ${a.asset}`,
        durationMs: Date.now() - started,
      };
      s.runs.finishStep(runId, a.asset, 1, { status: "ok", reason: rec.reason, rows: { in: 0, added: rec.rows.added, updated: 0 } });
      s.runs.finishRun(runId, "succeeded", { data: { runId, status: "succeeded", steps: [step] }, problems: [], next: [], exit: 0, ok: true });
    } catch {
      // See above.
    }
    return { value, runId };
  } catch (e) {
    const p: Problem = e instanceof CroftError ? e.problem
      : problem("INTERNAL_ERROR", { message: String((e as Error)?.message ?? e), hint: "report this croft bug" });
    try {
      s.runs.finishRun(runId, "failed", { data: { runId, status: "failed", steps: [] }, problems: [{ ...p, runId }], next: [], exit: e instanceof CroftError ? e.exit : 1, ok: false });
    } catch {
      // The failure itself is what the person needs to see.
    }
    throw e;
  } finally {
    release(s.runs, runId);
    // The run, and the token it spent, for the other machines; while the lake is still held (D216).
    await syncHistory({ project: s.project, env: ctx.env, warehouse: s.warehouse, runs: s.runs });
    await lake?.release();
  }
}

/** The asset's catalog mirror entry as the warehouse has it now (after a delete --where or a restore). `prev`
 *  supplies what only the definition knows (behavior words, the cursor field). The change has committed: a mirror
 *  that cannot be read now keeps its old entry until the asset's next run, rather than fail the command. */
export async function refreshCatalog(s: Session, asset: string, runId: string, prev: CatalogAsset | null, env: Record<string, string | undefined>): Promise<void> {
  // A lake is no longer held by here, and a catalog that has gone silent answers nothing ever: DuckDB asks a connection it kept
  // `SELECT 1` with no limit of its own. So this read is ended as a stop ends one (db/warehouse.ts unlessUnanswered).
  const late = new AbortController();
  const ms = (env.CROFT_TEST_HARNESS === "1" ? Number(env.CROFT_TEST_CATALOG_READ_MS) : 0) || CATALOG_READ_MS;
  await testPause("committed", s.warehouse);
  const timer = setTimeout(() => late.abort(new CroftError("INTERRUPTED", { message: `the catalog entry of ${asset} was not read in time`, hint: "the next run of it reads it again" })), ms);
  try {
    const entry = await s.warehouse.read((sql) => readCatalogEntry(sql, baseFrom(prev, asset, runId)), { purpose: `catalog of ${asset}`, signal: late.signal });
    if (entry) putCatalog(s.runs, entry, "run");
    else s.runs.catalogDelete(asset);
  } catch {
    // See above.
  } finally {
    clearTimeout(timer);
  }
}

/** How long a delete or a restore that has committed waits for the lake to tell it about the table. */
const CATALOG_READ_MS = 30_000;

/** The read copy (readCopy: true) after a write, as the runner refreshes it; never fails the command. */
export async function afterWrite(project: Project): Promise<void> {
  try {
    await refreshReadCopy(project.root);
  } catch {
    // The command's result stands.
  }
}

// ---------------------------------------------------------------------------------------------------------
// croft delete

const USAGE = `croft delete <asset> [--where "<expr>"] [--no-undo]`;

/** `croft delete --json`'s data. */
export interface DeleteData {
  asset: string;
  /** The predicate, as given; null for the whole table. */
  where: string | null;
  /** deleted: done. needs_confirmation: a token was issued (exit 5), nothing changed. declined: the person said no
   *  at the terminal. nothing_matched: --where matches no rows, so there was nothing to do. */
  status: "deleted" | "needs_confirmation" | "declined" | "nothing_matched";
  /** The rows deleted, or that would be. */
  rows: number;
  rowsBefore: number;
  rowsAfter: number;
  /** Every asset that has read it (they go stale, or have no input until it is built again). */
  downstream: string[];
  /** --where: the incremental TS transforms among them that keep what they made from the deleted rows until
   *  `croft run <t> --rebuild` (a plain run processes new input rows only). */
  rebuild: string[];
  /** The kind croft recorded for it; null for a table croft has no record of. */
  kind: AssetKind | null;
  /** A whole-table delete holds the asset from the scheduler (true once deleted, and in the impact before): only
   *  `croft run <asset>` by hand builds it again. */
  held: boolean;
  /** Where the rows went. */
  trashed: { path: string; rows: number } | null;
  /** --no-undo: no copy is kept; `versions` in the trash are removed with the rows (or would be). */
  keptNoCopy?: { versions: number };
  /** The run record of a delete that ran. */
  runId: string | null;
}

/** The command `croft confirm` runs again. */
export function deleteCommand(asset: string, where: string | null, noUndo = false): string {
  return ["croft", "delete", asset, ...(where !== null ? ["--where", where] : []), ...(noUndo ? ["--no-undo"] : [])].map(shellQuote).join(" ");
}

function deleteAction(where: string | null): string {
  return where === null ? "delete the whole table" : `delete the rows where ${where}`;
}

function toImpact(project: Project, i: DeleteImpact, at: Date): HashedImpact {
  const kept = i.versions === undefined
    ? { trashPath: plannedTrashPath(project.paths.stateDir, i.asset, { at, lake: !!project.config.lake }) } : { versions: i.versions };
  return {
    asset: i.asset, action: `${deleteAction(i.where)}${i.versions === undefined ? "" : ", keeping no copy"}`, rows: i.rows, ...kept,
    downstream: i.downstream, generation: i.generation,
  };
}

/** "then" as lines: the first after `then:`, the others under it. */
function thenLines(then: string | readonly string[] | null, indent: string): string[] {
  const list = then === null ? [] : typeof then === "string" ? [then] : [...then];
  return list.map((line, n) => (n === 0 ? `${indent}then:  ${line}` : `${indent}       ${line}`));
}

/** The pending confirmation as §4.2 prints it: the impact, the trash first, what follows, and the confirm line. */
export function confirmationText(c: Confirmation | undefined, head: string, first: string | null, then: string | readonly string[] | null): string {
  return [
    `needs confirmation: ${head}`, ...(first ? [`  first: ${first}`] : []), ...thenLines(then, "  "),
    ...(c ? [`  ask the user; if they agree: croft confirm ${c.token}    (valid 15 min)`] : []),
  ].join("\n");
}

/** The y/N question on a terminal: the impact, the trash first and what follows. */
export function questionText(head: string, first: string | null, then: string | readonly string[] | null): string {
  return [head, ...(first ? [`  first: ${first}`] : []), ...thenLines(then, "  "), "Proceed? [y/N] "].join("\n");
}

/** What a whole-table delete means for the scheduler, in words (R41-06): the asset is held until a run by hand. */
function heldText(asset: string, kind: AssetKind | null): string {
  const how = kind === "ingest" ? ", fetching its whole history from the source" : kind === "ts" ? ", processing every input row again" : "";
  return `the scheduler leaves ${asset} alone from now on: only croft run ${asset}, by hand, builds it again${how}`;
}

/** What --where means for the incremental TS transforms that read the rows (rebuildReaders). */
function keepsText(rebuild: readonly string[]): string {
  const one = rebuild.length === 1;
  return `${names(rebuild)} ${one ? "keeps" : "keep"} what ${one ? "it" : "they"} made from the deleted rows: ${rebuildCommands(rebuild)} ${one ? "redoes it (it asks" : "redo it (they ask"} first)`;
}

/** What a delete that keeps no copy says before it is agreed to. It promises no erasure (D222). */
function noCopyLines(asset: string, versions: number, lake: boolean): string[] {
  const older = versions ? `, and the ${plural(versions, "version")} of ${asset} already in the trash ${versions === 1 ? "is" : "are"} removed with them and cannot be restored either` : "";
  // A lake's other machines may still hold trash files from before it, which this does not remove.
  const gone = lake ? `no copy is kept of the rows${older}; a trash file another machine still keeps is not removed, and could bring rows back`
    : `no copy is kept: croft restore cannot bring the rows back${older}`;
  return [
    gone,
    `it is not erasure: ${lake ? "the lake's earlier snapshots still hold the rows (croft docs trash), as do backups made before" : "backups made before still hold the rows"}`,
  ];
}

/** The impact in words: the headline, then "first" (the trash; null when no copy is kept) and "then" (downstream; the
 *  scheduler), and `warn`, what a delete without a copy says ahead of those. */
function impactLines(i: DeleteImpact, rebuild: readonly string[], lake = false): { head: string; first: string | null; warn: string[]; then: string[]; held: string | null } {
  const noCopy = i.versions !== undefined;
  const head = (i.where === null
    ? `delete ${i.asset}, the whole table: ${plural(i.rows, "row")}`
    : `delete ${plural(i.rows, "row")} of ${i.asset} (of ${formatCount(i.rowsBefore)}) where ${i.where}`) + (noCopy ? ", keeping no copy" : "");
  const first = noCopy ? null : `the ${plural(i.rows, "row")} go to the trash (croft restore ${i.asset} brings them back)`;
  const warn = noCopy ? noCopyLines(i.asset, i.versions!, lake) : [];
  const then: string[] = [];
  const held = i.where === null ? heldText(i.asset, i.kind) : null;
  if (i.where === null) {
    if (i.downstream.length) then.push(`${names(i.downstream)} read it: they keep their tables, and croft run skips them until ${i.asset} is built again`);
    then.push(held!);
  } else {
    const stale = i.downstream.filter((d) => !rebuild.includes(d));
    if (stale.length) then.push(`${names(stale)} go stale: the next croft run rebuilds them`);
    if (rebuild.length) then.push(keepsText(rebuild));
  }
  return { head, first, warn, then, held };
}

function question(i: DeleteImpact, rebuild: readonly string[], lake: boolean): string {
  const { head, first, warn, then } = impactLines(i, rebuild, lake);
  return questionText(head, first, [...warn, ...then]);
}

function data(i: DeleteImpact, status: DeleteData["status"], rebuild: string[],
  o: { rowsAfter?: number; trashed?: DeleteData["trashed"]; runId?: string } = {}): DeleteData {
  return {
    asset: i.asset, where: i.where, status, rows: i.rows, rowsBefore: i.rowsBefore, rowsAfter: o.rowsAfter ?? i.rowsBefore,
    downstream: i.downstream, rebuild, kind: i.kind, held: i.where === null && status !== "declined", trashed: o.trashed ?? null, runId: o.runId ?? null,
    ...(i.versions !== undefined ? { keptNoCopy: { versions: i.versions } } : {}),
  };
}

export const del: CommandImpl<DeleteData> = {
  async run(ctx): Promise<CommandResult<DeleteData>> {
    const asset = exactAsset("delete", ctx.positionals[0], USAGE);
    // A croft rename that did not finish names it: the rename finishes first (project/rename.ts, R41-05).
    const renaming = unfinishedRename(ctx.project.paths.stateDir, asset);
    if (renaming) throw renaming;
    const raw = ctx.values.where;
    const where = typeof raw === "string" ? raw.trim() : null;
    if (where === "") {
      throw new CroftError("USAGE_ERROR", {
        asset, message: "--where is empty", hint: `--where takes one SQL condition over ${asset}'s columns: --where "created_at < '2024-01-01'"`,
        fix: { kind: "command", description: `see ${asset}'s columns`, command: `croft describe ${asset}` },
      });
    }
    const project = ctx.project;
    if (!warehouseExists(project)) {
      throw new CroftError("UNKNOWN_TABLE", {
        asset, message: `there is no table named ${asset}: the warehouse has no tables yet`, hint: "croft status lists the assets; nothing was changed",
        effect: "nothing was changed", fix: { kind: "command", description: "list the assets", command: "croft status" },
      });
    }
    const noUndo = ctx.values["no-undo"] === true;
    const command = deleteCommand(asset, where, noUndo);
    const s = await openSession(ctx, `croft delete ${asset}`);
    let wrote = false;
    try {
      const problems = [...s.problems];
      let shown: HashedImpact | null = null;
      // The readers a plain run does not redo (--where only: a whole table's readers wait for it to be built again).
      let rebuild: string[] | null = null;
      const rebuildOf = async (downstream: readonly string[]) => (rebuild ??= where === null ? [] : await rebuildReaders(project, asset, downstream));
      if (s.token === undefined) {
        // Nothing is locked for the question: the impact is counted again under the lease, after the yes.
        const i = await deleteImpact(s.warehouse, asset, where, { noUndo });
        if (where !== null && i.rows === 0) return { data: data(i, "nothing_matched", []), problems, next: [] };
        const impact = toImpact(project, i, ctx.now());
        const readers = await rebuildOf(i.downstream);
        if (!s.ask) {
          const c = new Confirmations(s.runs).create({ command, impact });
          await syncHistory({ project, env: ctx.env, warehouse: s.warehouse, runs: s.runs });
          const { head, first, warn, held } = impactLines(i, readers, !!project.config.lake);
          problems.push(confirmationProblem(c, head, first, [...warn, ...(held ? [held] : [])].join("; ") || null));
          return { data: data(i, "needs_confirmation", readers), problems, next: [], confirmation: c };
        }
        if (!(await prompter.ask(question(i, readers, !!project.config.lake)))) return { data: data(i, "declined", readers), problems, next: [], ok: false, exit: 1 };
        shown = impact;
      }
      const prev = getCatalog(s.runs, asset);
      // What the person agreed to (the impact counted under the lease, which the consent was checked against).
      let agreed: DeleteImpact | undefined;
      // A whole-table delete: the code hash the scheduler was allowed to run, cleared before the table goes.
      let approved: string | null = null;
      const { value: r, runId } = await carryOut<DeleteResult>(ctx, s, {
        asset, command, action: "delete", shown,
        argv: ["delete", ...ctx.argv.filter((a) => a !== "--json")],
        impact: async () => {
          agreed = await deleteImpact(s.warehouse, asset, where, { noUndo });
          return toImpact(project, agreed, ctx.now());
        },
        act: async (id, signal) => {
          const o = {
            runId: id, now: ctx.now(), ...(noUndo ? { noUndo } : {}), ...(signal ? { signal } : {}), ...(ctx.processEnv.CROFT_FAULT ? { fault: ctx.processEnv.CROFT_FAULT } : {}),
            ...(agreed ? { expectRows: agreed.rows, expectGeneration: agreed.generation } : {}),
          };
          if (where !== null) return deleteWhere(s.warehouse, asset, where, o);
          // Held first: no scheduled fire may build the asset again from scratch once its table is gone. A delete that
          // fails gives the approval back; a crash leaves the asset held, which only asks for a run by hand.
          approved = s.runs.approvedCode(asset);
          if (approved !== null) s.runs.putScheduleState(asset, { approvedCodeHash: null });
          try {
            // A lake writes these with the version, in the delete's own transaction.
            const note = { ...(prev ? { catalog: prev } : {}), ...(approved !== null ? { approvedCodeHash: approved } : {}) };
            return await deleteTable(s.warehouse, asset, { ...o, note });
          } catch (e) {
            if (approved !== null) s.runs.putScheduleState(asset, { approvedCodeHash: approved });
            throw e;
          }
        },
        record: (x) => ({
          reason: x.where === null ? "deleted" : "deleted rows",
          behavior: `delete: ${x.where === null ? "the whole table" : `the rows where ${x.where}`} ${x.trashed ? "went to the trash" : "deleted, keeping no copy"}`,
          rows: { in: 0, added: 0, updated: 0, unchanged: x.rowsAfter, deleted: x.rows, total: x.rowsAfter },
          trashed: x.trashed ? { path: x.trashed.path, rows: x.trashed.rows } : null,
          lines: [
            `${ctx.now().toISOString()} ${command}`,
            x.where === null ? `deleted ${x.asset}, the whole table (${plural(x.rows, "row")}), and its state` : `deleted ${plural(x.rows, "row")} of ${x.asset} where ${x.where}; ${plural(x.rowsAfter, "row")} left`,
            x.trashed ? `trash: ${x.trashed.path}` : `no copy kept; versions removed from the trash: ${x.versions}`,
            ...(x.downstream.length ? [`read by: ${names(x.downstream)}`] : []),
          ],
        }),
      });
      wrote = true;
      if (r.where === null) {
        // The asset is never built now; its entry, and the code the scheduler was allowed to run, stay with the
        // trashed version, for a restore.
        if (r.trashed && (prev || approved !== null)) annotateVersion(r.trashed.path, { ...(prev ? { catalog: prev } : {}), ...(approved !== null ? { approvedCodeHash: approved } : {}) });
        s.runs.catalogDelete(asset);
      } else {
        await refreshCatalog(s, asset, runId, prev, ctx.processEnv);
      }
      problems.push(...r.problems);
      const readers = await rebuildOf(r.downstream);
      const next: Next[] = r.downstream.length ? [{ command: "croft status", reason: `see ${names(r.downstream)}, which read ${asset}` }] : [];
      const trashed = r.trashed ? { path: r.trashed.path, rows: r.trashed.rows } : null;
      return { data: data(r, "deleted", readers, { rowsAfter: r.rowsAfter, trashed, runId }), problems, next };
    } finally {
      await closeSession(s);
      if (wrote) await afterWrite(project);
    }
  },
  human(result, ctx) {
    const d = result.data;
    const project = ctx.project;
    const i: DeleteImpact = {
      asset: d.asset, rows: d.rows, rowsBefore: d.rowsBefore, where: d.where, downstream: d.downstream, kind: d.kind, generation: null,
      ...(d.keptNoCopy ? { versions: d.keptNoCopy.versions } : {}),
    };
    const { head, first, warn, then } = impactLines(i, d.rebuild, !!project.config.lake);
    switch (d.status) {
      case "needs_confirmation":
        return confirmationText(result.confirmation, head, first, [...warn, ...then]);
      case "declined":
        return `not deleted: ${head} was not confirmed; nothing was changed`;
      case "nothing_matched":
        return `nothing to delete: --where ${d.where} matches none of the ${plural(d.rowsBefore, "row")} of ${d.asset}; nothing was changed`;
      case "deleted": {
        const what = d.where === null ? `deleted the whole table (${plural(d.rows, "row")})` : `deleted ${plural(d.rows, "row")} where ${d.where}; ${plural(d.rowsAfter, "row")} left`;
        const lines = [`ok    ${d.asset}   ${what}`];
        const removed = d.keptNoCopy?.versions;
        if (removed !== undefined) {
          lines.push(`      no copy was kept${removed ? `, and ${plural(removed, "version")} of ${d.asset} ${removed === 1 ? "was" : "were"} removed from the trash` : ""}`);
        }
        if (d.trashed) lines.push(`      in the trash: ${shownPath(project, d.trashed.path)} (croft restore ${d.asset} brings ${d.where === null ? "it" : "them"} back)`);
        for (const line of then) lines.push(`      ${line}`);
        return lines.join("\n");
      }
    }
  },
};
