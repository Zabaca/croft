// Filling the mirror from the lake (history/lake-mirror.ts, D212): a machine with an empty state folder, two machines
// taking turns, a lake that cannot be reached and a bucket that is off. Each "machine" is a project folder of its own
// (its own .croft) naming the same lake, with its own CROFT_MACHINE_ID, against a real Postgres and a test bucket.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { cli, cleanup, makeProject, type CliResult, writeFiles } from "../cli/commands/inspect-testkit.ts";
import { delayProxy } from "../db/delay-proxy-testkit.ts";
import { lakeRigReady, type LakeRig, type RigLake, startLakeRig, useLake } from "../db/lake-testkit.ts";
import { closeAllWarehouses } from "../db/warehouse.ts";
import { PARTIAL_COMMIT } from "../load/partial.ts";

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

    forget(a);
    expect(await plan(a)).toEqual(planned);
    forget(a);
    const fresh = await assets(a);
    for (const [name, was] of shown) {
      const now = fresh.get(name)!;
      expect([name, now.status, now.rows, now.stale]).toEqual([name, was.status, was.rows, false]);
      // Its log stayed with the run that made it: the time is the lake's, and it says so.
      expect(now.lastRun).toMatchObject({ runId: null, elsewhere: true, status: "ok" });
    }
    forget(a);
    const logs = await croft(a, "logs", "items");
    expect([logs.json.data.note, logs.json.next[0].command]).toEqual(["a run's log, and how long it took, stay on the machine that ran it", "croft status"]);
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
    await run(b, "item_totals");
    const after = await assets(a);
    expect(after.get("item_totals")!.stale).toBe(false);
    expect(after.get("item_totals")!.lastRun).toMatchObject({ elsewhere: true, runId: null });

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
    expect(planned.json.problems.map((p: any) => p.message)).toContainEqual(expect.stringContaining("the lake could not be read"));
    await run(b);
    expect((await croft(b, "status")).json.data.assets.map((x: any) => x.rows)).toContain(4);
  }, 180_000);

  maybe("status goes on with what it last saw when the lake cannot be reached, and says so; a run fails", async () => {
    const lake = await rig.lake();
    const proxy = delayProxy(rig.pg.port);
    let stopped = false;
    try {
      const a = machine({ ...lake, block: { ...lake.block, catalog: { ...(lake.block.catalog as object), port: proxy.port } } }, "machine-a");
      await run(a);
      await assets(a);
      await closeAllWarehouses();
      proxy.stop();
      stopped = true;
      const offline = await croft(a, "status");
      expect(offline.exit, offline.stdout).toBe(0);
      expect(offline.json.data.assets.map((x: any) => [x.asset, x.rows])).toContainEqual(["items", 4]);
      const warning = offline.json.problems.find((p: any) => p.message.startsWith("the lake could not be read"));
      expect(warning).toMatchObject({ severity: "warning", code: "LAKE_ATTACH_FAILED" });
      expect((await croft(a, "run", "--dry-run")).exit).toBe(0);
      // The run fails as it always has, with a record of its own and a failed step for each asset.
      const failed = await croft(a, "run", "--foreground");
      expect(failed.exit).not.toBe(0);
      expect(failed.json.data.runId).toBeDefined();
      expect(failed.json.data.steps.map((s: any) => s.status)).toContain("failed");
    } finally {
      if (!stopped) proxy.stop();
    }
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
  test("reads nothing new: status creates no run history and says what it did", async () => {
    const p = makeProject({ files: FILES });
    const r = await cli(["status", "--json"], { cwd: p.root });
    expect(r.exit, r.stdout).toBe(0);
    expect(r.json.problems).toEqual([]);
    expect(existsSync(join(p.stateDir, "runs.sqlite"))).toBe(false);
  }, 60_000);
});
