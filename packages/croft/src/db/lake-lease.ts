// One writing machine at a time (DESIGN.md D215, ADR 0011): the lease of a Postgres lake, as a command holds it.
//
// Every command that writes such a lake holds the lease while it does: a run from before it reads the lake's memory to
// its end, delete and restore across the record and the change, maintenance around its pass, and any other lake write
// for as long as the write (db/warehouse.ts). The row and its renewal are the keeper's (db/lake-lease-keeper.ts). The
// processes of one machine that share a state folder share one lease: its holder and number are in the state folder,
// and the last of them to finish gives it up. One whose processes were all killed is taken back at once from the same
// folder; any other machine waits until it runs out.
//
// The row alone would not stop a holder that lost it from committing, so the lake carries the number too: a new holder
// writes it into _croft.meta, and every write reads it and rewrites it in its own transaction (db/warehouse.ts). A
// transaction of an older holder that is still open then either conflicts with that row or sees a higher number, and
// commits nothing. A holder that follows one that did not give the lease up cleanly (it ran out, or a commit of it may
// still land) writes the number before it reads anything; after a clean one nothing is on the way, and its first write
// carries it.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { CroftError } from "../core/errors.ts";
import type { LockHolder } from "../core/types.ts";
import { LAKE_LOST_RECORD, writeRunRecord } from "../history/logs.ts";
import { currentIdentity, pidNamespace, type ProcessIdentity, recordAlive } from "../core/proc.ts";
import { spanText } from "../core/time.ts";
import type { ProjectEnv } from "../project/env.ts";
import type { LakeConfig } from "../project/lake-config.ts";
import type { Project } from "../project/root.ts";
import { catalogClient, type CatalogClient, UNREACHED_CODES } from "./catalog-client.ts";
import { BACKUP_PREFIX, type Command, type DeadHolder, type KeeperEvent, type KeeperStart, LEASE_TABLE, LEASE_UPGRADE, type LeaseHolder, type Reply } from "./lake-lease-keeper.ts";
import { LakeWriteLock, machineId } from "./lake.ts";
import { armedEnder, lostLeases, runAgainHint, writtenSoFar, writtenWords } from "./lease-lost.ts";

export type { DeadHolder, LeaseHolder } from "./lake-lease-keeper.ts";

/** The row of the lease's table that says who writes the lake. */
const WRITER_ROW = "writer";
/** The row of _croft.meta every write of a leased lake rewrites: the number of the newest holder that has written. */
export const FENCE_KEY = "lease.fence";
/** The file of the state folder that the processes of this machine share the lease through, and its lock. */
const RECORD_FILE = "lake-lease.json";
const RECORD_LOCK = "lake-lease.lock";

export interface LeaseTimes { ttlMs: number; renewMs: number; pollMs: number; statementMs: number; stuckMs: number }
/** `stuckMs`: how long a command that lost the lake has to end by itself before croft ends it (lease-lost.ts). Longer
 *  than an unattended run's alert takes (three posts of 10 s). */
export const LEASE_TIMES: LeaseTimes = { ttlMs: 120_000, renewMs: 20_000, pollMs: 2_000, statementMs: 10_000, stuckMs: 60_000 };

/** croft's own tests shorten the times: `CROFT_TEST_LEASE=<ttl>,<renew>,<poll>[,<stuck>]` in ms, only under CROFT_TEST_HARNESS=1. */
export function leaseTimes(env: Record<string, string | undefined> = process.env): LeaseTimes {
  const set = env.CROFT_TEST_HARNESS === "1" ? env.CROFT_TEST_LEASE : undefined;
  if (!set) return LEASE_TIMES;
  const [ttlMs, renewMs, pollMs, stuckMs] = set.split(",").map(Number) as [number, number, number, number?];
  return { ttlMs, renewMs, pollMs, stuckMs: stuckMs ?? LEASE_TIMES.stuckMs, statementMs: Math.max(1000, Math.min(LEASE_TIMES.statementMs, Math.ceil(ttlMs / 3))) };
}

/** What taking a lake's lease needs, made from the project (lake.ts lakeConnection). */
export interface LeaseSpec {
  stateDir: string;
  /** The lake, for messages: no credential in it. */
  label: string;
  client: CatalogClient;
  /** The writer login's name, for the statement that grants it the table. */
  writer: string;
  readers: string[];
  times: LeaseTimes;
}

export function leaseSpec(project: Project, env: ProjectEnv, lake: Extract<LakeConfig, { kind: "postgres" }>): LeaseSpec {
  const times = leaseTimes();
  const connect = Number(env.lookup("PGCONNECT_TIMEOUT")?.value);
  return {
    stateDir: project.paths.stateDir,
    label: project.databaseLabel,
    client: catalogClient(project, env, lake, "write"),
    writer: lake.catalog.writer.user,
    readers: lake.catalog.reader.user === lake.catalog.writer.user ? [] : [lake.catalog.reader.user],
    times: { ...times, ...(Number.isFinite(connect) && connect > 0 ? { statementMs: Math.min(times.statementMs, connect * 1000) } : {}) },
  };
}

// ---- What is said -----------------------------------------------------------------------------------------------------

/** Who holds the lake and since when, as a part of a sentence. */
export function leaseHolderWords(h: LeaseHolder): string {
  return `${h.what}${h.runId ? ` (${h.runId})` : ""} on ${h.host}, since ${h.since} (${spanText(h.heldS * 1000)})`;
}

/** The line a command says while it waits for another machine to give the lake up. */
export function lakeWaitText(h: LockHolder, waitedMs: number): string {
  return `waiting for the lake: ${h.what}${h.runId ? ` (${h.runId})` : ""} on ${h.host} has held it since ${h.since}; croft waits for it to end (${spanText(waitedMs)} so far): stop it there, or stop waiting here`;
}

function heldElsewhere(spec: LeaseSpec, holder: LeaseHolder | null, waitedMs: number): CroftError {
  const who = holder ? leaseHolderWords(holder) : "another machine";
  return new CroftError("DB_BUSY", {
    message: `${spec.label} is held by ${who}; waited ${Math.round(waitedMs / 100) / 10} s`,
    hint: `one machine writes a lake at a time: run this again when that has ended, or stop it there. If that machine is off or has lost its network, the lake is free at most ${spanText(spec.times.ttlMs)} after it last answered`,
    retryable: true,
    details: { database: spec.label, purpose: "write", waitedMs, lease: holder ? { ...holder } : null },
  });
}

export function leaseLost(stateDir: string, label: string, why: { holder: LeaseHolder | null } | { unreachedS: number } | { gone: true }): CroftError {
  const what = "unreachedS" in why ? `croft could not renew its hold on it for ${why.unreachedS} s, the lake's Postgres not answering, so another machine may take it`
    : "gone" in why ? "the process that keeps the hold ended"
    : why.holder ? `${leaseHolderWords(why.holder)} took it` : "another writer took it";
  // What the command had written, or sent to commit, by the time it lost the lake: run again blindly, it may be written twice.
  const wrote = writtenSoFar(stateDir);
  const details = { database: label, ...wrote, ..."holder" in why && why.holder ? { lease: { ...why.holder } } : {} };
  return new CroftError("LAKE_LEASE_LOST", wrote.written === "no" ? {
    message: `this command no longer holds ${label}: ${what}; it committed nothing after that`,
    hint: "nothing was written: check croft status, then run the command again when no other machine is writing",
    retryable: false, details,
  } : {
    message: `${writtenWords(wrote)}. This command no longer holds ${label}: ${what}; it commits nothing more`,
    hint: `${runAgainHint(wrote.loadsAgain)}. Run it when no other machine is writing`,
    retryable: false, details,
  });
}

// ---- The keeper, from this side ---------------------------------------------------------------------------------------

/** The keeper's process, started as lake-mark.ts starts the one it asks in: in croft's own folder, so that no
 *  bunfig.toml of the project is read, and without BUN_OPTIONS, whose preload could print into what is read back. */
function spawnKeeper(spec: LeaseSpec) {
  const { BUN_OPTIONS: _, ...env } = process.env;
  try {
    return Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "lake-lease-keeper.ts")], {
      cwd: import.meta.dir, env, stdin: "pipe", stdout: "pipe", stderr: "ignore",
    });
  } catch (e) {
    // Bun's binary or croft moved under a process that has run for days.
    throw new CroftError("LAKE_ATTACH_FAILED", {
      message: `croft could not start the process that holds ${spec.label}: ${(e as Error).message.split("\n")[0]}`,
      hint: "check that Bun and the project's croft are installed where this process started them (croft doctor), then run the command again",
      details: { database: spec.label },
    });
  }
}

class KeeperClient {
  private readonly child: ReturnType<typeof spawnKeeper>;
  private next = 0;
  private readonly waiting = new Map<number, (r: Reply | null) => void>();
  private closed = false;
  onEvent: (e: KeeperEvent) => void = () => {};
  /** It ended without being asked to. */
  onGone: () => void = () => {};

  /** `endsParent`: the writer's lease, whose loss a stuck command cannot outlive. A backup's row says only that one is
   *  copying: losing it ends nothing. */
  constructor(private readonly spec: LeaseSpec, endsParent = true) {
    this.child = spawnKeeper(spec);
    this.child.unref();
    const start: KeeperStart = {
      ...spec.client, statementMs: spec.times.statementMs, ttlMs: spec.times.ttlMs, renewMs: spec.times.renewMs, readers: spec.readers,
      ...(endsParent && armedEnder() ? { killParentAfterMs: spec.times.stuckMs * 2, stateDir: spec.stateDir } : {}),
    };
    this.write(start);
    void this.listen();
  }

  private write(line: unknown): void {
    try {
      this.child.stdin.write(`${JSON.stringify(line)}\n`);
      void this.child.stdin.flush();
    } catch {
      // It has ended: listen() says so.
    }
  }

  private async listen(): Promise<void> {
    const decoder = new TextDecoder();
    let text = "";
    try {
      for await (const chunk of this.child.stdout) {
        text += decoder.decode(chunk, { stream: true });
        for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n")) {
          let line: KeeperEvent | (Reply & { id: number });
          try {
            line = JSON.parse(text.slice(0, end)) as typeof line;
          } catch {
            // Not the keeper's: nothing to answer with.
            continue;
          } finally {
            text = text.slice(end + 1);
          }
          if ("id" in line) {
            this.waiting.get(line.id)?.(line);
            this.waiting.delete(line.id);
          } else this.onEvent(line);
        }
      }
    } finally {
      for (const answer of this.waiting.values()) answer(null);
      this.waiting.clear();
      if (!this.closed) this.onGone();
    }
  }

  /** The answer, or an error that says the keeper gave none in time (it is then killed). */
  async send(command: Command): Promise<Reply> {
    const id = ++this.next;
    // Longer than the keeper's own limit on each of the few statements a command makes.
    const limit = this.spec.times.statementMs * 6 + 3000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answer = await new Promise<Reply | null>((resolve) => {
      this.waiting.set(id, resolve);
      timer = setTimeout(() => {
        this.child.kill("SIGKILL");
        resolve(null);
      }, limit);
      this.write({ id, ...command });
    });
    clearTimeout(timer);
    return answer ?? { ok: false, why: "error", code: "ERR_POSTGRES_CONNECTION_TIMEOUT", message: "no answer" };
  }

  close(): void {
    this.closed = true;
    this.child.kill("SIGKILL");
  }
}

/** An answer that is an error of the catalog, as croft says it. */
function refused(spec: LeaseSpec, r: Extract<Reply, { why: "error" }>): CroftError {
  // A writer that may not create in `public` (Postgres 15 and later grant it to no one). croft makes its lease there
  // and DuckLake tables of its own, so the grant is what it needs: the table alone would let a run through without them.
  // What the reader needs, the next command grants as it takes the lease (the keeper, D221).
  const noCreate = /permission denied for schema/i.test(r.message);
  const writer = `"${spec.writer.replaceAll('"', '""')}"`;
  // A table someone else owns, that lacks a column: only its owner may add it.
  const notOwner = /must be owner of table/i.test(r.message);
  const unreached = UNREACHED_CODES.has(r.code ?? "");
  return new CroftError("LAKE_ATTACH_FAILED", {
    message: unreached ? `croft could not reach the catalog of ${spec.label} to take its hold on the lake`
      : `croft could not take its hold on ${spec.label}: ${r.message}`,
    hint: unreached ? "check that this machine can reach the lake's Postgres (network, VPN, firewall), then run the command again"
      : noCreate ? `the lake's writer login may not create tables in public, where croft and DuckLake make theirs: ask whoever runs the Postgres to run, once: GRANT CREATE ON SCHEMA public TO ${writer}; (croft docs lake)`
      : notOwner ? `the table ${LEASE_TABLE} was made by an older croft and lacks a column: ask its owner to run, once: ${LEASE_UPGRADE}; (croft docs lake)`
      : "the lake's writer login must be able to create, read and update the table public.croft_lease (croft docs lake)",
    retryable: unreached,
    details: { database: spec.label, ...(unreached ? { unreached: true } : {}) },
  });
}

// ---- Holding it -------------------------------------------------------------------------------------------------------

interface LeaseRecord {
  lake: string; holder: string; fence: number; owners: ProcessIdentity[];
  /** Where the owners' process ids mean something: a state folder can be on a disk another machine or container mounts. */
  host: string; machine: string; pidNamespace: string | null;
  /** What the take said: the holder before gave the lease up cleanly. */
  clean: boolean;
  /** A commit of this hold may still land, or a process of it was killed: not to be given up as clean. */
  dirty?: boolean;
}

async function withRecord<T>(stateDir: string, fn: () => Promise<T>): Promise<T> {
  mkdirSync(stateDir, { recursive: true });
  const release = await new LakeWriteLock(stateDir, RECORD_LOCK).acquire({
    waitMs: 120_000, label: "lake lease",
    busy: () => new CroftError("DB_BUSY", { message: "another croft process of this project is taking the lake", hint: "run the command again", retryable: true }),
    aborted: () => new CroftError("INTERRUPTED", { message: "interrupted while taking the lake", hint: "run the command again" }),
  });
  try {
    return await fn();
  } finally {
    release();
  }
}

function readRecord(stateDir: string, lake: string): LeaseRecord | null {
  try {
    const r = JSON.parse(readFileSync(join(stateDir, RECORD_FILE), "utf8")) as LeaseRecord;
    return r.lake === lake && Array.isArray(r.owners) ? r : null;
  } catch {
    return null;
  }
}

function writeRecord(stateDir: string, r: LeaseRecord): void {
  const file = join(stateDir, RECORD_FILE);
  writeFileSync(`${file}.tmp`, JSON.stringify(r), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

const removeRecord = (stateDir: string): void => rmSync(join(stateDir, RECORD_FILE), { force: true });

/** The other live processes of this machine that hold the lease with this one. */
const others = (r: LeaseRecord): ProcessIdentity[] => r.owners.filter((o) => o.pid !== process.pid && recordAlive(o));
/** Whether a process of it ended without taking itself off the record: it was killed. */
const killedOne = (r: LeaseRecord): boolean => r.owners.some((o) => o.pid !== process.pid && !recordAlive(o));
/** Whether a record whose owners are all gone is this machine's own to take back at once. */
const ours = (r: LeaseRecord): boolean => r.machine === machineId() && r.host === hostname() && r.pidNamespace === pidNamespace() && others(r).length === 0;

/** The lease this process holds: one for each state folder, whoever in the process asked. */
class Held {
  private readonly aborter = new AbortController();
  /** Whether this process has put the number into the lake. */
  stamped = false;
  private unsettled = false;
  refs = 0;
  /** How far the database's clock is ahead of this process's Date.now(), as it was when the lease was taken. */
  dbAheadMs = 0;

  constructor(private readonly spec: LeaseSpec, private readonly keeper: KeeperClient, readonly holder: string, public fence: number,
    /** Taken with another process of this machine, whose number this is. */
    readonly joined: boolean,
    /** The holder before gave the lease up cleanly: nothing of it can still land. */
    readonly clean: boolean,
    private runId: string | null) {
    keeper.onEvent = (e) => {
      if (e.event === "lost") this.lose(e.why === "taken" ? { holder: e.holder } : { unreachedS: e.seconds });
    };
    keeper.onGone = () => this.lose({ gone: true });
  }

  get signal(): AbortSignal {
    return this.aborter.signal;
  }

  /** The lease is not this process's any more. Returns the error to fail with. */
  lose(why: Parameters<typeof leaseLost>[2]): CroftError {
    if (this.signal.aborted) return this.signal.reason as CroftError;
    const error = leaseLost(this.spec.stateDir, this.spec.label, why);
    // For whoever reads it where the run did not end by itself: its alert names the run.
    if (this.runId) error.problem.runId = this.runId;
    lostLeases.set(this.spec.stateDir, error);
    // Read only if the run ends without a result of its own (history/logs.ts).
    if (this.runId) {
      try {
        writeRunRecord(this.spec.stateDir, this.runId, LAKE_LOST_RECORD, { ...error.problem, runId: this.runId });
      } catch {
        // The reason is still in what this command says.
      }
    }
    this.aborter.abort(error);
    held.delete(this.spec.stateDir);
    const ender = armedEnder();
    // Armed, the keeper stays: it is what ends a process that cannot end itself. Its stdin ends when this one does.
    if (ender) setTimeout(() => ender.end(error), this.spec.times.stuckMs).unref();
    else this.keeper.close();
    // Others of this machine must not join a lease that is gone. Not waited for: who reads it next finds it lost anyway.
    void withRecord(this.spec.stateDir, async () => {
      if (readRecord(this.spec.stateDir, this.spec.label)?.holder === this.holder) removeRecord(this.spec.stateDir);
    }).catch(() => {});
    return error;
  }

  private async ask(command: Command): Promise<Reply> {
    if (this.signal.aborted) throw this.signal.reason;
    const r = await this.keeper.send(command);
    if (r.ok) return r;
    if (r.why === "error") throw refused(this.spec, r);
    throw this.lose({ holder: r.holder });
  }

  /** Ask the database whether the lease is still this one's, before something nothing else would refuse. */
  async check(): Promise<void> {
    await this.ask({ cmd: "check" });
  }

  /** Take a number above the lake's, which a catalog restored from a backup, or a lease table made again, can be behind. */
  async raise(to: number): Promise<void> {
    await this.ask({ cmd: "raise", to });
    this.fence = to;
    await withRecord(this.spec.stateDir, async () => {
      const r = readRecord(this.spec.stateDir, this.spec.label);
      if (r?.holder === this.holder) writeRecord(this.spec.stateDir, { ...r, fence: to });
    });
  }

  /** Name the run in the row, for what others are told while they wait. */
  async tag(runId: string): Promise<void> {
    this.runId = runId;
    await this.ask({ cmd: "tag", runId }).catch(() => {});
  }

  /** The holders before that did not give the lease up cleanly and whose runs are not recorded yet. */
  async dead(): Promise<DeadHolder[]> {
    const r = await this.ask({ cmd: "dead" });
    return r.ok ? r.dead ?? [] : [];
  }

  /** Their runs are recorded in the lake. */
  async buried(): Promise<void> {
    await this.ask({ cmd: "buried" });
  }

  /** How many backups of this lake are copying, on any machine. */
  async backups(): Promise<number> {
    const r = await this.ask({ cmd: "others", prefix: BACKUP_PREFIX });
    return r.ok ? r.others ?? 0 : 0;
  }

  async letRead(): Promise<void> {
    if (this.signal.aborted || !this.spec.readers.length) return;
    // Not through ask(): what fails here is asked again at the next renewal, and fails nothing.
    await this.keeper.send({ cmd: "grant" });
  }

  /** A commit of this command may still land: the next holder must put its number into the lake before it reads it. */
  unsettle(): void {
    this.unsettled = true;
  }

  /** Give it up, unless another process of this machine holds it too. A lease that cannot be given up runs out. */
  async end(): Promise<void> {
    if (this.signal.aborted) return;
    held.delete(this.spec.stateDir);
    try {
      await withRecord(this.spec.stateDir, async () => {
        const r = readRecord(this.spec.stateDir, this.spec.label);
        const mine = r && r.holder === this.holder ? r : null;
        const dirty = this.unsettled || (mine !== null && (mine.dirty === true || killedOne(mine)));
        const rest = mine ? others(mine) : [];
        if (mine && rest.length) return writeRecord(this.spec.stateDir, { ...mine, owners: rest, dirty });
        // Clean too only if the lake has the number of this holder, or of one before it, past anything left open.
        await this.keeper.send({ cmd: "release", clean: !dirty && (this.clean || this.stamped) });
        if (r?.holder === this.holder) removeRecord(this.spec.stateDir);
      });
    } catch {
      // It runs out by itself.
    } finally {
      this.keeper.close();
    }
  }
}

const held = new Map<string, Held>();
/** One taking at a time in a process, so that two steps that both find no lease take one. */
const taking = new Map<string, Promise<unknown>>();

/** One use of the lease this process holds. */
export interface Lease {
  readonly fence: number;
  readonly joined: boolean;
  /** The database's clock less this process's Date.now(), from the take. */
  readonly dbAheadMs: number;
  /** Aborts, with LAKE_LEASE_LOST, when the lease is lost. */
  readonly signal: AbortSignal;
  stamped: boolean;
  readonly clean: boolean;
  unsettle(): void;
  lose(why: Parameters<typeof leaseLost>[2]): CroftError;
  check(): Promise<void>;
  raise(to: number): Promise<void>;
  tag(runId: string): Promise<void>;
  dead(): Promise<DeadHolder[]>;
  buried(): Promise<void>;
  backups(): Promise<number>;
  /** Give the reader logins what they lack now, rather than at the next renewal (D221). Never fails. */
  letRead(): Promise<void>;
  release(): Promise<void>;
}

/** `asked`: this process's time before the question. The nearer of it and now counts, so that a machine that slept while
 *  it was asking is not thereby wrong. */
function withClock(h: Held, nowMs: number | undefined, asked: number): Held {
  if (nowMs !== undefined) h.dbAheadMs = [nowMs - asked, nowMs - Date.now()].reduce((a, b) => (Math.abs(a) <= Math.abs(b) ? a : b));
  return h;
}

function use(h: Held): Lease {
  h.refs++;
  let released = false;
  return {
    get fence() { return h.fence; },
    joined: h.joined,
    get dbAheadMs() { return h.dbAheadMs; },
    clean: h.clean,
    signal: h.signal,
    unsettle: () => h.unsettle(),
    get stamped() { return h.stamped; },
    set stamped(v: boolean) { h.stamped = v; },
    lose: (why) => h.lose(why),
    check: () => h.check(),
    raise: (to) => h.raise(to),
    tag: (runId) => h.tag(runId),
    dead: () => h.dead(),
    buried: () => h.buried(),
    backups: () => h.backups(),
    letRead: () => h.letRead(),
    async release() {
      if (released) return;
      released = true;
      if (--h.refs === 0) await h.end();
    },
  };
}

export interface HoldOptions {
  /** What holds it, for others: "a scheduled run", "croft delete". */
  what: string;
  runId: string | null;
  /** How long to wait for another machine to give it up. */
  waitMs: number;
  signal?: AbortSignal;
  /** Called once, when the wait has gone on for `noticeAfterMs` (2 s). */
  onWait?: (holder: LeaseHolder, waitedMs: number) => void;
  noticeAfterMs?: number;
}

/**
 * Take the lake's lease, or join the one a process of this machine holds. Waits up to `waitMs` while another machine
 * holds it, then fails with DB_BUSY naming the holder. A catalog that does not answer fails at once. A command that
 * lost this lake's lease is refused for the rest of it (lease-lost.ts).
 */
export async function holdLease(spec: LeaseSpec, o: HoldOptions): Promise<Lease> {
  for (;;) {
    const gone = lostLeases.get(spec.stateDir);
    if (gone) throw gone;
    const mine = held.get(spec.stateDir);
    if (mine) return use(mine);
    const under = taking.get(spec.stateDir);
    if (!under) break;
    await under.catch(() => {});
  }
  const work = take(spec, o);
  taking.set(spec.stateDir, work);
  try {
    const h = await work;
    held.set(spec.stateDir, h);
    return use(h);
  } finally {
    taking.delete(spec.stateDir);
  }
}

async function take(spec: LeaseSpec, o: HoldOptions): Promise<Held> {
  const { stateDir, label, times } = spec;
  const keeper = new KeeperClient(spec);
  const started = performance.now();
  let told = false;
  let answered = false;
  let failures = 0;
  const aborted = () => o.signal?.reason instanceof CroftError ? o.signal.reason
    : new CroftError("INTERRUPTED", { message: `interrupted while waiting for ${label}`, hint: "run the command again" });
  try {
    for (;;) {
      if (o.signal?.aborted) throw aborted();
      const got = await withRecord(stateDir, async (): Promise<Held | Extract<Reply, { ok: false }>> => {
        const me = currentIdentity();
        const record = readRecord(stateDir, label);
        const rest = record ? others(record) : [];
        if (record && rest.length) {
          const asked = Date.now();
          const r = await keeper.send({ cmd: "join", name: WRITER_ROW, holder: record.holder, fence: record.fence });
          if (r.ok) {
            writeRecord(stateDir, { ...record, owners: [...rest, me], dirty: record.dirty === true || killedOne(record) });
            return withClock(new Held(spec, keeper, record.holder, record.fence, true, record.clean, o.runId), r.nowMs, asked);
          }
          if (r.why === "error") return r;
          removeRecord(stateDir);
        }
        // A croft of this folder that was killed left its lease running: nothing else holds it, so it is taken back now.
        const holder = randomUUID();
        const dead = record && ours(record) ? { replaces: record.holder } : {};
        const asked = Date.now();
        const r = await keeper.send({ cmd: "take", name: WRITER_ROW, holder, what: o.what, host: hostname(), runId: o.runId, ...dead });
        if (!r.ok) return r;
        writeRecord(stateDir, { lake: label, holder, fence: r.fence!, owners: [me], host: hostname(), machine: machineId(), pidNamespace: pidNamespace(), clean: r.clean === true });
        return withClock(new Held(spec, keeper, holder, r.fence!, false, r.clean === true, o.runId), r.nowMs, asked);
      });
      if (got instanceof Held) return got;
      const waited = Math.round(performance.now() - started);
      if (got.why === "error") {
        // While waiting, a catalog that restarts is waited out too; the first question's error is the command's.
        if (!answered || ++failures > 3) throw refused(spec, got);
      } else {
        answered = true;
        failures = 0;
        if (got.why === "held" && got.holder) {
          if (waited >= o.waitMs) throw heldElsewhere(spec, got.holder, waited);
          if (!told && waited >= (o.noticeAfterMs ?? 2000)) {
            told = true;
            o.onWait?.(got.holder, waited);
          }
        }
      }
      if (waited >= o.waitMs) throw got.why === "error" ? refused(spec, got) : heldElsewhere(spec, got.holder, waited);
      const pause = Math.max(1, Math.min(times.pollMs * (0.75 + Math.random() / 2), o.waitMs - waited));
      await sleep(pause, undefined, o.signal ? { signal: o.signal } : {}).catch(() => {});
    }
  } catch (e) {
    keeper.close();
    throw e;
  }
}

/** Mark that a backup of the lake is copying, for maintenance on any machine (db/lake-pass.ts). `release` removes the mark;
 *  `letRead` is Lease.letRead, on the row's own connection. */
export async function holdBackupRow(spec: LeaseSpec): Promise<{ letRead(): Promise<void>; release(): Promise<void> }> {
  const keeper = new KeeperClient(spec, false);
  const id = randomUUID();
  const r = await keeper.send({ cmd: "take", name: `${BACKUP_PREFIX}${id}`, holder: id, what: "croft backup", host: hostname(), runId: null });
  if (!r.ok) {
    keeper.close();
    throw r.why === "error" ? refused(spec, r) : new CroftError("INTERNAL_ERROR", { message: "a new backup row was held already", hint: "report this croft bug" });
  }
  return {
    letRead: async () => {
      await keeper.send({ cmd: "grant" });
    },
    release: async () => {
      await keeper.send({ cmd: "release", clean: true }).catch(() => {});
      keeper.close();
    },
  };
}
