// The lease of a Postgres lake (db/lake-lease.ts, DESIGN.md D215): one machine writes at a time. Each "machine" is a
// project folder of its own (its own .croft) naming the same lake, and each command is a real croft process, against a
// real Postgres and a test bucket. Times are shortened by CROFT_TEST_LEASE.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupProjects, until } from "../run/testkit.ts";
import { delayProxy } from "./delay-proxy-testkit.ts";
import { codes, croft, killRunning, leaseRow as leaseRowOf, type Machine, machine as makeMachine, rows, run, signal, start, tree } from "./lease-machines-testkit.ts";
import { paidApi } from "./lease-testkit.ts";
import { lakeRigReady, type LakeRig, READER_LOGIN, rigConnection, type RigLake, startLakeRig, WRITER_LOGIN } from "./lake-testkit.ts";
import { LEASE_TIMES } from "./lake-lease.ts";
import { forgetLostLeases } from "./lease-lost.ts";
import { closeAllWarehouses, type DuckWarehouse, openWarehouse } from "./warehouse.ts";

const ready = lakeRigReady();
if (!ready.ready) console.warn(`[lake-lease.test] SKIPPING the lease tests: ${ready.skipReason}`);
const maybe = ready.ready ? test : test.skip;

/** A lease of 4 s renewed every 500 ms, asked for every 100 ms while another has it. */
const TIMES = "4000,500,100";
const made: string[] = [];
const api = paidApi();

let rig: LakeRig;
beforeAll(async () => {
  if (ready.ready) rig = await startLakeRig();
}, 120_000);
/** A test that failed leaves nothing held for the next. */
afterEach(() => {
  api.release();
  killRunning();
});
afterAll(async () => {
  await closeAllWarehouses();
  api.stop();
  await rig?.stop();
  cleanupProjects();
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const machine = (lake: RigLake, id: string, assets: string[], env: Record<string, string> = {}): Machine =>
  makeMachine({ api, extensionDir: ready.dir, times: TIMES }, lake, id, assets, env);
const leaseRow = (lake: RigLake) => leaseRowOf(rig, lake);

describe("two machines and one lake", () => {
  maybe("both at once: one runs, the other waits and says for whom, and no page is asked for twice", async () => {
    const lake = await rig.lake();
    api.feed("pages", { total: 4 });
    const [a, b] = [machine(lake, "a", ["pages"]), machine(lake, "b", ["pages"])];
    const release = api.hold();
    const first = run(a);
    await until(() => api.asked("pages").length === 1, 60_000);
    const second = run(b);
    await until(() => second.out().includes("waiting for the lake"), 60_000);
    expect(second.out()).toMatch(/waiting for the lake: a run by hand(?: \(r_[^)]*\))? on \S+ has held it since 20\d\d-[\d-]+T[\d:]+Z/);
    expect(api.asked("pages"), "the waiting machine asked the source nothing").toEqual([0]);
    release();
    const [one, two] = await Promise.all([first.done, second.done]);
    expect(one.code, one.stdout).toBe(0);
    expect(two.code, two.stdout).toBe(0);
    // The second read the first one's cursor, and asked only for what came after it.
    expect(api.asked("pages")).toEqual([0, 4]);
    expect(await rows(a, "pages")).toEqual([4, 4]);
    expect((await leaseRow(lake))!.live, "the last run gave the lake up").toBe(false);
  }, 180_000);

  maybe("--no-wait is refused while another machine writes, naming it; a delete waits for it", async () => {
    const lake = await rig.lake();
    api.feed("invoices", { total: 3 });
    const [a, b] = [machine(lake, "a", ["invoices"]), machine(lake, "b", ["invoices"])];
    expect((await run(a).done).code).toBe(0);
    api.feed("invoices", { total: 5 });
    const release = api.hold();
    const first = run(a);
    await until(() => api.asked("invoices").length === 2, 60_000);
    const second = await run(b, "--no-wait").done;
    expect(second.code, second.stdout).toBe(4);
    const [busy] = second.json!.problems;
    expect(busy.code).toBe("DB_BUSY");
    expect(busy.message).toMatch(/is held by a run by hand(?: \(r_[^)]*\))? on \S+, since 20\d\d-/);
    expect(busy.hint).toContain("one machine writes a lake at a time");
    const asked = await croft(b, "delete", "invoices");
    expect(asked.code, asked.stdout).toBe(5);
    const removal = start(b, "confirm", asked.json!.confirmation.token);
    await until(() => removal.out().includes("waiting for the lake"), 60_000);
    release();
    expect((await first.done).code).toBe(0);
    // The rows changed while it waited, so the yes is asked for again: nothing was deleted unseen.
    const removed = await removal.done;
    expect(codes(removed), removed.stdout).toEqual(["CONFIRMATION_STALE"]);
    expect(await rows(a, "invoices")).toEqual([5, 5]);
    expect(api.asked("invoices")).toEqual([0, 3]);
  }, 180_000);

  maybe("a killed holder: the other takes over when the lease has run out, and loads what was not committed once", async () => {
    const lake = await rig.lake();
    api.feed("notes", { total: 4 });
    const [a, b] = [machine(lake, "a", ["notes"]), machine(lake, "b", ["notes"])];
    const release = api.hold();
    const first = run(a);
    await until(() => api.asked("notes").length === 1, 60_000);
    // The run dies without a word, and with it the process that renews for it.
    for (const p of tree(first.pid)) signal(p, "SIGKILL");
    await first.done;
    release();
    expect((await leaseRow(lake))!.live, "a killed holder's lease still runs").toBe(true);
    const second = await run(b).done;
    expect(second.code, second.stdout).toBe(0);
    expect((await leaseRow(lake))!.fence).toBe(2);
    expect(await rows(b, "notes")).toEqual([4, 4]);
  }, 180_000);

  maybe("a holder frozen past its lease, then woken, commits nothing and says it lost the lake", async () => {
    const lake = await rig.lake();
    api.feed("readings", { total: 4 });
    const [a, b] = [machine(lake, "a", ["readings"]), machine(lake, "b", ["readings"])];
    const release = api.hold();
    const first = run(a);
    await until(() => api.asked("readings").length === 1, 60_000);
    const stopped = tree(first.pid);
    expect(stopped.length, "the launcher, the run and its lease's keeper").toBe(3);
    // As a laptop's lid does: the run and the process that renews for it both stop.
    for (const p of stopped) signal(p, "SIGSTOP");
    release();
    const second = await run(b).done;
    expect(second.code, second.stdout).toBe(0);
    expect(await rows(b, "readings")).toEqual([4, 4]);
    for (const p of stopped) signal(p, "SIGCONT");
    const woke = await first.done;
    expect(woke.code, woke.stdout).toBe(4);
    expect(codes(woke)).toContain("LAKE_LEASE_LOST");
    expect(await rows(b, "readings"), "none of the woken run's rows landed").toEqual([4, 4]);
  }, 180_000);

  maybe("a holder cut off from the catalog stops fetching and says so", async () => {
    const lake = await rig.lake();
    const proxy = delayProxy(rig.pg.port);
    api.feed("stream", { total: 4 });
    api.hold();
    const a = machine({ ...lake, block: { ...lake.block, catalog: { ...(lake.block.catalog as object), port: proxy.port } } }, "a", ["stream"]);
    const first = run(a);
    await until(() => api.asked("stream").length === 1, 60_000);
    proxy.stop();
    // The source has not answered and never will: the run ends the request itself.
    const out = await first.done;
    expect(out.code, out.stdout).toBe(4);
    expect(codes(out)).toContain("LAKE_LEASE_LOST");
  }, 180_000);

  maybe("a machine whose clock is an hour out waits and takes over just the same", async () => {
    const lake = await rig.lake();
    api.feed("pings", { total: 4 });
    const dir = mkdtempSync(join(tmpdir(), "croft-clock-"));
    made.push(dir);
    const shift = (ms: number) => {
      const file = join(dir, `shift${ms}.ts`);
      writeFileSync(file, `const real = Date.now.bind(Date); const Real = Date;
Date.now = () => real() + ${ms};
globalThis.Date = class extends Real { constructor(...a: any[]) { if (a.length) super(...(a as [number])); else super(real() + ${ms}); } static now() { return real() + ${ms}; } } as DateConstructor;
`);
      return { BUN_OPTIONS: `--preload ${file}` };
    };
    const ahead = machine(lake, "a", ["pings"], shift(3_600_000));
    const behind = machine(lake, "b", ["pings"], shift(-3_600_000));
    const release = api.hold();
    const first = run(behind);
    await until(() => api.asked("pings").length === 1, 60_000);
    // A clock an hour ahead would call the other's lease long over.
    const second = await run(ahead, "--no-wait").done;
    expect(second.code, second.stdout).toBe(4);
    expect(codes(second)).toContain("DB_BUSY");
    release();
    expect((await first.done).code).toBe(0);
    const after = await run(ahead).done;
    expect(after.code, after.stdout).toBe(0);
    expect(await rows(ahead, "pings")).toEqual([4, 4]);
  }, 180_000);

  maybe("the machine whose run was killed takes the lake back at once, without waiting for the lease to run out", async () => {
    const lake = await rig.lake();
    api.feed("visits", { total: 4 });
    // A lease of a minute: only taking it back lets --no-wait through.
    const a = machine(lake, "a", ["visits"], { CROFT_TEST_LEASE: "60000,500,100" });
    const release = api.hold();
    const first = run(a);
    await until(() => api.asked("visits").length === 1, 60_000);
    for (const p of tree(first.pid)) signal(p, "SIGKILL");
    await first.done;
    release();
    const again = await run(a, "--no-wait").done;
    expect(again.code, again.stdout).toBe(0);
    expect(await rows(a, "visits")).toEqual([4, 4]);
  }, 180_000);

  maybe("another machine of the same host name, on a state folder both mount, is not taken for this one", async () => {
    const lake = await rig.lake();
    api.feed("tides", { total: 4 });
    const a = machine(lake, "a", ["tides"], { CROFT_TEST_LEASE: "60000,500,100" });
    const release = api.hold();
    const first = run(a);
    await until(() => api.asked("tides").length === 1, 60_000);
    for (const p of tree(first.pid)) signal(p, "SIGKILL");
    await first.done;
    release();
    const other = await start({ ...a, env: { ...a.env, CROFT_MACHINE_ID: "elsewhere" } }, "run", "--foreground", "--no-wait").done;
    expect(other.code, other.stdout).toBe(4);
    expect(codes(other)).toContain("DB_BUSY");
    expect((await run(a, "--no-wait").done).code).toBe(0);
  }, 180_000);

  /** The lake as a 0.6 writer left it: no lease table, and no history. */
  async function asLeftBy06(lake: RigLake, id: string): Promise<void> {
    const root = mkdtempSync(join(tmpdir(), "croft-06-"));
    made.push(root);
    const stateDir = join(root, ".croft");
    mkdirSync(stateDir, { recursive: true });
    const w = openWarehouse({ path: join(root, "warehouse.duckdb"), mode: "read_write", timezone: "UTC", root, stateDir, isTTY: false, register: false, lake: rigConnection(rig, lake, { stateDir, extensionDir: ready.dir }) });
    const before = process.env.CROFT_MACHINE_ID;
    process.env.CROFT_MACHINE_ID = id;
    try {
      await w.write("as 0.6 left it", async (tx) => {
        await tx.exec("DROP TABLE _croft.history");
        await tx.exec("DROP TABLE IF EXISTS _croft.confirmations");
      }, { runId: "r_06" });
    } finally {
      if (before === undefined) delete process.env.CROFT_MACHINE_ID;
      else process.env.CROFT_MACHINE_ID = before;
      await w.close();
    }
    await rig.pg.sql("DROP TABLE public.croft_lease", lake.db);
  }

  for (const defaults of [true, false]) {
    maybe(`a writer that may not create in public, a lake of 0.6 and a reader ${defaults ? "with" : "without"} default privileges: the statements it is told are all it takes`, async () => {
      const lake = await rig.lake();
      api.feed("gauge", { total: 2 });
      const a = machine(lake, "a", ["gauge"]);
      expect((await run(a).done).code).toBe(0);
      await asLeftBy06(lake, "a");
      if (!defaults) await rig.pg.sql(`ALTER DEFAULT PRIVILEGES FOR ROLE "${WRITER_LOGIN.user}" IN SCHEMA public REVOKE SELECT ON TABLES FROM "${READER_LOGIN.user}"`, lake.db);
      // In a database that is someone else's.
      await rig.pg.sql(`ALTER DATABASE ${lake.db} OWNER TO postgres`);
      await rig.pg.sql(`REVOKE CREATE ON SCHEMA public FROM PUBLIC, pg_database_owner, "${WRITER_LOGIN.user}"`, lake.db);
      const refused = await run(a).done;
      expect(refused.code, refused.stdout).not.toBe(0);
      const statement = /run, once: (.*) \(croft docs lake\)$/.exec(refused.json!.problems[0].hint as string)?.[1];
      expect(statement, refused.stdout).toStartWith(`GRANT CREATE ON SCHEMA public TO "${WRITER_LOGIN.user}";`);
      await rig.pg.sql(statement!, lake.db);
      const again = await run(a).done;
      expect(again.code, again.stdout).toBe(0);
      expect(codes(again)).not.toContain("LAKE_HISTORY_UNSENT");
      // DuckLake makes a table there for an asset the lake has not had, too.
      api.feed("ebb", { total: 2 });
      cpSync(join(machine(lake, "b", ["ebb"]).root, "assets/ebb.ts"), join(a.root, "assets/ebb.ts"));
      const more = await run(a).done;
      expect(more.code, more.stdout).toBe(0);
      expect(codes(more)).not.toContain("LAKE_HISTORY_UNSENT");
      // The reader: every table the writer has made, a query, another machine's look at the history, and a backup.
      expect(await rig.pg.sql(`SELECT string_agg(relname, ', ') FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND NOT has_table_privilege('${READER_LOGIN.user}', oid, 'SELECT')`, lake.db)).toBe("");
      const read = await croft(a, "query", "select count(*) from ebb");
      expect(read.code, read.stdout).toBe(0);
      const other = await croft(machine(lake, "c", ["gauge"]), "status");
      expect(other.code, other.stdout).toBe(0);
      const backup = await croft(a, "backup");
      expect(backup.code, backup.stdout).toBe(0);
    }, 180_000);
  }

  maybe("a lease table made before it listed dead holders gets the column, and one croft may not change is said with the statement", async () => {
    const lake = await rig.lake();
    api.feed("swell", { total: 2 });
    const a = machine(lake, "a", ["swell"]);
    expect((await run(a).done).code).toBe(0);
    // As main made it between the lease and the history (2f627cd).
    await rig.pg.sql("ALTER TABLE public.croft_lease DROP COLUMN dead", lake.db);
    const upgraded = await run(a).done;
    expect(upgraded.code, upgraded.stdout).toBe(0);
    expect((await start(a, "maintain").done).code).toBe(0);
    await rig.pg.sql(`ALTER TABLE public.croft_lease DROP COLUMN dead; ALTER TABLE public.croft_lease OWNER TO postgres; GRANT SELECT, INSERT, UPDATE, DELETE ON public.croft_lease TO "${WRITER_LOGIN.user}"`, lake.db);
    const refused = await run(a).done;
    expect(refused.code, refused.stdout).not.toBe(0);
    const statement = /run, once: (.*) \(croft docs lake\)$/.exec(refused.json!.problems[0].hint as string)?.[1];
    expect(statement, refused.stdout).toBe("ALTER TABLE public.croft_lease ADD COLUMN IF NOT EXISTS dead text;");
    await rig.pg.sql(statement!, lake.db);
    const again = await run(a).done;
    expect(again.code, again.stdout).toBe(0);
  }, 180_000);

  maybe("two runs of one machine share the lease, and the last one gives it up", async () => {
    const lake = await rig.lake();
    api.feed("alpha", { total: 2 });
    api.feed("beta", { total: 2 });
    const a = machine(lake, "a", ["alpha", "beta"]);
    const release = api.hold();
    const first = run(a, "alpha");
    await until(() => api.asked("alpha").length === 1, 60_000);
    const second = run(a, "beta");
    await until(() => api.asked("beta").length === 1, 60_000);
    expect((await leaseRow(lake))!.fence).toBe(1);
    release();
    const done = await Promise.all([first.done, second.done]);
    for (const r of done) expect(r.code, r.stdout).toBe(0);
    expect((await leaseRow(lake))!.live).toBe(false);
    expect(existsSync(join(a.stateDir, "lake-lease.json"))).toBe(false);
  }, 180_000);

  maybe("a run warns when a croft that takes no turns wrote since this machine's last write", async () => {
    const lake = await rig.lake();
    api.feed("orders", { total: 3 });
    const a = machine(lake, "a", ["orders"]);
    expect(codes(await run(a).done)).toEqual([]);
    // As a croft before the lease writes: another machine's record, and no turn taken.
    const root = mkdtempSync(join(tmpdir(), "croft-old-"));
    made.push(root);
    const stateDir = join(root, ".croft");
    mkdirSync(stateDir, { recursive: true });
    const old = openWarehouse({ path: join(root, "warehouse.duckdb"), mode: "read_write", timezone: "UTC", root, stateDir, isTTY: false, register: false, lake: rigConnection(rig, lake, { stateDir, extensionDir: ready.dir }) });
    const before = process.env.CROFT_MACHINE_ID;
    process.env.CROFT_MACHINE_ID = "old";
    try {
      await old.write("an older croft", (tx) => tx.exec("CREATE TABLE other (a INTEGER)"), { runId: "r_old" });
    } finally {
      if (before === undefined) delete process.env.CROFT_MACHINE_ID;
      else process.env.CROFT_MACHINE_ID = before;
      await old.close();
    }
    api.feed("orders", { total: 4 });
    const second = await run(a).done;
    expect(second.code, second.stdout).toBe(0);
    const [warning] = second.json!.problems.filter((p: { code: string }) => p.code === "LAKE_OTHER_WRITER");
    expect(warning, second.stdout).toMatchObject({ severity: "warning" });
    expect(warning.message).toContain("without taking turns");
    expect(warning.message).toContain("(run r_old)");
    // Said once: that write is behind this machine's now.
    api.feed("orders", { total: 5 });
    expect(codes(await run(a).done)).toEqual([]);
  }, 180_000);

  maybe("the read-only login can read the table, so that pg_dump can: croft backup of the lake works", async () => {
    const lake = await rig.lake();
    api.feed("items", { total: 2 });
    const a = machine(lake, "a", ["items"]);
    expect((await run(a).done).code).toBe(0);
    expect(await rig.pg.sql(`SELECT has_table_privilege('${READER_LOGIN.user}', 'public.croft_lease', 'SELECT')`, lake.db)).toBe("t");
    const backup = await croft(a, "backup");
    expect(backup.code, backup.stdout).toBe(0);
    expect(await rig.pg.sql("SELECT count(*) FROM public.croft_lease WHERE name LIKE 'backup:%'", lake.db), "a backup's row goes with it").toBe("0");
  }, 180_000);
});

describe("the fence at the commit", () => {
  interface Writer { w: DuckWarehouse; stateDir: string }

  /** A writing warehouse on the lake whose lease renews only after `renewMs`: it does not notice by itself. */
  function writer(lake: RigLake, o: { beforeLakeCommit?: (a: { attempt: number; tag: string }) => void | Promise<void> } = {}): Writer {
    const root = mkdtempSync(join(tmpdir(), "croft-fence-"));
    made.push(root);
    const stateDir = join(root, ".croft");
    mkdirSync(stateDir, { recursive: true });
    const password = encodeURIComponent(WRITER_LOGIN.password);
    const connection = {
      ...rigConnection(rig, lake, { stateDir, extensionDir: ready.dir }),
      lease: () => ({
        stateDir, label: "the lake", writer: WRITER_LOGIN.user, readers: [READER_LOGIN.user], times: { ...LEASE_TIMES, pollMs: 100 },
        client: { urls: [`postgres://${WRITER_LOGIN.user}:${password}@127.0.0.1:${rig.pg.port}/${lake.db}?sslmode=disable`] },
      }),
    };
    const w = openWarehouse({ path: join(root, "warehouse.duckdb"), mode: "read_write", timezone: "UTC", root, stateDir, lake: connection, isTTY: false, register: false, ...o });
    return { w, stateDir };
  }
  /** As a holder that is away past its time leaves the row: run out, not given up. */
  const expire = (lake: RigLake) => rig.pg.sql("UPDATE public.croft_lease SET expires_at = clock_timestamp()", lake.db);
  const snapshots = async (lake: RigLake) => Number(await rig.pg.sql("SELECT count(*) FROM public.ducklake_snapshot", lake.db));
  const values = (w: DuckWarehouse) => w.read(async (db) => (await db.all<{ a: number }>("SELECT a FROM t ORDER BY a")).map((r) => Number(r.a)), { purpose: "test" });

  maybe("a command that lost the lake does not take it again, whoever in it asks", async () => {
    const lake = await rig.lake();
    const a = writer(lake);
    const held = await a.w.holdLease({ what: "a run by hand" });
    await a.w.write("make", (tx) => tx.exec("CREATE TABLE t (a INTEGER)"), { runId: "r_a" });
    held!.lose({ holder: null });
    // Free to be taken: nothing but the refusal stands between the command and the lake.
    await expire(lake);
    const before = await snapshots(lake);
    await expect(a.w.write("again", (tx) => tx.exec("INSERT INTO t VALUES (1)"), { runId: "r_a" })).rejects.toMatchObject({ code: "LAKE_LEASE_LOST" });
    await expect(a.w.holdLease({ what: "a run by hand" })).rejects.toMatchObject({ code: "LAKE_LEASE_LOST" });
    expect(await snapshots(lake)).toBe(before);
    forgetLostLeases();
  }, 120_000);

  maybe("an earlier holder's next write is refused and lands nothing", async () => {
    const lake = await rig.lake();
    const a = writer(lake);
    const held = await a.w.holdLease({ what: "a run by hand" });
    await a.w.write("make", (tx) => tx.exec("CREATE TABLE t (a INTEGER)"), { runId: "r_a" });
    await expire(lake);
    const b = writer(lake);
    const other = await b.w.holdLease({ what: "a scheduled run" });
    await b.w.write("b", (tx) => tx.exec("INSERT INTO t VALUES (2)"), { runId: "r_b" });
    await expect(a.w.write("a", (tx) => tx.exec("INSERT INTO t VALUES (1)"), { runId: "r_a" })).rejects.toMatchObject({ code: "LAKE_LEASE_LOST" });
    expect(await values(b.w)).toEqual([2]);
    await held!.release();
    await other!.release();
  }, 120_000);

  maybe("a transaction open while a new holder takes the lake conflicts, is tried again and commits nothing", async () => {
    const lake = await rig.lake();
    let gate: { reached: () => void; open: Promise<void> } | null = null;
    const attempts: number[] = [];
    const a = writer(lake, {
      async beforeLakeCommit({ attempt }) {
        if (!gate) return;
        attempts.push(attempt);
        gate.reached();
        await gate.open;
      },
    });
    const held = await a.w.holdLease({ what: "a run by hand" });
    await a.w.write("make", (tx) => tx.exec("CREATE TABLE t (a INTEGER)"), { runId: "r_a" });
    const reached = Promise.withResolvers<void>();
    const open = Promise.withResolvers<void>();
    gate = { reached: () => reached.resolve(), open: open.promise };
    // It has read the number, its own, and is about to commit.
    const late = a.w.write("late", (tx) => tx.exec("INSERT INTO t VALUES (1)"), { runId: "r_a" }).then(() => "committed", (e) => e.code as string);
    await reached.promise;
    await expire(lake);
    const b = writer(lake);
    const other = await b.w.holdLease({ what: "a scheduled run" });
    open.resolve();
    expect(await late).toBe("LAKE_LEASE_LOST");
    expect(attempts, "the refused commit was not made by a later attempt").toEqual([0]);
    expect(await values(b.w)).toEqual([]);
    await held!.release();
    await other!.release();
  }, 120_000);

  maybe("a holder takes the lake with a commit of its own only after one that did not give the lease up", async () => {
    const lake = await rig.lake();
    const a = writer(lake);
    const first = await a.w.holdLease({ what: "a run by hand" });
    await a.w.write("make", (tx) => tx.exec("CREATE TABLE t (a INTEGER)"), { runId: "r_a" });
    await first!.release();
    const before = await snapshots(lake);
    const b = writer(lake);
    const second = await b.w.holdLease({ what: "a scheduled run" });
    expect(await snapshots(lake), "after a clean release nothing is on the way").toBe(before);
    await expire(lake);
    const c = writer(lake);
    const third = await c.w.holdLease({ what: "a run by hand" });
    expect(await snapshots(lake)).toBe(before + 1);
    await second!.release();
    await third!.release();
  }, 120_000);

  maybe("a lake that is ahead of its lease table, as after a restore, is taken with a higher number and locks nobody out", async () => {
    const lake = await rig.lake();
    const a = writer(lake);
    const first = await a.w.holdLease({ what: "a run by hand" });
    await a.w.write("make", (tx) => tx.exec("CREATE TABLE t (a INTEGER)"), { runId: "r_a" });
    await a.w.write("ahead", (tx) => tx.exec("UPDATE _croft.meta SET value = '41' WHERE key = 'lease.fence'"), { runId: "r_a" }).catch(() => {});
    await first!.release();
    await rig.pg.sql("DROP TABLE public.croft_lease", lake.db);
    const b = writer(lake);
    const lease = await b.w.holdLease({ what: "a scheduled run" });
    await b.w.write("b", (tx) => tx.exec("INSERT INTO t VALUES (2)"), { runId: "r_b" });
    expect(await values(b.w)).toEqual([2]);
    expect(lease!.fence).toBeGreaterThan(1);
    await lease!.release();
  }, 120_000);
});
