// A lake's history (DESIGN.md D216): what a machine's runs.sqlite holds that the next machine needs, kept in the lake and
// read back into runs.sqlite with the rest of the mirror (history/lake-mirror.ts). One row per run, written when it ends,
// with its steps, the last lines of each failed step's log and what it asked of hosts with a budget; the confirmation
// tokens; and the clock of the lake's maintenance, a row of _croft.meta. The commands keep reading runs.sqlite.
//
// The rows stay in the catalog: an insert has one row, which DuckLake inlines, and the maintenance flushes the assets'
// tables only. A row is replaced by its id, so sending one twice leaves one.
import { CroftError } from "../core/errors.ts";
import type { LockHolder } from "../core/types.ts";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bookkeepingOf, inliningLimit, inLake, stateObjects } from "../db/bookkeeping.ts";
import { isCommitTag, TX_VARIABLE } from "../db/lake.ts";
import { METADATA_ALIAS } from "../db/lake-alias.ts";
import { LAKE_ALIAS } from "../db/modes.ts";
import { believable, CLOCK_SKEW_MS, isAhead, mergeClock, readState, sharedClock, type SharedClock, writeState } from "../db/lake-maintenance-state.ts";
import { ensureState, hasState } from "../db/state.ts";
import type { DeadHolder } from "../db/lake-lease.ts";
import type { DuckWarehouse } from "../db/warehouse.ts";
import type { Sql } from "../core/types.ts";
import type { ProjectEnv } from "../project/env.ts";
import type { Project } from "../project/root.ts";
import { recordAlive } from "../core/proc.ts";
import { testPause } from "../db/test-pause.ts";
import { AFTER_LOG_FILE } from "../run/after.ts";
import { redactValue } from "../run/redact.ts";
import { Confirmations, type StoredConfirmation } from "../safety/confirm.ts";
import { mapStrings, scrubRecord, scrubText, staysHere } from "./lake-scrub.ts";
import { sayUnsent } from "./lake-unsent.ts";
import { AFTER_PENDING_RECORD, logDir, logPath, readChildRecord, readRunRecord, tail } from "./logs.ts";
import { FAILED_STATUSES, isRunId, type RunRecord, RunsDb, type StepRecord } from "./runs-db.ts";

/** The lake's tables of history, which the first send makes. */
const TABLES = {
  history: "run_id VARCHAR, rev VARCHAR, job VARCHAR, ended_at TIMESTAMPTZ, record VARCHAR",
  confirmations: "token VARCHAR, command VARCHAR, impact VARCHAR, impact_hash VARCHAR, created_at VARCHAR, expires_at VARCHAR, used_at VARCHAR",
};
/** The row of _croft.meta that holds the maintenance clock. */
const CLOCK_KEY = "maintenance.clock";
/** Settings of runs.sqlite: how far its copy of the history reaches (Seen), and the maintenance clock it last gave the lake. */
export const SEEN_SETTING = "lake_history";
const CLOCK_SENT_SETTING = "lake_clock_sent";
/** The runs the lake would not take, by id, with when and why. */
const REFUSED_SETTING = "lake_refused";
/** A run's record is kept this long, and the newest of each job however old (the maintenance pass prunes). */
export const KEEP_HISTORY = { days: 90, runs: 20 };
/** What travels of a failed step's log. */
export const LOG_TAIL = { lines: 200, bytes: 64 * 1024 };
/** How long a send waits while another machine holds the lake: asking to delete must not wait out that machine's run. */
const SEND_WAIT_MS = 5_000;
const DAY_MS = 86_400_000;
/** The key of the after command's log among a record's logs; no asset name starts with "_". */
const AFTER = "_after";

/** A run as the lake keeps it. */
export interface LakeRun {
  run: RunRecord;
  steps: StepRecord[];
  /** The last lines of the logs that travel, by asset. */
  logs: Record<string, string[]>;
  requests: [host: string, minute: string, n: number][];
}

export interface LakeHistory {
  runs: { rev: string; record: LakeRun }[];
  confirmations: StoredConfirmation[];
  clock: SharedClock | null;
  /** How far the lake's clock is ahead of this machine's (skewOf). The times above are the lake's. */
  skewMs?: number;
  seen?: Seen;
}

/**
 * Up to which snapshot of which lake runs.sqlite has the history, so that nothing reads it again while the lake stands
 * there: a command's own records are all that it adds. `unread`: the lake holds something this machine has not taken in,
 * whatever the snapshot says.
 *
 * A catalog restored from a backup, or made again, can reach a number again, so the number is not enough: `stamp` is the
 * snapshot itself (stampOf), and `table` the database and the table DuckLake keeps its snapshots in, as of the last read
 * ("" for a lake with no server).
 */
export interface Seen { lake: string; snapshot: number; stamp: string; table: string; unread?: boolean }

// ---- One clock --------------------------------------------------------------------------------------------------------
// The times a lake holds that another machine goes by (requests to budgets, tokens' ends, the maintenance's stamps) are
// its Postgres's, whatever the clock of the machine that wrote them: written moved by how far that machine's is off,
// and read moved back by how far the reader's is. A lake with no server is one machine's folder.

/** This machine's own clock. Not CROFT_NOW, which says what time a command takes it to be, not that the clock is wrong. */
export function machineClock(env: ProjectEnv): number {
  const wrong = env.lookup("CROFT_TEST_HARNESS")?.value === "1" ? Number(env.lookup("CROFT_TEST_CLOCK_SKEW_MS")?.value ?? 0) : 0;
  return Date.now() + wrong;
}

/** The lake's Postgres's time, and how far it is from this machine's, to the minute: nothing within what two clocks
 *  differ by. The machine's may be given from both sides of the question, and the nearer one counts: a machine that
 *  slept while it was asked is not thereby wrong. */
function skewOf(nowMs: number, before: number, after = before): { nowMs: number; skewMs: number } {
  const off = [nowMs - before, nowMs - after].reduce((x, y) => (Math.abs(x) <= Math.abs(y) ? x : y));
  return { nowMs, skewMs: Math.abs(off) > CLOCK_SKEW_MS ? Math.round(off / 60_000) * 60_000 : 0 };
}

/** Asked of the lake, where no lease of this command told it (Lease.dbAheadMs). */
async function lakeClock(sql: Sql, machine: () => number): Promise<{ nowMs: number; skewMs: number }> {
  const before = machine();
  const [row] = await sql.all<{ ms: number | bigint }>(`SELECT * FROM postgres_query('${METADATA_ALIAS}', 'SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS ms')`);
  return skewOf(Number(row!.ms), before, machine());
}

/** The snapshot the lake stands at, which the transaction knows already: no question of the catalog. */
async function snapshotOf(sql: Sql): Promise<number> {
  const [row] = await sql.all<{ id: number | bigint }>(`SELECT id FROM ducklake_current_snapshot('${LAKE_ALIAS}')`);
  return Number(row!.id);
}

/**
 * What tells a snapshot from another of the same number: the tag its commit carried, which every croft write has and no
 * two share, so that a command knows its own commit without asking; where a commit has no such tag, its time. One round
 * trip to a Postgres catalog for the tag.
 */
async function stampOf(sql: Sql, snapshot: number, postgres: boolean): Promise<string> {
  const ask = async (column: string, from: string): Promise<string> => {
    const [row] = await sql.all<{ v: string | null }>(`SELECT ${column}::VARCHAR AS v FROM ${from} WHERE snapshot_id = ${snapshot}`);
    return row?.v ?? "";
  };
  const [tags, times] = postgres
    ? [`${METADATA_ALIAS}.public.ducklake_snapshot_changes`, `${METADATA_ALIAS}.public.ducklake_snapshot`]
    : [`ducklake_snapshots('${LAKE_ALIAS}')`, `ducklake_snapshots('${LAKE_ALIAS}')`];
  const tag = await ask("commit_message", tags);
  return isCommitTag(tag) ? tag : ask("epoch(snapshot_time)", times);
}

/** Which database and which table hold a Postgres catalog's snapshots (history/lake-mark.ts keeps the same two). */
async function tableOf(sql: Sql): Promise<string> {
  const [row] = await sql.all<{ id: string }>(`SELECT * FROM postgres_query('${METADATA_ALIAS}',
    'SELECT concat((SELECT oid FROM pg_database WHERE datname = current_database()), ''.'', ''public.ducklake_snapshot''::regclass::oid) AS id')`);
  return row!.id;
}

const moved = <T extends string | null>(at: T, ms: number): T => (at === null || !ms ? at : new Date(Date.parse(at) + ms).toISOString() as T);
/** Requests are counted by the minute: `YYYY-MM-DDTHH:MM`. */
const movedRequests = (requests: LakeRun["requests"], ms: number): LakeRun["requests"] =>
  (ms ? requests.map(([host, at, n]) => [host, moved(`${at}:00.000Z`, ms).slice(0, 16), n]) : requests);
const movedToken = (t: StoredConfirmation, ms: number): StoredConfirmation =>
  ({ ...t, created_at: moved(t.created_at, ms), expires_at: moved(t.expires_at, ms), used_at: moved(t.used_at, ms) });
const movedClock = (c: SharedClock, ms: number): SharedClock => (ms ? {
  baselineAt: moved(c.baselineAt, ms), lastAttemptAt: moved(c.lastAttemptAt, ms), lastOkAt: moved(c.lastOkAt, ms),
  last: c.last && { ...c.last, startedAt: moved(c.last.startedAt, ms) }, lastError: c.lastError && { ...c.lastError, at: moved(c.lastError.at, ms) },
} : c);

// ---- To the lake ------------------------------------------------------------------------------------------------------

export interface SendOptions {
  project: Project;
  env: ProjectEnv;
  /** A warehouse that may write the lake. */
  warehouse: DuckWarehouse;
  runs: RunsDb;
  /** A run about to be marked ended: sent as it will stand, so that whoever sees it ended finds it in the lake. */
  ending?: { runId: string; status: RunRecord["status"]; summary: unknown };
  /** The maintenance clock changed here. */
  clock?: boolean;
  now?: Date;
  /** How long to wait while another machine holds the lake. */
  waitMs?: number;
  /** Ends that wait; what was not sent is sent by the next command. */
  signal?: AbortSignal;
  /** Called once, when the wait has gone on for a while, with who holds the lake. */
  onWait?: (holder: LockHolder) => void;
  /** The caller has held the lake since it last read the history: everything committed meanwhile is its own. */
  heldSinceRead?: boolean;
}

/**
 * Write into the lake what it does not have of this machine's history, and the runs of holders of the lake that ended
 * without recording them, as crashed. Returns what marks it sent, to call once runs.sqlite says what was sent. Nothing
 * here fails a command: what could not be sent is sent by the next one.
 */
export async function sendHistory(o: SendOptions): Promise<() => void> {
  const nothing = () => {};
  if (!o.project.config.lake) return nothing;
  try {
    const confirmations = new Confirmations(o.runs);
    const tokens = shared(confirmations, o.env);
    const ending = o.ending ? o.runs.getRun(o.ending.runId) : null;
    const unsent = o.runs.unsentRuns();
    const waiting = refusedToday(o.runs, unsent);
    const ended = [...unsent.filter((r) => !waiting.has(r.id)), ...(ending && o.ending ? [{ ...ending, status: o.ending.status, summary: o.ending.summary, finishedAt: (o.now ?? o.runs.now()).toISOString() }] : [])];
    if (!ended.length && !tokens.length && !o.clock) {
      sayRefused(waiting);
      return nothing;
    }
    // What cannot even be made into a record is left behind like one the lake refuses.
    const refused: { id: string; why: unknown }[] = [];
    const records: Sending["records"] = [];
    for (const run of ended) {
      try {
        records.push({ rev: randomUUID(), record: recordOf(o, run) });
      } catch (e) {
        refused.push({ id: run.id, why: e });
      }
    }
    const sent: Sending = { records: [], dead: [], tokens: [], clock: false };
    const unmade = refused.length;
    await testPause("send", o.warehouse);
    try {
      await put(o, { records, tokens }, sent, refused);
    } catch (e) {
      if (refused.length) sayUnsent(reason(o.env, refused[0]!.why), refused.map((r) => r.id));
      throw e;
    }
    // A record the lake refused while it took others waits a day for its next try. Where it took none, the fault may
    // as well be the lake's, so nothing is put off.
    const at = o.runs.now().toISOString();
    const wait = sent.records.length ? refused : refused.slice(0, unmade);
    const kept = new Map([...waiting, ...wait.map((r) => [r.id, { at, why: reason(o.env, r.why) }] as const)]);
    if (kept.size || o.runs.getSetting(REFUSED_SETTING)) o.runs.setSetting(REFUSED_SETTING, Object.fromEntries(kept));
    sayRefused(kept, refused.map((r) => ({ id: r.id, why: reason(o.env, r.why) })));
    return () => {
      try {
        for (const r of sent.records) o.runs.markSent(r.record.run.id, r.rev);
        confirmations.markSent(sent.tokens);
      } catch {
        // Sent again next time, which leaves the lake as it is.
      }
    };
  } catch (e) {
    // Waiting out another machine, or stopped: sent by the next command, and nothing is wrong.
    const code = ours(e)?.code;
    if (code !== "DB_BUSY" && code !== "INTERRUPTED") sayUnsent(reason(o.env, e));
    return nothing;
  }
}

/**
 * What the send did to how far runs.sqlite's copy reaches: its own commit is the one after `base`, and adds only what is
 * here. `was`: the stamp of `base`, asked where the lake was not held since it was read, and the copy then reaches past
 * the commit only where it reached that very snapshot (a catalog put back in between has another of its number).
 */
function note(runs: RunsDb, lake: string, sent: { base: number; was: string | null; unread: boolean; tag: string }, wrote: boolean): void {
  const seen = runs.getSetting<Seen>(SEEN_SETTING);
  if (seen?.lake !== lake) return;
  if (sent.unread) runs.setSetting(SEEN_SETTING, { ...seen, unread: true });
  else if (wrote && (sent.was === null || (seen.snapshot === sent.base && seen.stamp === sent.was))) runs.setSetting(SEEN_SETTING, { ...seen, snapshot: sent.base + 1, stamp: sent.tag });
}

/** A record the lake would not take is tried again after this long: each try costs a write of its own. */
const RETRY_REFUSED_MS = DAY_MS;

interface Refused { at: string; why: string }

/** Of the runs not sent, those the lake refused less than a day ago. */
function refusedToday(runs: RunsDb, unsent: readonly { id: string }[]): Map<string, Refused> {
  const all = runs.getSetting<Record<string, Refused>>(REFUSED_SETTING) ?? {};
  const now = runs.now().getTime();
  return new Map(unsent.flatMap(({ id }) => {
    const was = all[id];
    const age = was ? now - Date.parse(was.at) : -1;
    return was && age >= 0 && age < RETRY_REFUSED_MS ? [[id, was] as const] : [];
  }));
}

/** One warning for every record that stays behind: those waiting for tomorrow, and `now`, refused just now. */
function sayRefused(waiting: ReadonlyMap<string, Refused>, now: readonly { id: string; why: string }[] = []): void {
  const all = new Map([...[...waiting].map(([id, r]) => [id, r.why] as const), ...now.map((r) => [r.id, r.why] as const)]);
  if (all.size) sayUnsent(all.values().next().value!, [...all.keys()]);
}

const ours = (e: unknown): CroftError | null => (e instanceof CroftError ? e : null);

/** Why, in one line, with what a lake's readers may not see taken out. */
const reason = (env: ProjectEnv, e: unknown): string =>
  scrubText(env.redact(ours(e)?.problem.message ?? String((e as { message?: unknown } | null)?.message ?? e))).split("\n")[0]!.slice(0, 300);

interface Sending {
  records: { rev: string; record: LakeRun }[];
  dead: DeadHolder[];
  tokens: StoredConfirmation[];
  clock: boolean;
}

/** A failure that says nothing of what was being written: the lake is away, held or lost, or the command was stopped. */
function lakeGone(e: unknown): boolean {
  const err = ours(e);
  return err !== null && (err.problem.retryable === true || err.code === "DB_BUSY" || err.code === "INTERRUPTED" || err.code === "LAKE_LEASE_LOST" || err.code === "LAKE_COMMIT_UNCERTAIN");
}

/**
 * One write for all of it. Where the lake takes writes and will not take this one, each part is written by itself, so
 * that one record it refuses (`refused`) keeps back nothing else. What was written is added to `sent`.
 */
async function put(o: SendOptions, what: Pick<Sending, "records" | "tokens">, sent: Sending, refused: { id: string; why: unknown }[]): Promise<void> {
  const stop = o.signal ? { signal: o.signal } : {};
  const lease = await o.warehouse.holdLease({ what: "a write", waitMs: o.waitMs ?? SEND_WAIT_MS, ...stop, ...(o.onWait ? { onWait: o.onWait } : {}) });
  try {
    const dead = lease ? (await lease.dead()).filter((d) => isRunId(d.runId)) : [];
    const postgres = o.project.config.lake!.kind === "postgres";
    const write = (part: Sending) => o.warehouse.write("record the history", async (tx) => {
      const base = await snapshotOf(tx);
      // A caller that held the lake since it read lacks nothing: the commit goes through only where the lease held (D215). The
      // stamp says something only where records or tokens are sent and the copy's mark is this lake's, at this number (note):
      // nowhere else is it asked for, and what is noted then matches nothing.
      const seen = o.runs.getSetting<Seen>(SEEN_SETTING);
      const compared = what.records.length + what.tokens.length > 0 && seen?.lake === o.project.databaseLabel && seen.snapshot === base;
      const was = o.heldSinceRead === true && lease !== null ? null : compared ? await stampOf(tx, base, postgres) : "";
      const [{ tag } = { tag: "" }] = await tx.all<{ tag: string }>(`SELECT getvariable('${TX_VARIABLE}') AS tag`);
      await ensureHistory(tx);
      const clock = !postgres ? null : lease ? skewOf(Date.now() + lease.dbAheadMs, machineClock(o.env)) : await lakeClock(tx, () => machineClock(o.env));
      const skew = clock?.skewMs ?? 0;
      const kept = await putRuns(tx, part.records.map((r) => ({ rev: r.rev, record: { ...r.record, requests: movedRequests(r.record.requests, skew) } })));
      await putRuns(tx, part.dead.map((d) => ({ rev: randomUUID(), record: unrecorded(d, o.runs.now()) })), { onlyNew: true });
      const spent = await putConfirmations(tx, part.tokens.map((t) => movedToken(t, skew)), notAhead(o.runs.now(), clock && new Date(clock.nowMs)));
      const theirClock = part.clock ? await putClock(tx, o.runs, o.project.databaseLabel, o.env, o.now ?? o.runs.now(), clock) : null;
      // Whether the lake now holds something of another machine's that this one has not taken in.
      return { base, was, tag, unread: kept > 0 || part.dead.length > 0 || spent || theirClock?.unread === true, clock: theirClock?.key ?? null };
    }, { runId: o.ending?.runId ?? "", unrecorded: true, ...stop });
    const took = (part: Sending, done: { clock: string | null }) => {
      if (done.clock !== null) o.runs.setSetting(CLOCK_SENT_SETTING, done.clock);
      sent.records.push(...part.records);
      sent.dead.push(...part.dead);
      sent.tokens.push(...part.tokens);
    };
    const all: Sending = { records: what.records, dead, tokens: what.tokens, clock: true };
    try {
      const done = await write(all);
      took(all, done);
      note(o.runs, o.project.databaseLabel, done, what.records.length + what.tokens.length > 0);
    } catch (first) {
      if (lakeGone(first)) throw first;
      const none: Sending = { records: [], dead: [], tokens: [], clock: false };
      let wrote = false;
      let other: unknown;
      for (const part of [{ ...none, dead }, { ...none, tokens: what.tokens }, { ...none, clock: true },
        ...what.records.map((r) => ({ ...none, records: [r] }))]) {
        if (!part.records.length && !part.dead.length && !part.tokens.length && !part.clock) continue;
        try {
          took(part, await write(part));
          wrote = true;
        } catch (e) {
          if (lakeGone(e)) throw e;
          if (part.records.length) refused.push({ id: part.records[0]!.record.run.id, why: e });
          else other = e;
        }
      }
      // Nothing at all went in: the fault is the lake's, not a record's.
      if (!wrote) {
        refused.length = 0;
        throw first;
      }
      // Several commits: the next read takes everything in again, rather than count them.
      note(o.runs, o.project.databaseLabel, { base: 0, was: null, tag: "", unread: true }, false);
      if (other !== undefined) sayUnsent(reason(o.env, other));
    }
    if (dead.length && sent.dead.length === dead.length) await lease!.buried();
  } finally {
    await lease?.release();
  }
}

/** sendHistory, marked sent at once: for what runs.sqlite already says. */
export async function syncHistory(o: Omit<SendOptions, "ending">): Promise<void> {
  (await sendHistory(o))();
}

/** syncHistory for a command that has no warehouse open: one is opened only when there is something to send. */
export async function syncProject(project: Project, env: ProjectEnv,
  o: { runId?: string; waitMs?: number; signal?: AbortSignal; onWait?: (holder: LockHolder) => void } = {}): Promise<boolean> {
  if (!project.config.lake) return true;
  try {
    const runs = RunsDb.open(project.paths.stateDir);
    try {
      const unsent = runs.unsentRuns();
      const waiting = refusedToday(runs, unsent);
      if (unsent.length === waiting.size && !shared(new Confirmations(runs), env).length) {
        sayRefused(waiting);
        return o.runId === undefined || !waiting.has(o.runId);
      }
      const { openWarehouse } = await import("../db/warehouse.ts");
      const { lakeOption } = await import("../db/lake.ts");
      const warehouse = openWarehouse({
        path: project.paths.database, mode: "read_write", timezone: project.timezone, root: project.root, stateDir: project.paths.stateDir,
        ...lakeOption(project, env), isTTY: false, register: false,
      });
      try {
        await syncHistory({ project, env, warehouse, runs, ...(o.waitMs !== undefined ? { waitMs: o.waitMs } : {}), ...(o.signal ? { signal: o.signal } : {}), ...(o.onWait ? { onWait: o.onWait } : {}) });
      } finally {
        await warehouse.close();
      }
      return o.runId === undefined || runs.lakeRevisions().get(o.runId) !== null;
    } finally {
      runs.close();
    }
  } catch {
    // The next command that writes sends it.
    return false;
  }
}

/** The tokens the lake is to have: one whose command or impact holds a secret is this machine's alone. */
const shared = (confirmations: Confirmations, env: ProjectEnv): StoredConfirmation[] => confirmations.unsent().filter((t) => !staysHere(t, env));

/** A run of this machine as the lake keeps it, without the values of .env or what a URL holds of a secret. */
export function recordOf(o: Pick<SendOptions, "project" | "env" | "runs">, run: RunRecord): LakeRun {
  const stateDir = o.project.paths.stateDir;
  // Good as far as the data goes, with an after command that has not ended: not a good run yet.
  if (run.status === "succeeded" && readRunRecord(stateDir, run.id, AFTER_PENDING_RECORD)) run = { ...run, status: "after_pending", summary: null };
  const steps = o.runs.stepsFor(run.id);
  const logs: Record<string, string[]> = {};
  const keep = (key: string, path: string) => {
    // Scrubbed before the cut to size, which could leave half a URL that reads as none.
    const lines = lastLines(path, (x) => scrubText(o.env.redact(x)));
    if (lines.length) logs[key] = lines;
  };
  for (const s of steps) {
    if ((FAILED_STATUSES as readonly string[]).includes(s.status)) keep(s.asset, s.logPath ?? logPath(stateDir, run.id, s.asset));
  }
  if (run.status !== "succeeded") keep(AFTER, join(logDir(stateDir, run.id), AFTER_LOG_FILE));
  // A command as it was typed holds any .env value the person typed; the data policy would leave a short one.
  const typed = (text: string) => o.env.redact(text);
  const summary = run.summary as { next?: { command: string }[]; confirmation?: { command: string } } | null;
  return scrubRecord(redactValue({
    run: {
      ...run, argv: run.argv.map(typed), pid: null, procStart: null, bootId: null,
      summary: summary && {
        ...summary,
        ...(summary.next ? { next: summary.next.map((n) => ({ ...n, command: typed(n.command) })) } : {}),
        ...(summary.confirmation ? { confirmation: { ...summary.confirmation, command: typed(summary.confirmation.command) } } : {}),
      },
    },
    steps: steps.map((s) => ({ ...s, logPath: null })),
    logs, requests: o.runs.runRequests(run.id),
  }, o.env));
}

function lastLines(path: string, redact: (text: string) => string): string[] {
  const out: string[] = [];
  let bytes = 0;
  for (const line of tail(path, LOG_TAIL.lines, { redact }).lines.reverse()) {
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > LOG_TAIL.bytes) {
      // One line longer than the whole allowance is cut, not dropped: it is the error.
      if (!out.length) out.push(Buffer.from(line).subarray(-LOG_TAIL.bytes).toString("utf8"));
      break;
    }
    out.push(line);
  }
  return out.reverse();
}

/** A run whose machine stopped holding the lake without recording its end: what the lake's lease still said of it. It may
 *  have crashed, or have finished and lost the lake before it could say so. */
function unrecorded(d: DeadHolder, now: Date): LakeRun {
  const trigger = d.what === "a scheduled run" ? "schedule" : d.what === "an unattended run" ? "unattended" : "manual";
  return {
    run: {
      id: d.runId, trigger, human: false, argv: d.what.startsWith("croft ") ? [d.what.slice("croft ".length)] : ["run"],
      pid: null, procStart: null, bootId: null, startedAt: d.since, finishedAt: now.toISOString(), status: "unrecorded",
      summary: null,
    },
    steps: [], logs: {}, requests: [],
  };
}

/** The history's tables, made when a lake lacks them. */
export async function ensureHistory(tx: Sql): Promise<void> {
  if (!(await hasState(tx))) await ensureState(tx, { bookkeeping: "log" });
  const have = await stateObjects(tx);
  for (const [name, columns] of Object.entries(TABLES)) if (!have.has(name)) await tx.exec(`CREATE TABLE IF NOT EXISTS _croft.${name} (${columns})`);
}

/** What a run says of itself once it has ended: nothing made up later replaces it. */
const ENDED: readonly string[] = ["succeeded", "failed", "interrupted"];

/** `$1, $2, …` for `n` values, from the one after `from`. */
const marks = (n: number, from = 0): string => Array.from({ length: n }, (_, i) => `$${from + i + 1}`).join(", ");

/**
 * Insert rows in as few statements as leave them in the catalog: a statement of more rows than the lake inlines writes
 * them as a file of the bucket. With one row there is nothing to ask.
 */
async function insert(tx: Sql, table: string, columns: readonly string[], rows: readonly unknown[][]): Promise<void> {
  // One statement where there is nothing to inline: one row, a file warehouse, or a lake that inlines none.
  const per = (rows.length > 1 && await inLake(tx) && await inliningLimit(tx)) || rows.length;
  for (let at = 0; at < rows.length; at += per) {
    const chunk = rows.slice(at, at + per);
    const values = chunk.map((row, r) => `(${row.map((_, c) => {
      const mark = `$${r * columns.length + c + 1}`;
      return columns[c] === "TIMESTAMPTZ" ? `CAST(${mark} AS TIMESTAMPTZ)` : mark;
    }).join(", ")})`);
    await tx.exec(`INSERT INTO _croft.${table} VALUES ${values.join(", ")}`, chunk.flat());
  }
}

const HISTORY_COLUMNS = ["VARCHAR", "VARCHAR", "VARCHAR", "TIMESTAMPTZ", "VARCHAR"];
const CONFIRMATION_COLUMNS = Array.from({ length: 7 }, () => "VARCHAR");

const historyRow = ({ rev, record: { run } }: { rev: string; record: LakeRun }, record: string): unknown[] =>
  [run.id, rev, run.job ?? null, run.finishedAt ?? run.startedAt, record];

/**
 * Put run records into the lake (ensureHistory first), each in place of the one of its id; with `onlyNew`, only where
 * there is none. A crash, found by a machine that runs again after its record had landed, replaces no record of an end.
 * Safe to repeat, and no run has to be ending: records made any other way go in here too. Returns how many it left
 * as the lake had them.
 */
export async function putRuns(tx: Sql, records: readonly { rev: string; record: LakeRun }[], o: { onlyNew?: boolean } = {}): Promise<number> {
  if (!records.length) return 0;
  const ids = records.map((r) => r.record.run.id);
  const there = new Map((await tx.all<{ run_id: string; record: string }>(
    `SELECT run_id, record FROM _croft.history WHERE run_id IN (${marks(ids.length)})`, ids))
    .map((r) => [r.run_id, (JSON.parse(r.record) as LakeRun).run.status]));
  const put = records.filter(({ record: { run } }) => !there.has(run.id) || !(o.onlyNew || (run.status === "crashed" && ENDED.includes(there.get(run.id)!))));
  const replaced = put.map((r) => r.record.run.id).filter((id) => there.has(id));
  if (replaced.length) await tx.exec(`DELETE FROM _croft.history WHERE run_id IN (${marks(replaced.length)})`, replaced);
  await insert(tx, "history", HISTORY_COLUMNS, put.map((r) => historyRow(r, JSON.stringify(r.record))));
  return records.length - put.length;
}

/** A token spent in the lake stays spent, whatever this machine knew of it. */
export async function putConfirmations(tx: Sql, tokens: readonly StoredConfirmation[], now: Date): Promise<boolean> {
  if (!tokens.length) return false;
  const names = tokens.map((t) => t.token);
  const there = new Map((await tx.all<{ token: string; used_at: string | null; impact_hash: string }>(
    `SELECT token, used_at, impact_hash FROM _croft.confirmations WHERE token IN (${marks(names.length)})`, names)).map((r) => [r.token, r]));
  if (there.size) await tx.exec(`DELETE FROM _croft.confirmations WHERE token IN (${marks(there.size)})`, [...there.keys()]);
  await insert(tx, "confirmations", CONFIRMATION_COLUMNS, tokens.map((t) => {
    const was = there.get(t.token);
    const spent = was?.used_at ? was : t;
    return [t.token, t.command, t.impact, spent.impact_hash, t.created_at, t.expires_at, spent.used_at];
  }));
  await tx.exec(`DELETE FROM _croft.confirmations WHERE expires_at < $1`, [new Date(now.getTime() - DAY_MS).toISOString()]);
  // Spent elsewhere, which this machine does not know yet.
  return tokens.some((t) => !t.used_at && there.get(t.token)?.used_at);
}

const sameClock = (a: SharedClock, b: SharedClock): boolean =>
  a.baselineAt === b.baselineAt && a.lastAttemptAt === b.lastAttemptAt && a.lastOkAt === b.lastOkAt;

async function readClock(sql: Sql): Promise<SharedClock | null> {
  const [row] = await sql.all<{ value: string }>(`SELECT value FROM _croft.meta WHERE key = '${CLOCK_KEY}'`);
  return row ? JSON.parse(row.value) as SharedClock : null;
}

/** `unread`: the lake's clock says something this machine's does not. `key`: what was given, to keep once it is written
 *  (null: the lake has it already, and nothing was asked). */
async function putClock(tx: Sql, runs: RunsDb, lake: string, env: ProjectEnv, now: Date,
  clock: { nowMs: number; skewMs: number } | null): Promise<{ unread: boolean; key: string | null }> {
  const skew = clock?.skewMs ?? 0;
  const local = readState(runs);
  // A failed pass quotes what the store or the catalog answered.
  const mine = local ? movedClock(mapStrings(sharedClock(local), (t) => scrubText(env.redact(t))), skew) : null;
  // Which lake was given it: another one, or a catalog restored or made again, has not had it.
  const key = JSON.stringify([lake, runs.getSetting<Seen>(SEEN_SETTING)?.table ?? "", mine]);
  if (runs.getSetting<string>(CLOCK_SENT_SETTING) === key) return { unread: false, key: null };
  const read = await readClock(tx);
  // Judged by the lake's clock: a machine that is behind takes no stamp of the lake's for one from the future.
  const there = read && believable(read, new Date(Math.max(now.getTime() + skew, clock?.nowMs ?? 0)));
  const merged = mergeClock(there, mine ?? { baselineAt: moved(now.toISOString(), skew), lastAttemptAt: null, lastOkAt: null, last: null, lastError: null });
  const unread = mine ? !sameClock(merged, mine) : there !== null;
  // The row is rewritten only when the clock moved, which a run that made no pass does not do.
  if (!there || !sameClock(read!, merged)) await (await bookkeepingOf(tx)).upsert("meta", { key: "$1", value: "$2" }, [CLOCK_KEY, JSON.stringify(merged)]);
  return { unread, key };
}

// ---- From the lake ----------------------------------------------------------------------------------------------------

/** What the lake has that runs.sqlite lacks. `have`: its runs' revisions (RunsDb lakeRevisions); one this machine has not
 *  sent, or keeps to itself, is not asked for. Nothing is read where `seen` reaches the lake's snapshot. */
export async function readHistory(sql: Sql, have: ReadonlyMap<string, string | null>,
  o: { postgres?: boolean; machine?: () => number; dbAheadMs?: number; lake?: string; seen?: Seen | null } = {}): Promise<LakeHistory> {
  const out: LakeHistory = { runs: [], confirmations: [], clock: null };
  if (!(await hasState(sql))) return out;
  if (o.lake !== undefined) {
    const snapshot = await snapshotOf(sql);
    const now = { lake: o.lake, snapshot, stamp: await stampOf(sql, snapshot, o.postgres === true) };
    const was = o.seen;
    if (was && !was.unread && was.lake === now.lake && was.snapshot === now.snapshot && was.stamp === now.stamp) {
      out.seen = { ...now, table: was.table };
      return out;
    }
    out.seen = { ...now, table: o.postgres ? await tableOf(sql) : "" };
  }
  out.clock = await readClock(sql);
  const tables = await stateObjects(sql);
  if (tables.has("confirmations")) out.confirmations = await sql.all<StoredConfirmation>(`SELECT * FROM _croft.confirmations`);
  if (!tables.has("history")) return out;
  const wanted = (await sql.all<{ run_id: string; rev: string }>(`SELECT run_id, rev FROM _croft.history`))
    .filter((r) => {
      const mine = have.get(r.run_id);
      return mine === undefined || (mine !== null && mine !== "local" && mine !== r.rev);
    });
  for (let at = 0; at < wanted.length; at += 200) {
    const chunk = wanted.slice(at, at + 200);
    for (const r of await sql.all<{ rev: string; record: string }>(
      `SELECT rev, record FROM _croft.history WHERE run_id IN (${chunk.map((_, i) => `$${i + 1}`).join(", ")})`, chunk.map((w) => w.run_id))) {
      out.runs.push({ rev: r.rev, record: JSON.parse(r.record) as LakeRun });
    }
  }
  if (o.postgres && (out.clock || out.confirmations.length || out.runs.some((r) => r.record.requests.length))) {
    const machine = o.machine ?? Date.now;
    out.skewMs = (o.dbAheadMs !== undefined ? skewOf(Date.now() + o.dbAheadMs, machine()) : await lakeClock(sql, machine)).skewMs;
  }
  return out;
}

function aliveHere(stateDir: string, runId: string): boolean {
  const child = readChildRecord(stateDir, runId);
  return child !== null && recordAlive(child);
}

/**
 * A record with no time later than now: one from a machine whose clock is far ahead happened, and is taken to have
 * happened now. Kept as written, it would be a good run for as long as the clock is ahead, and its requests would
 * count against a budget until then.
 */
function atLatestNow(record: LakeRun, now: Date): LakeRun {
  const clamp = <T extends string | null>(at: T): T => (isAhead(at, now) ? now.toISOString() as T : at);
  const minute = now.toISOString().slice(0, 16);
  return {
    ...record,
    run: { ...record.run, startedAt: clamp(record.run.startedAt), finishedAt: clamp(record.run.finishedAt) },
    steps: record.steps.map((s) => ({ ...s, startedAt: clamp(s.startedAt), finishedAt: clamp(s.finishedAt) })),
    requests: record.requests.map(([host, at, n]) => [host, isAhead(`${at}:00Z`, now) ? minute : at, n]),
  };
}

/** `now`, or the catalog's clock where it is a Postgres and this machine's is far ahead of it: what is removed for its
 *  age is every machine's (records and tokens here, snapshots in db/lake-maintenance.ts). */
export async function lakeNow(sql: Sql, now: Date, postgres: boolean): Promise<Date> {
  if (!postgres) return now;
  return notAhead(now, new Date((await lakeClock(sql, () => now.getTime())).nowMs));
}

const notAhead = (now: Date, theirs: Date | null): Date => (theirs && isAhead(now.toISOString(), theirs) ? theirs : now);

/** Put what was read into runs.sqlite and the run logs' folder. */
export function applyHistory(db: RunsDb, stateDir: string, h: LakeHistory, now: Date = db.now()): void {
  const back = -(h.skewMs ?? 0);
  db.transaction(() => {
    const have = db.lakeRevisions();
    let passedOver = false;
    for (const { rev, record } of h.runs) {
      // Changed here since it was asked for: this machine's is the newer.
      if (have.get(record.run.id) === null) continue;
      // Another machine took the lake from a run that had not recorded itself yet, and noted that. This one knows better
      // while that run's process is alive here; its own record replaces the note when it is sent.
      if (record.run.status === "unrecorded" && aliveHere(stateDir, record.run.id)) {
        passedOver = true;
        continue;
      }
      const { run, steps, requests } = atLatestNow({ ...record, requests: movedRequests(record.requests, back) }, now);
      db.putLakeRun(run, steps, rev);
      db.putRunRequests(run.id, requests, new Date(now.getTime() - DAY_MS).toISOString());
    }
    new Confirmations(db).receive(h.confirmations.map((t) => movedToken(t, back)));
    if (h.clock) {
      const local = readState(db);
      // This machine's own stamps stay as they are (maintenanceDue reads past one that is ahead); the lake's are filtered.
      const merged = mergeClock(believable(movedClock(h.clock, back), now), local ? sharedClock(local) : null);
      writeState(db, { running: null, spawnedAt: null, ...local, ...merged });
    }
    if (h.seen) db.setSetting(SEEN_SETTING, passedOver ? { ...h.seen, unread: true } : h.seen);
  });
  for (const { record } of h.runs) {
    for (const [key, lines] of Object.entries(record.logs)) {
      try {
        const path = key === AFTER ? join(logDir(stateDir, record.run.id), AFTER_LOG_FILE) : logPath(stateDir, record.run.id, key);
        // A log written here is the whole of it.
        if (existsSync(path)) continue;
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, `${lines.join("\n")}\n`);
      } catch {
        // A name no log file can have, or a folder that cannot be written: the run is still listed.
      }
    }
  }
}

// ---- Rename and maintenance -------------------------------------------------------------------------------------------

/** A renamed asset's history goes with it: in the rename's own transaction. */
export async function renameHistory(tx: Sql, from: string, to: string): Promise<void> {
  if (!(await stateObjects(tx)).has("history")) return;
  const rows = await tx.all<{ record: string }>(`SELECT record FROM _croft.history WHERE contains(record, $1)`, [JSON.stringify(from)]);
  const renamed = (s: { asset?: unknown }) => {
    if (s.asset === from) s.asset = to;
  };
  const changed = rows.map((r) => {
    const record = JSON.parse(r.record) as LakeRun;
    record.steps.forEach(renamed);
    (record.run.summary as { data?: { steps?: { asset?: unknown }[] } } | null)?.data?.steps?.forEach(renamed);
    if (record.logs[from]) {
      record.logs[to] = record.logs[from]!;
      delete record.logs[from];
    }
    return { rev: randomUUID(), record };
  });
  if (!changed.length) return;
  // All at once: a history of thousands of runs, one statement each, held the lake for a quarter of an hour.
  await tx.exec(`DELETE FROM _croft.history WHERE contains(record, $1)`, [JSON.stringify(from)]);
  await insert(tx, "history", HISTORY_COLUMNS, changed.map((r) => historyRow(r, JSON.stringify(r.record))));
}

/** Drop the records past what is kept (the maintenance pass's first step). */
export async function pruneHistory(sql: Sql, machineNow: Date, postgres = false): Promise<number> {
  const now = await lakeNow(sql, machineNow, postgres);
  const tables = await stateObjects(sql);
  if (tables.has("confirmations")) await sql.exec(`DELETE FROM _croft.confirmations WHERE expires_at < $1`, [new Date(now.getTime() - DAY_MS).toISOString()]);
  if (!tables.has("history")) return 0;
  const old = await sql.all<{ run_id: string }>(
    `SELECT run_id FROM (SELECT run_id, ended_at, row_number() OVER (PARTITION BY job ORDER BY ended_at DESC, run_id DESC) AS nth FROM _croft.history)
     WHERE nth > ${KEEP_HISTORY.runs} AND ended_at < CAST($1 AS TIMESTAMPTZ)`, [new Date(now.getTime() - KEEP_HISTORY.days * DAY_MS).toISOString()]);
  for (let at = 0; at < old.length; at += 200) {
    const chunk = old.slice(at, at + 200);
    await sql.exec(`DELETE FROM _croft.history WHERE run_id IN (${chunk.map((_, i) => `$${i + 1}`).join(", ")})`, chunk.map((r) => r.run_id));
  }
  return old.length;
}
