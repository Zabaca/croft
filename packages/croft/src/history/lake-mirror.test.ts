// Filling the mirror from the lake (history/lake-mirror.ts, D212): a machine with an empty state folder, two machines
// taking turns, a lake that cannot be reached and a bucket that is off. Each "machine" is a project folder of its own
// (its own .croft) naming the same lake, with its own CROFT_MACHINE_ID, against a real Postgres and a test bucket.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { cli, cleanup, makeProject, type CliResult, writeFiles } from "../cli/commands/inspect-testkit.ts";
import { delayProxy } from "../db/delay-proxy-testkit.ts";
import { droppingPort } from "../db/dropping-port-testkit.ts";
import { lakeRigReady, type LakeRig, READER_LOGIN, type RigLake, startLakeRig, useLake, WRITER_LOGIN } from "../db/lake-testkit.ts";
import { closeAllWarehouses } from "../db/warehouse.ts";
import { PARTIAL_COMMIT } from "../load/partial.ts";
import { ProjectEnv } from "../project/env.ts";
import { loadProject } from "../project/root.ts";
import { executeRun } from "../run/runner.ts";
import type { ScheduledFailure } from "../schedule/notify.ts";
import { projectTick } from "../schedule/tick.ts";
import { RunsDb } from "./runs-db.ts";

const ready = lakeRigReady();
if (!ready.ready) console.warn(`[lake-mirror.test] SKIPPING the lake mirror tests: ${ready.skipReason}`);
const maybe = ready.ready ? test : test.skip;

let rig: LakeRig;
beforeAll(async () => {
  if (ready.ready) rig = await startLakeRig();
}, 120_000);
afterAll(async () => {
  await closeAllWarehouses();
  await rig?.stop();
  await cleanup();
});

/** An API with a cursor: as many items as files/count.txt says, those after `since`. */
const ITEMS = `import { ingest } from "@zabaca/croft";
import { readFileSync } from "node:fs";
import { join } from "node:path";
export default ingest({
  description: "items",
  key: "id",
  incremental: "seq",
  async *rows({ since }) {
    const count = Number(readFileSync(join(import.meta.dir, "../files/count.txt"), "utf8"));
    const from = since === undefined ? 0 : Number(since);
    const rows = Array.from({ length: count }, (_, i) => ({ id: i + 1, seq: i + 1, kind: i % 2 ? "a" : "b" })).filter((r) => r.seq > from);
    if (rows.length) yield rows;
  },
});
`;
const TOTALS = "-- description: items by kind\n-- key: kind\nSELECT kind, count(*) AS n FROM items GROUP BY kind\n";
/** An incremental transform that makes requests, so the cost guard counts its pending rows. */
const LABELS = `import { transform } from "@zabaca/croft";
export default transform({
  inputs: ["items"],
  key: "id",
  incremental: true,
  confirmAbove: 5,
  async *rows({ newRows }) {
    if (Date.now() === 0) await fetch("http://127.0.0.1:9");
    for await (const row of newRows("items")) yield [{ id: row.id, label: "item " + row.id }];
  },
});
`;

/** A source with 6 items that, once files/down exists, gives a page more and stops answering. */
const FEED = `import { fail, ingest } from "@zabaca/croft";
import { existsSync } from "node:fs";
import { join } from "node:path";
export default ingest({
  key: "id", incremental: "seq", allowFailure: true,
  async *rows({ since }) {
    const down = existsSync(join(import.meta.dir, "../files/down"));
    const from = since === undefined ? 0 : Number(since);
    const page = (first, n) => Array.from({ length: n }, (_, i) => ({ id: first + i, seq: first + i }));
    if (!down) {
      if (from < 6) yield page(1, 6);
      return;
    }
    yield page(from + 1, 8);
    fail("SOURCE_UNAVAILABLE", "the source is down");
  },
});
`;

const FILES: Record<string, string> = {
  "files/count.txt": "4", "assets/items.ts": ITEMS, "assets/item_totals.sql": TOTALS, "assets/item_labels.ts": LABELS,
};

interface Machine { root: string; stateDir: string; env: Record<string, string> }

function machine(lake: RigLake, id: string, from?: Machine): Machine {
  const p = makeProject({ files: from ? {} : FILES });
  if (from) for (const d of ["assets", "files"]) cpSync(join(from.root, d), join(p.root, d), { recursive: true });
  useLake(p.root, { block: lake.block, env: lake.env });
  // A run that fails retries at once: the delays are not what these tests are about.
  return { root: p.root, stateDir: p.stateDir, env: { CROFT_EXTENSION_DIR: ready.dir, CROFT_MACHINE_ID: id, CROFT_RETRY_DELAYS: "0,0", ...lake.env } };
}

/** The lake as a machine reaches it through a proxy on `port`. */
const through = (lake: RigLake, port: number): RigLake => ({ ...lake, block: { ...lake.block, catalog: { ...(lake.block.catalog as object), port } } });
const latestSnapshot = (lake: RigLake) => rig.pg.sql("SELECT max(snapshot_id) FROM ducklake_snapshot", lake.db);

/** The same folder on a machine that starts empty: no state folder at all. */
const forget = (m: Machine) => rmSync(m.stateDir, { recursive: true, force: true });

const croft = (m: Machine, ...argv: string[]): Promise<CliResult> => cli([...argv, "--json"], { cwd: m.root, env: m.env });
const run = async (m: Machine, ...argv: string[]): Promise<CliResult> => {
  const r = await croft(m, "run", ...argv, "--foreground");
  expect(r.exit, r.stdout).toBe(0);
  return r;
};

const steps = (r: CliResult): { asset: string; action?: string; status?: string; reason: string; reasons?: string[] }[] => r.json.data.steps;
const plan = async (m: Machine) => {
  const r = await croft(m, "run", "--dry-run");
  expect(r.exit, r.stdout).toBe(0);
  return steps(r).map((s) => ({ ...s }));
};
const ran = (r: CliResult) => steps(r).map((s) => [s.asset, s.status]).sort();
const assets = async (m: Machine) => {
  const r = await croft(m, "status");
  expect(r.exit, r.stdout).toBe(0);
  const rows: { asset: string; status: string; rows: number | null; stale: boolean; staleReasons: string[]; lastRun: any }[] = r.json.data.assets;
  return new Map(rows.map((a) => [a.asset, a]));
};

describe("a lake project on a machine that starts empty", () => {
  maybe("plans, shows and runs as a machine with its history does: nothing is built again and the cursor continues", async () => {
    const a = machine(await rig.lake(), "machine-a");
    await run(a);
    const planned = await plan(a);
    const shown = await assets(a);
    const again = await run(a);
    expect(ran(again)).toMatchObject([["item_labels", "skipped"], ["item_totals", "skipped"], ["items", expect.any(String)]]);
    const kept = await assets(a);

    forget(a);
    expect(await plan(a)).toEqual(planned);
    forget(a);
    const fresh = await assets(a);
    for (const [name, was] of shown) {
      const now = fresh.get(name)!;
      expect([name, now.status, now.rows, now.stale]).toEqual([name, was.status, was.rows, false]);
      // The lake has the run's record (D216): a machine that starts empty names it.
      expect(now.lastRun).toMatchObject({ runId: kept.get(name)!.lastRun.runId, status: "ok" });
      expect(now.lastRun.elsewhere).toBeUndefined();
    }
    forget(a);
    // The step is there; a good step's log stayed on the machine that wrote it, and it says so.
    const logs = await croft(a, "logs", "items");
    expect([logs.json.data.steps.map((s: any) => [s.status, s.log]), logs.json.data.note]).toEqual(
      [[["ok", null]], "of another machine's run only a failed step's last log lines are kept in the lake; the rest of its logs stay there"]);
    forget(a);
    const rerun = await run(a);
    expect(ran(rerun)).toEqual(ran(again));
    expect(rerun.json.data.steps.find((s: any) => s.asset === "items").cursor.sinceUsed).toBeDefined();
    expect(rerun.json.data.steps.find((s: any) => s.asset === "items").rows.in).toBeLessThan(4);
  }, 180_000);

  maybe("finds what changed whichever machine wrote last, and two machines taking turns see each other's writes", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    await run(a);
    const b = machine(lake, "machine-b", a);
    expect((await assets(b)).get("items")!.rows).toBe(4);

    // A loads more, and only loads: B sees the rows, and that what reads them is behind.
    writeFiles(a.root, { "files/count.txt": "12" });
    writeFiles(b.root, { "files/count.txt": "12" });
    await run(a, "items", "--only");
    const seen = await assets(b);
    expect(seen.get("items")!.rows).toBe(12);
    expect(seen.get("item_totals")!.staleReasons).toContain("input_changed");
    // The cost guard's count of pending rows is the lake's, not this machine's history's.
    const pending = async (m: Machine) => ((await plan(m)).find((s) => s.asset === "item_labels") as any).confirmation?.impact.rows;
    expect([await pending(a), await pending(b)]).toEqual([8, 8]);

    // B builds what is behind; A, which has an older copy, sees that and does nothing again.
    const byB = await run(b, "item_totals");
    const after = await assets(a);
    expect(after.get("item_totals")!.stale).toBe(false);
    expect(after.get("item_totals")!.lastRun).toMatchObject({ runId: byB.json.data.runId, status: "ok" });

    // A changed transform and a new asset are found by a machine that never ran them.
    writeFiles(b.root, {
      "assets/item_totals.sql": TOTALS.replace("count(*) AS n", "count(*) AS n, max(id) AS last"),
      "assets/item_kinds.sql": "SELECT DISTINCT kind FROM items\n",
    });
    forget(b);
    const planned = await plan(b);
    expect(planned.find((s) => s.asset === "item_totals")!.reasons).toContain("code_changed");
    expect(planned.find((s) => s.asset === "item_kinds")!.reasons).toContain("never_built");
  }, 180_000);

  maybe("an asset deleted on one machine is gone from the other's status", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    await run(a);
    const b = machine(lake, "machine-b", a);
    await run(b);
    const asked = await croft(a, "delete", "item_totals");
    const done = await croft(a, "confirm", asked.json.confirmation.token);
    expect(done.exit, done.stdout).toBe(0);
    const seen = (await assets(b)).get("item_totals")!;
    expect([seen.status, seen.rows, seen.staleReasons]).toEqual(["never_run", null, ["never_built"]]);
  }, 180_000);

  maybe("knows the cursor field's change from a code edit that changes nothing about the rows", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    await run(a);
    // Each edit in a folder of its own: in one process an asset file is imported once per path.
    const validated = async (id: string, from: string, to: string) => {
      const m = machine(lake, id, a);
      writeFiles(m.root, { "assets/items.ts": ITEMS.replace(from, to) });
      const r = await croft(m, "validate");
      return r.json.problems.map((p: any) => p.code);
    };
    expect(await validated("machine-b", 'description: "items"', 'description: "the items"')).not.toContain("INGEST_CONFIG_CHANGED");
    expect(await validated("machine-c", 'incremental: "seq"', 'incremental: "id"')).toContain("INGEST_CONFIG_CHANGED");
  }, 180_000);

  // The mark of a good load is in the lake's `_croft.meta`, where the run reads it: this holds it there.
  maybe("a part load is not mixed in by a machine that did not make it: the reader alone, from an empty state folder, is NO_GOOD_LOAD", async () => {
    const before = PARTIAL_COMMIT.rows;
    PARTIAL_COMMIT.rows = 7;
    try {
      const a = machine(await rig.lake(), "machine-a");
      for (const f of ["items.ts", "item_labels.ts", "item_totals.sql"]) rmSync(join(a.root, "assets", f));
      writeFiles(a.root, { "assets/feed.ts": FEED, "assets/feed_total.sql": "SELECT count(*)::INTEGER AS n FROM feed\n" });
      await run(a);
      writeFiles(a.root, { "files/down": "" });
      const failed = await croft(a, "run", "--foreground");
      expect(failed.json.problems.map((p: any) => p.code)).toContain("NO_GOOD_LOAD");
      expect((await assets(a)).get("feed")!.rows).toBeGreaterThan(6);

      forget(a);
      const reader = await croft(a, "run", "feed_total", "--foreground");
      expect(reader.exit, reader.stdout).toBe(1);
      expect(reader.json.problems.map((p: any) => p.code)).toContain("NO_GOOD_LOAD");
      expect(steps(reader).map((s) => [s.asset, s.status])).toEqual([["feed_total", "skipped"]]);
      // Not rebuilt over the part: it still counts the rows of the good load.
      await closeAllWarehouses();
      const counted = await croft(a, "query", "select n from feed_total");
      expect(counted.json.data?.rows, counted.stdout).toEqual([{ n: 6 }]);
    } finally {
      PARTIAL_COMMIT.rows = before;
    }
  }, 180_000);

  maybe("a run needs no reader login, and a command that only reads says it could not", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    await run(a);
    // The same project on a machine whose reader password is out of date.
    const b = machine({ ...lake, env: { ...lake.env, LAKE_READER_PASSWORD: "out-of-date" } }, "machine-b", a);
    const planned = await croft(b, "status");
    expect(planned.json.problems.map((p: any) => p.message)).toContainEqual(expect.stringMatching(/^the lake was not read; .*password authentication failed/));
    await run(b);
    expect((await croft(b, "status")).json.data.assets.map((x: any) => x.rows)).toContain(4);
  }, 180_000);

  maybe("a run that cannot read the lake does nothing and fails: an empty state folder builds nothing again, an old one skips nothing as up to date [slow]", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    await run(a);
    const proxy = delayProxy(rig.pg.port);
    const b = machine(through(lake, proxy.port), "machine-b", a);
    await run(b);
    // Another machine loads while B cannot see the lake: B's copy says nothing is behind.
    writeFiles(a.root, { "files/count.txt": "12" });
    writeFiles(b.root, { "files/count.txt": "12" });
    await run(a, "items", "--only");
    await closeAllWarehouses();
    proxy.stop();
    const before = await latestSnapshot(lake);

    const shown = await croft(b, "status");
    expect(shown.exit, shown.stdout).toBe(0);
    expect(shown.json.data.assets.map((x: any) => [x.asset, x.rows])).toContainEqual(["items", 4]);
    expect(shown.json.problems[0]).toMatchObject({ severity: "warning", code: "LAKE_ATTACH_FAILED", message: expect.stringMatching(/^the lake was not read; this is what this machine saw of it .* ago \(/) });
    const dry = await croft(b, "run", "--dry-run");
    expect([dry.exit, dry.json.data, dry.json.problems.map((p: any) => p.code)]).toEqual([2, null, ["LAKE_UNREAD"]]);

    for (const state of ["old", "empty"]) {
      if (state === "empty") {
        forget(b);
        // Never read here: what is built is unknown, not unbuilt.
        const never = await croft(b, "status");
        expect(never.json.data.assets.map((x: any) => [x.status, x.unread, x.staleReasons])).toEqual([["unknown", true, []], ["unknown", true, []], ["unknown", true, []]]);
        expect(never.json.data.healthy).toBe(false);
        expect((await cli(["status"], { cwd: b.root, env: b.env })).stdout).toContain("unknown: the lake was not read");
      }
      const failed = await croft(b, "run", "--foreground");
      expect(failed.exit, failed.stdout).toBe(2);
      expect(failed.json.problems.map((p: any) => p.code)).toEqual(["LAKE_ATTACH_FAILED", "LAKE_UNREAD"]);
      expect(failed.json.problems[1].details).toEqual({ cause: "LAKE_ATTACH_FAILED" });
      // As when an ingest's own step cannot open the lake: it failed, and what reads it was skipped.
      expect(steps(failed).map((s) => [s.asset, s.status, s.reason]).sort()).toEqual(
        [["item_labels", "skipped"], ["item_totals", "skipped"], ["items", "failed"]].map((x) => [...x, "the lake could not be read"]));
      const logged = await croft(b, "logs", "--runs");
      expect(JSON.stringify(logged.json.data)).toContain(failed.json.data.runId);
    }
    expect(await latestSnapshot(lake)).toBe(before);
    // A scheduled run alerts as any failed one does.
    const told: ScheduledFailure[] = [];
    const env = { ...process.env, ...b.env };
    const project = loadProject({ root: b.root, env });
    await executeRun({
      project, env: ProjectEnv.load(b.root, env, { settings: env }), selectors: [], argv: ["run", "--due"], trigger: "schedule", human: false,
      retryDelaysMs: [], hooks: { notifyScheduledFailure: async (_root, f) => void told.push(f) },
    });
    expect(told.map((f) => f.failed.map((x) => [x.asset, x.error?.code]))).toEqual([[["items", "LAKE_ATTACH_FAILED"]]]);
  }, 180_000);

  maybe("an unattended run that cannot read the lake fails, alerts once, and runs no after command", async () => {
    const posts: { path: string; body: string }[] = [];
    const hook = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch: async (req) => (posts.push({ path: new URL(req.url).pathname, body: await req.text() }), new Response("ok")),
    });
    let proxy = delayProxy(rig.pg.port);
    const port = proxy.port;
    try {
      const a = machine(through(await rig.lake(), port), "machine-a");
      proxy.stop();
      const config = JSON.parse(readFileSync(join(a.root, "croft.json"), "utf8"));
      writeFiles(a.root, {
        "scripts/publish.ts": 'await Bun.write("published", "yes");\n',
        "croft.json": JSON.stringify({
          ...config, notify: { webhookSecret: "WEBHOOK_URL", pingSecret: "PING_URL" },
          after: { command: ["bun", "--no-env-file", "scripts/publish.ts"] },
        }),
      });
      const url = `http://127.0.0.1:${hook.port}`;
      const unattended = () => croft({ ...a, env: { ...a.env, PATH: process.env.PATH!, WEBHOOK_URL: `${url}/hook`, PING_URL: `${url}/ping` } }, "run", "--unattended");
      const r = await unattended();
      expect([r.exit, r.json.data.status], r.stdout).toEqual([2, "failed"]);
      expect(r.json.problems.map((p: any) => p.code)).toEqual(["LAKE_ATTACH_FAILED", "LAKE_UNREAD"]);
      expect(posts.map((p) => p.path)).toEqual(["/hook"]);
      expect(posts[0]!.body).toContain("LAKE_ATTACH_FAILED");
      expect(existsSync(join(a.root, "published"))).toBe(false);
      // The same run with the lake there: the command and the ping are this project's.
      proxy = delayProxy(rig.pg.port, 0, port);
      posts.length = 0;
      const good = await unattended();
      expect(good.exit, good.stdout).toBe(0);
      expect([existsSync(join(a.root, "published")), posts.map((p) => p.path)]).toEqual([true, ["/ping"]]);
    } finally {
      proxy.stop();
      hook.stop(true);
    }
  }, 180_000);

  maybe("a lake that is back within the run's retries is read before the run plans [slow]", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    await run(a);
    let proxy = delayProxy(rig.pg.port);
    const port = proxy.port;
    try {
      const b = machine(through(lake, port), "machine-b", a);
      await run(b);
      writeFiles(a.root, { "files/count.txt": "8" });
      writeFiles(b.root, { "files/count.txt": "8" });
      await run(a, "items", "--only");
      await closeAllWarehouses();
      proxy.stop();
      // The catalog comes back when the run says it will try again.
      const retried: string[] = [];
      const env = { ...process.env, ...b.env };
      const done = await executeRun({
        project: loadProject({ root: b.root, env }), env: ProjectEnv.load(b.root, env, { settings: env }), selectors: [], argv: ["run"],
        retryDelaysMs: [10, 10], onEvent: (_line, e) => {
          if (e.type !== "retry" || e.asset !== "the lake" || retried.length > 0) return;
          retried.push(String(e.code));
          proxy = delayProxy(rig.pg.port, 0, port);
        },
      });
      expect(retried).toEqual(["LAKE_ATTACH_FAILED"]);
      expect(done.exit, JSON.stringify(done)).toBe(0);
      // Planned from the lake: what another machine loaded is built on.
      expect(done.data.steps.map((s) => [s.asset, s.status]).sort()).toMatchObject([["item_labels", "ok"], ["item_totals", "ok"], ["items", expect.any(String)]]);
    } finally {
      proxy.stop();
    }
  }, 180_000);

  // An address that accepts and never answers holds an attach for good: that the commands end at all is the test.
  maybe("commands that only read give up on an address that answers nothing: one connection, a few seconds, and PGCONNECT_TIMEOUT counts [slow]", async () => {
    const lake = await rig.lake();
    const proxy = delayProxy(rig.pg.port);
    const a = machine(through(lake, proxy.port), "machine-a");
    await run(a);
    await closeAllWarehouses();
    proxy.stop();
    let connections = 0;
    const silent = Bun.listen({ hostname: "127.0.0.1", port: proxy.port, socket: { open() { connections++; }, data() {} } });
    try {
      const asked = async (m: Machine, argv: string[]) => {
        connections = 0;
        const t = performance.now();
        const r = await croft(m, ...argv);
        const said = (r.json.problems as { message: string }[]).map((p) => p.message).find((x) => x.includes("could not reach the lake's catalog"));
        return { r, ms: performance.now() - t, connections, waited: /within (\d+) s/.exec(said ?? "")?.[1] };
      };
      const first = await asked(a, ["status"]);
      expect([first.r.exit, first.connections, first.waited]).toEqual([0, 1, "5"]);
      expect(first.ms).toBeGreaterThan(4000);
      const quick = { ...a, env: { ...a.env, PGCONNECT_TIMEOUT: "2" } };
      for (const argv of [["validate"], ["run", "--dry-run"], ["context"], ["describe", "items"]]) {
        const x = await asked(quick, argv);
        expect([argv[0], x.connections, x.waited]).toEqual([argv[0], 1, "2"]);
      }
    } finally {
      silent.stop(true);
    }
  }, 90_000);

  maybe("asks the lake for its state and reads it only when that changed, or the catalog was replaced", async () => {
    const lake = await rig.lake();
    const proxy = delayProxy(rig.pg.port);
    try {
      const a = machine(lake, "machine-a");
      await run(a);
      const b = machine(through(lake, proxy.port), "machine-b", a);
      const trips = async () => {
        proxy.reset();
        const shown = await assets(b);
        await closeAllWarehouses();
        return { trips: proxy.trips(), rows: shown.get("items")!.rows };
      };
      const first = await trips();
      expect(first.trips).toBeGreaterThan(20);
      const unchanged = await trips();
      expect(unchanged.trips).toBeLessThan(10);
      writeFiles(a.root, { "files/count.txt": "12" });
      await run(a, "items", "--only");
      expect(await trips()).toMatchObject({ rows: 12 });
      // A run leaves its machine's copy marked as of its end: the next command reads nothing.
      await run(b, "item_totals");
      expect((await trips()).trips).toBeLessThan(10);
      // The same snapshots in another table, as a restore leaves them.
      for (const statement of [
        "ALTER TABLE ducklake_snapshot RENAME TO ducklake_snapshot_was",
        "CREATE TABLE ducklake_snapshot (LIKE ducklake_snapshot_was INCLUDING ALL)",
        "INSERT INTO ducklake_snapshot SELECT * FROM ducklake_snapshot_was",
        "DROP TABLE ducklake_snapshot_was",
        `GRANT SELECT ON ducklake_snapshot TO ${READER_LOGIN.user}`,
        `GRANT ALL ON ducklake_snapshot TO ${WRITER_LOGIN.user}`,
      ]) await rig.pg.sql(statement, lake.db);
      expect((await trips()).trips).toBeGreaterThan(20);
    } finally {
      proxy.stop();
    }
  }, 180_000);

  maybe("an entry this machine stamped in the future does not beat the lake", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    await run(a);
    const b = machine(lake, "machine-b", a);
    await assets(b);
    const db = new Database(join(b.stateDir, "runs.sqlite"));
    db.run("UPDATE catalog SET refreshed_at = '2099-01-01T00:00:00.000Z'");
    db.close();
    writeFiles(a.root, { "files/count.txt": "12" });
    await run(a, "items", "--only");
    expect((await assets(b)).get("items")!.rows).toBe(12);
  }, 180_000);

  maybe("the scheduler's tick asks the lake when it has something to start, or once an hour: not every minute [slow]", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    await run(a);
    // The scheduler runs on the machine a person has run these assets on; the other one loads.
    const b = machine(lake, "machine-b", a);
    const inRuns = <T,>(f: (runs: RunsDb) => T): T => {
      const runs = RunsDb.open(a.stateDir);
      try {
        return f(runs);
      } finally {
        runs.close();
      }
    };
    inRuns((runs) => runs.setSetting("scheduling", { state: "on", via: "serve" }));
    const env = { ...process.env, ...a.env };
    const project = loadProject({ root: a.root, env });
    const tick = async (later = 0) => {
      const started: string[] = [];
      await projectTick({ project, env, now: new Date(Date.now() + later), spawn: async (s) => { started.push(...s.assets); }, maintain: async () => {} });
      return started.sort();
    };
    const items = () => inRuns((runs) => runs.catalogGet<{ rows: number }>("items")!.value.rows);
    const load = async (count: number) => {
      writeFiles(b.root, { "files/count.txt": String(count) });
      await run(b, "items", "--only");
    };

    // Nothing to start here and the lake read a moment ago: it is not asked, so the load elsewhere is not seen yet.
    await load(6);
    expect([await tick(), items()]).toEqual([[], 4]);

    // This machine knows the transforms to be stale, and the other has built them since: it asks before it starts.
    expect((await assets(a)).get("item_totals")!.stale).toBe(true);
    await run(b);
    expect(await tick()).toEqual([]);

    // An hour on, a tick with nothing to start reads the lake, and starts what a load elsewhere made stale.
    await load(8);
    expect([await tick(), items()]).toEqual([[], 6]);
    expect([await tick(2 * 3600_000), items()]).toEqual([["item_labels", "item_totals"], 8]);
  }, 240_000);

  maybe("an hourly read that failed counts too: a tick does not ask a lake that is down every minute", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    await run(a);
    // The catalog is now something that hangs up at once, and counts who came.
    let asked = 0;
    const down = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open(socket) { asked++; socket.end(); }, data() {} } });
    try {
      useLake(a.root, { block: through(lake, down.port).block, env: lake.env });
      const runs = RunsDb.open(a.stateDir);
      runs.setSetting("scheduling", { state: "on", via: "serve" });
      runs.close();
      const env = { ...process.env, ...a.env };
      const project = loadProject({ root: a.root, env });
      const start = Date.now();
      const tickAt = async (minutes: number) => {
        const before = asked;
        const o = await projectTick({ project, env, now: new Date(start + minutes * 60_000), spawn: async () => {}, maintain: async () => {} });
        return [asked > before, o.problems.some((p) => p.details?.unread === true)];
      };
      expect(await tickAt(120)).toEqual([true, true]);
      expect(await tickAt(121)).toEqual([false, false]);
      expect(await tickAt(181)).toEqual([true, true]);
    } finally {
      down.stop(true);
    }
  }, 180_000);

  maybe("croft serve's GET /status reads the lake: a machine that has run nothing shows what is built", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    await run(a);
    const b = machine(lake, "machine-b", a);
    const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../../bin/croft.mjs"), "serve", "--port", "0"],
      { cwd: b.root, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...b.env }, stdout: "pipe", stderr: "inherit" });
    try {
      // The banner is printed once it listens and serve.json is written.
      let banner = "";
      const reader = child.stdout.getReader();
      while (!banner.includes("token:")) {
        const { value, done } = await reader.read();
        expect(done, banner).toBe(false);
        banner += new TextDecoder().decode(value);
      }
      const { url, token } = JSON.parse(readFileSync(join(b.stateDir, "serve.json"), "utf8")) as { url: string; token: string };
      const answer = await (await fetch(`${url}/status`, { headers: { authorization: `Bearer ${token}` } })).json() as
        { problems: { code: string }[]; data: { assets: { asset: string; status: string; rows: number | null }[] } };
      expect(answer.problems.map((p) => p.code)).toEqual([]);
      expect(answer.data.assets.map((x) => [x.asset, x.status, x.rows]).sort()).toEqual([["item_labels", "ok", 4], ["item_totals", "ok", 2], ["items", "ok", 4]]);
    } finally {
      child.kill("SIGINT");
      await child.exited;
    }
  }, 180_000);

  maybe("says nothing of an asset's keys on a machine whose secretsFrom gives the reader's login only, however it read the lake", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    writeFiles(a.root, {
      "assets/charges.ts": `import { ingest } from "@zabaca/croft";
export default ingest({ secrets: ["CHARGES_KEY", "CHARGES_ACCOUNT"], async *rows() { yield [{ id: 1 }]; } });
`,
    });
    const writer = { ...a, env: { ...a.env, CHARGES_KEY: "sk_test_charges", CHARGES_ACCOUNT: "acct_test_1" } };
    await run(writer);

    // The reader: no lake secret in .env or the shell; its command prints the reader's login and key.
    const b = machine(lake, "machine-b", a);
    rmSync(join(b.root, ".env"));
    const printing = [process.execPath, "-e", "process.stdout.write(require('node:fs').readFileSync('reader.txt', 'utf8'))"];
    const withCommand = () => writeFiles(b.root, {
      "croft.json": JSON.stringify({ ...JSON.parse(readFileSync(join(b.root, "croft.json"), "utf8")), secretsFrom: { command: printing } }),
    });
    withCommand();
    const given = Object.entries(lake.env).filter(([name]) => name.startsWith("LAKE_READER_"));
    writeFiles(b.root, { "reader.txt": given.map(([name, value]) => `${name}=${value}`).join("\n") });
    b.env = Object.fromEntries(Object.entries(b.env).filter(([name]) => !(name in lake.env)));

    const read = await croft(b, "validate");
    expect([read.exit, read.json.problems]).toEqual([0, []]);
    // The lake was read with what the command gave: the assets show as built.
    expect((await assets(b)).get("charges")!.status).toBe("ok");

    const doctor = await croft(b, "doctor");
    expect((doctor.json.problems as { code: string }[]).filter((p) => p.code === "SECRET_MISSING")).toEqual([]);
    const line = (doctor.json.data.checks as { id: string; status: string; text: string }[]).filter((c) => c.id === "secrets-from");
    expect(line.map((c) => c.status)).toEqual(["info"]);
    expect(line[0]!.text).toContain("not given by it on this machine (CHARGES_ACCOUNT, CHARGES_KEY, ");

    // And where the lake cannot be read, the command has run all the same: only the unread lake is a warning.
    useLake(b.root, { block: through(lake, 1).block });
    const unread = await croft(b, "validate");
    expect((unread.json.problems as { code: string }[]).map((p) => p.code)).toEqual(["LAKE_ATTACH_FAILED"]);
  }, 240_000);

  // Real processes: what is asserted is that each one ends, so a hang is caught by the test's own time limit.
  maybe("ends when the catalog's address drops its packets: status, a dry run and an unattended run do not stay up [slow]", async () => {
    const hole = await droppingPort();
    try {
      const m = machine(through(await rig.lake(), hole.port), "machine-a");
      const env = { PATH: process.env.PATH!, HOME: process.env.HOME!, ...m.env, PGCONNECT_TIMEOUT: "2" };
      const ended = async (...argv: string[]) => {
        const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../../bin/croft.mjs"), ...argv, "--json"],
          { cwd: m.root, env, stdout: "pipe", stderr: "ignore" });
        const [out, exit] = await Promise.all([new Response(child.stdout).text(), child.exited]);
        return { exit, codes: (JSON.parse(out).problems as { code: string }[]).map((p) => p.code) };
      };
      expect(await ended("status")).toMatchObject({ exit: 0, codes: ["LAKE_ATTACH_FAILED"] });
      expect(await ended("run", "--dry-run")).toMatchObject({ exit: 2, codes: ["LAKE_UNREAD"] });
      const unattended = await ended("run", "--unattended", "--no-wait");
      expect(unattended.exit).not.toBe(0);
      expect(unattended.codes).toContain("LAKE_ATTACH_FAILED");
    } finally {
      hole.stop();
    }
  }, 120_000);

  // Outages a run of 0.6.0 came through: its two delayed tries are kept whatever an attach took, also one that waited
  // out its connect timeouts. The catalog changes as the run says it will try again, not by the clock.
  maybe("a run tries the lake again after an attach that answered nothing, and again after that [slow]", async () => {
    type Mode = "silent" | "refused" | "up";
    const through3 = async (modes: Mode[]) => {
      const lake = await rig.lake();
      let tries = 0;
      const gate = Bun.listen<{ up?: { write(d: Uint8Array): unknown; end(): void }; early: Uint8Array[] }>({
        hostname: "127.0.0.1", port: 0,
        socket: {
          open(c) {
            c.data = { early: [] };
            const mode = modes[Math.min(tries, modes.length - 1)]!;
            if (mode === "refused") return void c.end();
            if (mode === "silent") return;
            void Bun.connect({ hostname: "127.0.0.1", port: rig.pg.port, socket: { data: (_u, d) => void c.write(d), close: () => void c.end(), error() {} } })
              .then((up) => { c.data.up = up; for (const d of c.data.early.splice(0)) up.write(d); });
          },
          data(c, d) { if (c.data.up) c.data.up.write(d); else c.data.early.push(d.slice()); },
          close(c) { c.data.up?.end(); },
          error() {},
        },
      });
      try {
        const m = machine(through(lake, gate.port), `machine-${gate.port}`);
        const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../../bin/croft.mjs"), "run", "--foreground", "--events", "--json"],
          { cwd: m.root, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...m.env, PGCONNECT_TIMEOUT: "2", CROFT_RETRY_DELAYS: "100,100" }, stdout: "pipe", stderr: "pipe" });
        const watched = (async () => {
          let text = "";
          for await (const chunk of child.stderr) {
            text += new TextDecoder().decode(chunk);
            tries = text.split('"type":"retry"').length - 1;
          }
        })();
        const [out, exit] = await Promise.all([new Response(child.stdout).text(), child.exited, watched]);
        return { exit, codes: (JSON.parse(out).problems as { code: string }[]).map((p) => p.code), tries };
      } finally {
        gate.stop(true);
      }
    };
    // Silent for a whole attach, then well; silent, then refusing, then well; silent twice, then well.
    const outages: Mode[][] = [["silent", "up"], ["silent", "refused", "up"], ["silent", "silent", "up"]];
    const ran = await Promise.all(outages.map(through3));
    expect(ran.map((r) => [r.exit, r.codes, r.tries])).toEqual([[0, [], 1], [0, [], 2], [0, [], 2]]);
  }, 180_000);

  // Last: the bucket stays off.
  maybe("needs Postgres alone to start, plan and show: the bucket is off, and no _croft table has a file there", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    await run(a);
    await run(a);
    await closeAllWarehouses();
    const inFiles = await rig.pg.sql(
      `SELECT count(*) FROM ducklake_data_file f JOIN ducklake_table t ON t.table_id = f.table_id JOIN ducklake_schema s ON s.schema_id = t.schema_id
       WHERE s.schema_name = '_croft' AND f.end_snapshot IS NULL`, lake.db);
    expect(Number(inFiles)).toBe(0);
    await rig.s3.stop();
    forget(a);
    expect([...(await assets(a)).values()].map((x) => x.status)).toEqual(["ok", "ok", "ok"]);
    forget(a);
    expect((await plan(a)).filter((s) => s.reasons?.includes("never_built"))).toEqual([]);
    forget(a);
    await run(a);
    expect(existsSync(join(a.stateDir, "runs.sqlite"))).toBe(true);
  }, 180_000);
});

describe("a file project", () => {
  test("shows its own run after a run, as before: a run id, no notice and nothing from elsewhere", async () => {
    const p = makeProject({ files: FILES });
    const done = await cli(["run", "--foreground", "--json"], { cwd: p.root });
    expect(done.exit, done.stdout).toBe(0);
    const r = await cli(["status", "--json"], { cwd: p.root });
    expect([r.exit, r.json.problems, r.json.data.healthy]).toEqual([0, [], true]);
    for (const a of r.json.data.assets) {
      expect([a.status, a.stale, a.lastRun.runId, a.lastRun.elsewhere, a.unread]).toEqual(["ok", false, done.json.data.runId, undefined, undefined]);
    }
  }, 120_000);

  test("reads nothing new: status creates no run history and says what it did", async () => {
    const p = makeProject({ files: FILES });
    const r = await cli(["status", "--json"], { cwd: p.root });
    expect(r.exit, r.stdout).toBe(0);
    expect(r.json.problems).toEqual([]);
    expect(existsSync(join(p.stateDir, "runs.sqlite"))).toBe(false);
  }, 60_000);
});
