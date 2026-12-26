// The process that holds a lake's lease for the croft that started it (db/lake-lease.ts, DESIGN.md D215). The lease is
// a row of a plain table beside the lake's catalog, and this process is all that talks to Postgres about it: it takes
// the row, renews it, and gives it up. It is a process of its own for two reasons. A busy or blocked croft keeps its
// lease, since nothing it does stops this one renewing. And a `Bun.SQL` connection that is never made keeps its process
// alive for good (db/catalog-client.ts), which here costs a process that ends by process.exit or is killed.
//
// Every statement is one of its own (autocommit), so a pooler in transaction mode serves it: no session, no advisory
// lock, no LISTEN. Every time compared is the database's (clock_timestamp()); this machine's clock only measures how
// long it is since the last renewal that answered.
//
// stdin carries one JSON line per command, the first being how to connect (it holds the password, so no argument or
// variable does); stdout one line per answer or event. When stdin ends, the croft that started this is gone: the
// process exits and leaves the row to expire, since that croft may have had a write on its way.
import { problem } from "../core/errors.ts";
import { LAKE_LOST_RECORD, readRunRecord, writeRunRecord } from "../history/logs.ts";
import { FORCE_AFTER_MS } from "../run/stop.ts";
import type { CatalogClient } from "./catalog-client.ts";

export const LEASE_TABLE = "public.croft_lease";
/** Rows of the table that are not the writer's lease and are deleted when given up. */
export const BACKUP_PREFIX = "backup:";

export interface KeeperStart extends CatalogClient {
  /** The longest one statement, or one connection, may take. */
  statementMs: number;
  ttlMs: number;
  renewMs: number;
  /** Logins that only read the catalog: what they lack to read it, the writer grants as it takes the lease (D221). */
  readers: string[];
  /** Once the lease is lost, kill the croft that started this if it still runs after this long (db/lease-lost.ts). */
  killParentAfterMs?: number;
  /** With it: where the run's folder is, to say why it was ended. */
  stateDir?: string;
}

export interface LeaseHolder {
  holder: string;
  fence: number;
  runId: string | null;
  what: string;
  host: string;
  /** When it was taken, on the database's clock. */
  since: string;
  heldS: number;
  leftS: number;
}

export type Command =
  | { cmd: "take"; name: string; holder: string; what: string; host: string; runId: string | null; replaces?: string }
  | { cmd: "join"; name: string; holder: string; fence: number }
  | { cmd: "raise"; to: number }
  | { cmd: "tag"; runId: string }
  | { cmd: "check" }
  | { cmd: "release"; clean: boolean }
  | { cmd: "others"; prefix: string }
  | { cmd: "dead" }
  | { cmd: "buried" }
  | { cmd: "grant" };

export type Reply =
  | { ok: true; fence?: number; others?: number; clean?: boolean; dead?: DeadHolder[]; nowMs?: number }
  | { ok: false; why: "held"; holder: LeaseHolder | null }
  | { ok: false; why: "lost"; holder: LeaseHolder | null }
  | { ok: false; why: "error"; code: string | null; message: string };

/** A holder that did not give the lease up cleanly, with the run it named: the next one records that run (db/lake-lease.ts). */
export interface DeadHolder { runId: string; what: string; host: string; since: string }

/** What the process says unasked. */
export type KeeperEvent =
  | { event: "beat" }
  | { event: "lost"; why: "taken"; holder: LeaseHolder | null }
  | { event: "lost"; why: "unreached"; seconds: number };

export const LEASE_DDL = `CREATE TABLE IF NOT EXISTS ${LEASE_TABLE} (name text PRIMARY KEY, holder text NOT NULL, fence bigint NOT NULL,
  run_id text, what text NOT NULL, host text NOT NULL, taken_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
  clean boolean NOT NULL DEFAULT false, dead text)`;

/** For a table made before the list of dead holders (main between the lease and the history): the one column it lacks. */
export const LEASE_UPGRADE = `ALTER TABLE ${LEASE_TABLE} ADD COLUMN IF NOT EXISTS dead text`;

/** The database's time, asked along with what takes the lease, so that nothing asks the catalog for it on its own. */
const NOW_MS = "(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS now";

/** The tables of what reading the lake takes that the reader login `$1` may not read, of those the writer gives: the
 *  lease's, and DuckLake's that the writer owns. Never another table: the database may hold an app's too (D221). */
const UNREAD = `SELECT string_agg(format('public.%I', relname), ', ') AS unread FROM pg_class
  WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND NOT has_table_privilege($1, oid, 'SELECT')
    AND (relname = 'croft_lease' OR starts_with(relname, 'ducklake_') AND relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user))`;

const EXPIRES = (param: number) => `clock_timestamp() + $${param}::float8 * interval '1 millisecond'`;

/** The row's list of holders that did not give it up cleanly and whose runs nobody has recorded yet, with the one being
 *  replaced added. A take clears nothing: a holder that dies before it records them leaves them to the next. */
const DEAD = `CASE WHEN l.holder = excluded.holder OR l.expires_at = '-infinity' OR l.run_id IS NULL THEN l.dead
    ELSE (coalesce(l.dead, '[]')::jsonb || jsonb_build_array(jsonb_build_object('runId', l.run_id, 'what', l.what,
      'host', l.host, 'since', floor(extract(epoch FROM l.taken_at)))))::text END`;

/** One statement: it takes the row only when there is none, its time has run out, it is this holder's already (a
 *  take whose answer was lost and is asked again, which keeps its number), or it is the holder `$7` that this machine
 *  knows to be dead (a killed croft of its own state folder). `clean` says whether the holder before gave it up with nothing of its own still on the way, which only an
 *  `expires_at` of -infinity says. */
const TAKE = `INSERT INTO ${LEASE_TABLE} AS l (name, holder, fence, run_id, what, host, taken_at, expires_at)
  VALUES ($1, $2, 1, $3, $4, $5, clock_timestamp(), ${EXPIRES(6)})
  ON CONFLICT (name) DO UPDATE SET holder = excluded.holder,
    fence = CASE WHEN l.holder = excluded.holder THEN l.fence ELSE l.fence + 1 END,
    run_id = excluded.run_id, what = excluded.what, host = excluded.host, taken_at = excluded.taken_at, expires_at = excluded.expires_at,
    clean = (l.expires_at = '-infinity'), dead = ${DEAD}
  WHERE l.expires_at <= clock_timestamp() OR l.holder = excluded.holder OR l.holder = $7
  RETURNING fence::text AS fence, clean::text AS clean, ${NOW_MS}`;

/** A renewal asks only that the row still be this holder's, with its number: one whose time ran out and that nobody
 *  took (a machine that slept) is still held, since taking it is what changes the number. */
const MINE = "WHERE name = $1 AND holder = $2 AND fence = $3::bigint";
/** How long giving the lease up waits for the reader's grant: a catalog that answered the release and nothing since would
 *  otherwise add the whole statement limit to a command that is done. The next command grants what this one did not. */
const RELEASE_GRANT_MS = 3_000;
const RENEW = `UPDATE ${LEASE_TABLE} SET expires_at = ${EXPIRES(4)} ${MINE} RETURNING fence::text AS fence, ${NOW_MS}`;

const HOLDER = `SELECT holder, fence::text AS fence, run_id, what, host, floor(extract(epoch FROM taken_at))::text AS taken,
  floor(greatest(0, extract(epoch FROM clock_timestamp() - taken_at)))::text AS held,
  ceil(greatest(0, extract(epoch FROM expires_at - clock_timestamp())))::text AS left
  FROM ${LEASE_TABLE} WHERE name = $1`;

interface Mine { name: string; holder: string; fence: number }

class Keeper {
  private sql: InstanceType<typeof Bun.SQL> | null = null;
  private url = 0;
  private mine: Mine | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private last = { wall: 0, mono: 0 };
  private doomed = false;
  /** The run the parent is, once it has said. */
  private runId: string | null = null;

  constructor(private readonly start: KeeperStart, private readonly say: (line: KeeperEvent) => void) {}

  private async query(text: string, params: unknown[] = []): Promise<Record<string, string | null>[]> {
    const { urls, tls, path, statementMs } = this.start;
    for (;;) {
      const sql = this.sql ??= new Bun.SQL({
        url: urls[this.url]!, ...(tls ? { tls } : {}), ...(path ? { path } : {}), max: 1, prepare: false,
        connectionTimeout: Math.max(1, Math.ceil(statementMs / 1000)),
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const late = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error(`the catalog did not answer within ${statementMs} ms`), { code: "ERR_POSTGRES_CONNECTION_TIMEOUT" })), statementMs);
        });
        return [...(await Promise.race([sql.unsafe(text, params), late]) as unknown as Record<string, string | null>[])];
      } catch (e) {
        const code = (e as { code?: unknown } | null)?.code;
        // A server that answered keeps its connection; anything else gets a new one next time.
        if (code !== "ERR_POSTGRES_SERVER_ERROR") {
          this.sql = null;
          void sql.close({ timeout: 0 }).catch(() => {});
        }
        if (code === "ERR_POSTGRES_TLS_NOT_AVAILABLE" && this.url < urls.length - 1) {
          this.url++;
          continue;
        }
        throw e;
      } finally {
        clearTimeout(timer);
      }
    }
  }

  private async prepare(): Promise<void> {
    const [there] = await this.query(`SELECT (to_regclass('${LEASE_TABLE}') IS NOT NULL)::text AS there,
      EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('${LEASE_TABLE}') AND attname = 'dead' AND NOT attisdropped)::text AS listed`);
    if (there?.there === "true" && there.listed !== "true") await this.query(LEASE_UPGRADE);
    if (there?.there !== "true") {
      try {
        await this.query(LEASE_DDL);
      } catch (e) {
        // Two that make it at once: the loser is told the name is taken, and the table is there.
        if (!["23505", "42P07", "42710"].includes(sqlState(e))) throw e;
      }
    }
    await this.letRead();
  }

  /** Give the reader logins what they lack to read the lake: without it, pg_dump (croft backup) and a reader's own
   *  commands are refused the tables a writer makes, where no one set default privileges. croft sets none itself: they
   *  would cover whatever else the writer's login ever makes there. So this runs as the lease is taken, at each renewal,
   *  after a commit that made or altered a table and as it is given up, for DuckLake makes a table for each new table of the lake. One question when nothing is
   *  lacking. A login that is not there fails no command: who reads says it. */
  private async letRead(): Promise<void> {
    for (const reader of this.start.readers) {
      const [lacks] = await this.ifAllowed(UNREAD, [reader]);
      if (lacks?.unread) await this.ifAllowed(`GRANT SELECT ON ${lacks.unread} TO "${reader.replaceAll('"', '""')}"`);
    }
  }

  /** A statement whose refusal by the server is no failure: it then has no rows. */
  private async ifAllowed(text: string, params: unknown[] = []): Promise<Record<string, string | null>[]> {
    try {
      return await this.query(text, params);
    } catch (e) {
      if ((e as { code?: unknown } | null)?.code !== "ERR_POSTGRES_SERVER_ERROR") throw e;
      return [];
    }
  }

  private async holder(name: string): Promise<LeaseHolder | null> {
    const [r] = await this.query(HOLDER, [name]);
    if (!r) return null;
    return {
      holder: r.holder!, fence: Number(r.fence), runId: r.run_id ?? null, what: r.what!, host: r.host!,
      since: new Date(Number(r.taken) * 1000).toISOString().replace(".000Z", "Z"), heldS: Number(r.held), leftS: Number(r.left),
    };
  }

  /** Renew now. False when the row is not this holder's any more. */
  private async renew(): Promise<boolean> {
    const mine = this.mine!;
    const sent = { wall: Date.now(), mono: performance.now() };
    const rows = await this.query(RENEW, [mine.name, mine.holder, mine.fence, this.start.ttlMs]);
    if (!rows.length) return false;
    this.last = sent;
    return true;
  }

  /** How long since the last renewal that answered was sent. Both clocks: one stops while a Mac sleeps, the other can be set. */
  private quiet(): number {
    return Math.max(Date.now() - this.last.wall, performance.now() - this.last.mono);
  }

  private holdNow(mine: Mine, sent: { wall: number; mono: number }): void {
    this.mine = mine;
    this.last = sent;
    this.schedule(this.start.renewMs);
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.beat(), ms);
  }

  private drop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.mine = null;
  }

  /** The lease is gone. A croft still running long after is stuck: a database step that never returns. */
  private gone(): void {
    this.drop();
    const after = this.start.killParentAfterMs;
    if (after === undefined || this.doomed) return;
    this.doomed = true;
    const parent = process.ppid;
    setTimeout(() => {
      // Still its child: a parent that ended closed stdin, which ended this process first.
      if (process.ppid !== parent) return;
      this.sayWhy();
      process.kill(parent, "SIGKILL");
    }, after);
  }

  /** For whoever reads the run next: a process ended from outside says nothing of its own. */
  private sayWhy(): void {
    const { stateDir } = this.start;
    if (!stateDir || !this.runId) return;
    try {
      // What the command itself recorded as it lost the lake says what it had written; this process cannot know.
      if (readRunRecord(stateDir, this.runId, LAKE_LOST_RECORD)) return;
      writeRunRecord(stateDir, this.runId, LAKE_LOST_RECORD, {
        ...problem("LAKE_LEASE_LOST", {
          message: `run ${this.runId} may have written: look with croft status before running again. It lost its hold on the lake and could not end by itself, so croft ended it`,
          hint: "croft status shows what each asset holds: an append with no saved position and no key would load its rows again. Run it when no other machine is writing",
          details: { written: "unknown" },
        }),
        runId: this.runId,
      });
    } catch {
      // It is ended all the same.
    }
  }

  private async beat(): Promise<void> {
    const mine = this.mine;
    if (!mine) return;
    const { ttlMs, renewMs } = this.start;
    try {
      const still = await this.renew();
      if (this.mine !== mine) return;
      if (!still) {
        this.gone();
        this.say({ event: "lost", why: "taken", holder: await this.holder(mine.name).catch(() => null) });
        return;
      }
      this.say({ event: "beat" });
      this.schedule(renewMs);
      // A backup's row writes nothing. What fails here is asked again at the next beat.
      if (!mine.name.startsWith(BACKUP_PREFIX)) await this.letRead().catch(() => {});
    } catch {
      if (this.mine !== mine) return;
      // Given up before the row's time runs out, so that this croft stops before another may start.
      if (this.quiet() >= ttlMs - Math.min(renewMs, ttlMs / 4)) {
        const seconds = Math.round(this.quiet() / 1000);
        this.gone();
        this.say({ event: "lost", why: "unreached", seconds });
        return;
      }
      this.schedule(Math.min(renewMs, 2000, ttlMs / 8));
    }
  }

  async run(command: Command): Promise<Reply> {
    if (command.cmd === "take") {
      await this.prepare();
      const { name, holder, what, host, runId } = command;
      this.runId = runId;
      if (name.startsWith(BACKUP_PREFIX)) await this.query(`DELETE FROM ${LEASE_TABLE} WHERE name LIKE '${BACKUP_PREFIX}%' AND expires_at <= clock_timestamp()`);
      const sent = { wall: Date.now(), mono: performance.now() };
      const [got] = await this.query(TAKE, [name, holder, runId, what, host, this.start.ttlMs, command.replaces ?? null]);
      if (!got) return { ok: false, why: "held", holder: await this.holder(name) };
      this.holdNow({ name, holder, fence: Number(got.fence) }, sent);
      return { ok: true, fence: Number(got.fence), clean: got.clean === "true", nowMs: Number(got.now) };
    }
    if (command.cmd === "join") {
      const sent = { wall: Date.now(), mono: performance.now() };
      const rows = await this.query(RENEW, [command.name, command.holder, command.fence, this.start.ttlMs]);
      if (!rows.length) return { ok: false, why: "lost", holder: await this.holder(command.name) };
      this.holdNow({ name: command.name, holder: command.holder, fence: command.fence }, sent);
      return { ok: true, fence: command.fence, nowMs: Number(rows[0]!.now) };
    }
    if (command.cmd === "grant") {
      await this.letRead();
      return { ok: true };
    }
    if (command.cmd === "others") {
      const [r] = await this.query(`SELECT count(*)::text AS n FROM ${LEASE_TABLE} WHERE name LIKE $1 AND expires_at > clock_timestamp()`, [`${command.prefix}%`]);
      return { ok: true, others: Number(r?.n ?? 0) };
    }
    const mine = this.mine;
    if (!mine) return { ok: false, why: "lost", holder: null };
    const key = [mine.name, mine.holder, mine.fence];
    if (command.cmd === "check") {
      if (await this.renew()) return { ok: true, fence: mine.fence };
      this.gone();
      return { ok: false, why: "lost", holder: await this.holder(mine.name) };
    }
    if (command.cmd === "raise") {
      const rows = await this.query(`UPDATE ${LEASE_TABLE} SET fence = $4::bigint ${MINE} RETURNING fence::text AS fence`, [...key, command.to]);
      if (!rows.length) return { ok: false, why: "lost", holder: await this.holder(mine.name) };
      mine.fence = command.to;
      return { ok: true, fence: command.to };
    }
    if (command.cmd === "dead") {
      const [r] = await this.query(`SELECT dead FROM ${LEASE_TABLE} ${MINE}`, key);
      const dead = JSON.parse(r?.dead ?? "[]") as { runId: string; what: string; host: string; since: number }[];
      return { ok: true, dead: dead.map((d) => ({ ...d, since: new Date(d.since * 1000).toISOString() })) };
    }
    if (command.cmd === "buried") {
      await this.query(`UPDATE ${LEASE_TABLE} SET dead = NULL ${MINE}`, key);
      return { ok: true };
    }
    if (command.cmd === "tag") {
      this.runId = command.runId;
      await this.query(`UPDATE ${LEASE_TABLE} SET run_id = $4 ${MINE}`, [...key, command.runId]);
      return { ok: true };
    }
    this.drop();
    // The writer's row stays, with its number; a backup's goes. One given up with a commit that may still land is free at
    // once and not clean, so the next holder puts its number into the lake before it reads it.
    await this.query(mine.name.startsWith(BACKUP_PREFIX) ? `DELETE FROM ${LEASE_TABLE} ${MINE}`
      : `UPDATE ${LEASE_TABLE} SET expires_at = ${command.clean ? "'-infinity'" : "clock_timestamp()"} ${MINE}`, key);
    // What this command made is readable when it ends. Only once the row is given up, and not for long: the parent kills
    // this process when it has the answer, so a question still out is dropped.
    if (!mine.name.startsWith(BACKUP_PREFIX)) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.letRead().catch(() => {}), new Promise<void>((done) => { timer = setTimeout(done, RELEASE_GRANT_MS); })]);
      clearTimeout(timer);
    }
    return { ok: true };
  }
}

function sqlState(e: unknown): string {
  return String((e as { errno?: unknown } | null)?.errno ?? "");
}

async function main(): Promise<void> {
  // A Ctrl-C or a stop sent to the whole process group is the parent's to answer: it gives the lease up through this
  // process, or ends, which closes stdin.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => {});
  // Except a Ctrl-C pressed well after the first: a croft that answers its signals has ended by then, so one still here
  // is stuck. Presses closer together are one stop repeated, as run/stop.ts reads them: it may still be sending an alert.
  let first: number | null = null;
  const parent = process.ppid;
  process.on("SIGINT", () => {
    if (first === null) first = performance.now();
    else if (performance.now() - first >= FORCE_AFTER_MS) setTimeout(() => { if (process.ppid === parent) process.kill(parent, "SIGKILL"); }, 1000);
  });
  const write = (line: unknown) => process.stdout.write(`${JSON.stringify(line)}\n`);
  let keeper: Keeper | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  let text = "";
  process.stdin.on("data", (chunk) => {
    text += String(chunk);
    for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n")) {
      const line = JSON.parse(text.slice(0, end)) as KeeperStart | (Command & { id: number });
      text = text.slice(end + 1);
      if (!("id" in line)) {
        keeper = new Keeper(line, write);
        continue;
      }
      // One command at a time, in order.
      chain = chain.then(async () => {
        try {
          write({ id: line.id, ...(await keeper!.run(line)) });
        } catch (e) {
          const err = e as { code?: unknown; message?: unknown };
          write({ id: line.id, ok: false, why: "error", code: typeof err?.code === "string" ? err.code : null, message: String(err?.message ?? e).split("\n")[0]!.slice(0, 300) });
        }
      });
    }
  });
  process.stdin.on("end", () => process.exit(0));
}

if (import.meta.main) await main();
