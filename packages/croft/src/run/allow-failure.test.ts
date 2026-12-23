// `allowFailure: true` on an ingest: when its source does not answer, what reads it builds from its last good load,
// the run goes on and exits 0, and the failure is said everywhere (run result, status, run history, notifications).
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import type { Server } from "bun";
import { formatRun } from "../cli/commands/run.ts";
import { collectStatus, formatStatus } from "../cli/commands/status.ts";
import { extensionsReady } from "../db/extension-dir-testkit.ts";
import { localLakeBlock, useLake } from "../db/lake-testkit.ts";
import { problem } from "../core/errors.ts";
import { closeAllWarehouses, DuckWarehouse } from "../db/warehouse.ts";
import { isSourceFailure } from "./last-good.ts";
import { release, tryAcquire } from "../history/leases.ts";
import { RunsDb } from "../history/runs-db.ts";
import { loadProject } from "../project/root.ts";
import { loadTsAsset } from "../project/ts-asset.ts";
import { desktopMessage, notifyScheduledFailure, notificationsPath, type ScheduledFailure } from "../schedule/notify.ts";
import { PARTIAL_COMMIT } from "../load/partial.ts";
import { cleanupProjects, cli, cliEnv, makeProject, runIn, writeFiles } from "./testkit.ts";

interface Vendor {
  url: string;
  /** Each source's rows; a source in `down` answers with that status instead. */
  rows: Record<string, Record<string, unknown>[]>;
  down: Record<string, number>;
  retryAfter?: string;
  stop(): void;
}

function vendorApi(): Vendor {
  const v: Vendor = { url: "", rows: {}, down: {}, stop: () => {} };
  const server: Server<undefined> = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch(req) {
      const name = new URL(req.url).pathname.slice(1);
      const status = v.down[name];
      if (status) return new Response("upstream exploded", { status, ...(v.retryAfter ? { headers: { "retry-after": v.retryAfter } } : {}) });
      return Response.json(v.rows[name] ?? []);
    },
  });
  v.url = `http://127.0.0.1:${server.port}`;
  v.stop = () => server.stop(true);
  return v;
}

const api = vendorApi();
afterAll(async () => {
  api.stop();
  await closeAllWarehouses();
  cleanupProjects();
});
beforeEach(() => {
  api.rows = { compute: [{ id: 1, amount: 10 }, { id: 2, amount: 20 }], hosting: [{ id: 1, amount: 5 }] };
  api.down = {};
  delete api.retryAfter;
});

const source = (name: string, extra = "") => `import { ingest } from "@zabaca/croft";
export default ingest({
  key: "id",${extra}
  async *rows({ http }) {
    yield (await http.get("${api.url}/${name}")).json<Record<string, unknown>[]>();
  },
});
`;

const mart = `SELECT 'compute' AS vendor, id, amount FROM compute
UNION ALL SELECT 'hosting' AS vendor, id, amount FROM hosting
`;

const vendors = (computeExtra = "\n  allowFailure: true,") => ({
  "assets/compute.ts": source("compute", computeExtra),
  "assets/hosting.ts": source("hosting"),
  "assets/spend.sql": mart,
});

const T0 = Date.parse("2026-09-21T13:00:00Z");
const at = (hours: number) => ({ now: () => new Date(T0 + hours * 3_600_000) });

async function rows(root: string, sql: string): Promise<Record<string, unknown>[]> {
  await closeAllWarehouses();
  const db = await DuckDBInstance.create(join(root, "warehouse.duckdb"), { access_mode: "READ_ONLY" });
  const c = await db.connect();
  try {
    return (await c.runAndReadAll(sql)).getRowObjectsJS() as Record<string, unknown>[];
  } finally {
    c.disconnectSync();
    db.closeSync();
  }
}

const spend = (root: string) => rows(root, "select vendor, id::int as id, amount::int as amount from spend order by vendor, id");
const stepOf = (out: Awaited<ReturnType<typeof runIn>>, asset: string) => out.data.steps.find((s) => s.asset === asset)!;

async function statusOf(root: string, hours: number) {
  await closeAllWarehouses();
  const state = await collectStatus(loadProject({ root }), at(hours).now());
  return { state, row: (asset: string) => state.data.assets.find((a) => a.asset === asset)!, text: formatStatus(state.data, at(hours).now()) };
}

/** A project that has loaded once, then compute's source starts answering `status`. */
async function loadedThenDown(files = vendors(), status = 500) {
  const root = makeProject(files);
  expect((await runIn(root, [], at(0))).exit).toBe(0);
  api.down.compute = status;
  api.rows.hosting = [{ id: 1, amount: 5 }, { id: 2, amount: 6 }];
  return root;
}

describe("a source that may fail is down", () => {
  test("its readers build from its last good load, the run goes on and exits 0, and every place says so", async () => {
    const root = await loadedThenDown();
    const out = await runIn(root, [], at(26));

    expect(out.exit).toBe(0);
    expect(out.ok).toBe(true);
    expect(out.data.status).toBe("succeeded");
    // The cross-source table has the other source's new row beside compute's old ones.
    expect(stepOf(out, "spend").status).toBe("ok");
    expect(await spend(root)).toEqual([
      { vendor: "compute", id: 1, amount: 10 }, { vendor: "compute", id: 2, amount: 20 },
      { vendor: "hosting", id: 1, amount: 5 }, { vendor: "hosting", id: 2, amount: 6 },
    ]);

    const step = stepOf(out, "compute");
    expect(step.status).toBe("failed");
    expect(step.error?.code).toBe("HTTP_ERROR");
    expect(step.attempt).toBe(3);                       // after the normal retries
    expect(step.usingLastGood).toEqual({ loadedAt: "2026-09-21T06:00:00-07:00", ageSeconds: 26 * 3600 });

    const warning = out.problems.find((p) => p.code === "SOURCE_FAILED")!;
    expect(warning).toMatchObject({ severity: "warning", asset: "compute" });
    expect(warning.message).toContain("compute failed (HTTP_ERROR:");
    expect(warning.message).toContain("500");
    expect(warning.message).toContain("its data from 2026-09-21T06:00:00-07:00 (26 h old)");
    expect(warning.details).toMatchObject({ cause: "HTTP_ERROR", loadedAt: "2026-09-21T06:00:00-07:00", ageSeconds: 93_600 });
    expect(out.problems.filter((p) => p.severity === "error")).toEqual([]);

    const text = formatRun(out.data);
    expect(text).toContain("warning  compute");
    expect(text).toContain("may fail: the run goes on with its data from 2026-09-21T06:00:00-07:00 (26 h old)");
    expect(text).toContain("0 failed · 1 ingest failed, using its last good load");

    // Run history keeps the failure as a failed step of a run that succeeded.
    const db = RunsDb.open(join(root, ".croft"));
    try {
      expect(db.getRun(out.data.runId)!.status).toBe("succeeded");
      const recorded = db.stepsFor(out.data.runId).filter((s) => s.asset === "compute").at(-1)!;
      expect(recorded.status).toBe("failed");
      expect(recorded.error?.details?.usingLastGood).toEqual({ loadedAt: "2026-09-21T06:00:00-07:00", ageSeconds: 93_600 });
    } finally {
      db.close();
    }

    const status = await statusOf(root, 30);
    expect(status.row("compute")).toMatchObject({ status: "failed", usingLastGood: { loadedAt: "2026-09-21T06:00:00-07:00", ageSeconds: 30 * 3600 } });
    expect(status.text).toContain("using data from 30 h ago");
    expect(status.state.data.healthy).toBe(false);
    const said = status.state.problems.find((p) => p.code === "SOURCE_FAILED")!;
    expect(said.severity).toBe("warning");
    expect(said.message).toContain("(30 h old)");
  });

  test("without allowFailure its readers are skipped and the run fails, as before", async () => {
    const root = await loadedThenDown(vendors(""));
    const out = await runIn(root, [], at(26));
    expect(out.exit).toBe(1);
    expect(out.data.status).toBe("failed");
    expect(stepOf(out, "spend")).toMatchObject({ status: "skipped", skippedBecause: `input compute failed (${out.data.runId})` });
    expect(stepOf(out, "compute").usingLastGood).toBeUndefined();
    expect(out.problems.map((p) => p.code)).not.toContain("SOURCE_FAILED");
  });

  test("the age is that of the last good load, not of the failures since", async () => {
    const root = await loadedThenDown();
    await runIn(root, [], at(24));
    const out = await runIn(root, [], at(48));
    expect(stepOf(out, "compute").usingLastGood?.ageSeconds).toBe(48 * 3600);
  });

  test("named by itself, the run is the same: a warning and exit 0", async () => {
    const root = await loadedThenDown();
    const out = await runIn(root, ["compute"], at(1));
    expect(out.exit).toBe(0);
    expect(stepOf(out, "compute").usingLastGood?.ageSeconds).toBe(3600);
  });

  test("a revoked key (401) is the source's failure too", async () => {
    const root = await loadedThenDown(vendors(), 401);
    const out = await runIn(root, [], at(1));
    expect(out.exit).toBe(0);
    expect(stepOf(out, "compute").usingLastGood).toBeDefined();
  });

  test("a scheduled run does the same, and notifies it as a warning", async () => {
    const root = await loadedThenDown();
    // The scheduler runs only code a person has run: the hand run above approved all three.
    const db = RunsDb.open(join(root, ".croft"));
    db.setScheduling({ state: "on" } as Parameters<RunsDb["setScheduling"]>[0]);
    db.close();
    const told: ScheduledFailure[] = [];
    const out = await runIn(root, [], { ...at(1), trigger: "schedule", human: false, hooks: { notifyScheduledFailure: async (_r, f) => void told.push(f) } });
    expect(out.exit).toBe(0);
    expect(told.map((f) => f.failed.map((x) => [x.asset, x.usingLastGood?.ageSeconds]))).toEqual([[["compute", 3600]]]);
  });

  test("another failure still exits non-zero", async () => {
    const root = await loadedThenDown();
    api.down.hosting = 500;
    const out = await runIn(root, [], at(1));
    expect(out.exit).toBe(1);
    expect(out.data.status).toBe("failed");
    expect(stepOf(out, "spend")).toMatchObject({ status: "skipped", skippedBecause: `input hosting failed (${out.data.runId})` });
    expect(out.problems.map((p) => [p.code, p.asset])).toContainEqual(["SOURCE_FAILED", "compute"]);
    expect(out.problems.map((p) => [p.code, p.asset])).toContainEqual(["HTTP_ERROR", "hosting"]);
  });

  test("a wait the source asked for says how old the data in use is", async () => {
    const root = await loadedThenDown(vendors(), 429);
    api.retryAfter = "3600";
    const first = await runIn(root, [], at(1));
    expect(first.exit).toBe(0);
    const held = await runIn(root, [], at(1.1));
    expect(held.exit).toBe(0);
    expect(held.problems.map((p) => p.code)).toEqual(expect.arrayContaining(["HTTP_WAIT", "SOURCE_FAILED"]));
  });
});

describe("with no earlier good load", () => {
  test("readers are skipped, the run fails, and the message says why", async () => {
    api.down.compute = 500;
    const root = makeProject(vendors());
    const out = await runIn(root, [], at(0));
    expect(out.exit).toBe(1);
    expect(stepOf(out, "compute").usingLastGood).toBeUndefined();
    expect(stepOf(out, "spend")).toMatchObject({
      status: "skipped",
      skippedBecause: `input compute failed (${out.data.runId}); compute may fail, but no good load of it is on record to use: a load that finishes records one`,
    });
    expect(out.problems.map((p) => p.code)).not.toContain("SOURCE_FAILED");
  });

  test("rows a first load saved in parts before it failed are not a good load", async () => {
    let pages = 0;
    const server = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch() {
        if (++pages > 2) return new Response("upstream exploded", { status: 500 });
        return Response.json(Array.from({ length: 3 }, (_, n) => ({ id: pages * 10 + n, seq: pages * 10 + n })));
      },
    });
    const before = PARTIAL_COMMIT.rows;
    PARTIAL_COMMIT.rows = 3;
    try {
      const root = makeProject({
        "assets/events.ts": `import { ingest } from "@zabaca/croft";
export default ingest({
  key: "id", incremental: "seq", allowFailure: true,
  async *rows({ http }) {
    for (;;) yield (await http.get("http://127.0.0.1:${server.port}/events")).json<Record<string, unknown>[]>();
  },
});
`,
        "assets/totals.sql": "SELECT count(*) AS n FROM events\n",
      });
      const out = await runIn(root, [], at(0));
      expect(Number((await rows(root, "select count(*) n from events"))[0]!.n)).toBeGreaterThan(0);
      expect(out.exit).toBe(1);
      expect(stepOf(out, "totals").status).toBe("skipped");
      // Nor on the next run, although the table is there by then.
      const again = await runIn(root, [], at(1));
      expect(again.exit).toBe(1);
      expect(stepOf(again, "totals").status).toBe("skipped");
    } finally {
      PARTIAL_COMMIT.rows = before;
      server.stop(true);
    }
  });
});

describe("the warehouse remembers the last good load", () => {
  test("a machine with no run history still uses it", async () => {
    const root = await loadedThenDown();
    await closeAllWarehouses();
    rmSync(join(root, ".croft"), { recursive: true, force: true });
    const out = await runIn(root, [], at(5));
    expect(out.exit).toBe(0);
    expect(stepOf(out, "compute").usingLastGood).toEqual({ loadedAt: "2026-09-21T06:00:00-07:00", ageSeconds: 5 * 3600 });
    expect((await spend(root)).length).toBe(4);
  });

  test("a rename carries it, and croft delete forgets it", async () => {
    const root = await loadedThenDown();
    delete api.down.compute;
    await closeAllWarehouses();
    // Per asset: a good load on record, or only that the table began again.
    const marks = async () => Object.fromEntries((await rows(root, "select key, value from _croft.meta where key like 'last_good:%'"))
      .map((r) => [String(r.key).slice("last_good:".length), JSON.parse(String(r.value)).good ? "good" : "reset"]));
    expect(await marks()).toEqual({ compute: "good" });
    expect((await cli(root, ["rename", "compute", "machines", "--json"])).code).toBe(0);
    expect(await marks()).toEqual({ machines: "good", compute: "reset" });
    const asked = await cli(root, ["delete", "machines", "--json"]);
    expect((await cli(root, ["confirm", asked.json!.confirmation.token, "--json"])).code).toBe(0);
    expect(await marks()).toEqual({ machines: "reset", compute: "reset" });
  });
});

describe("a table removed or built again", () => {
  /** A replace-free project whose compute table has been loaded; croft's destructive steps go through the CLI. */
  const confirmed = async (root: string, argv: string[]) => {
    await closeAllWarehouses();
    const asked = await cli(root, [...argv, "--json"]);
    const done = await cli(root, ["confirm", asked.json!.confirmation.token, "--json"]);
    return done;
  };

  test("a restored table is one to fall back on, as old as the load it was", async () => {
    const root = await loadedThenDown();
    expect((await confirmed(root, ["delete", "compute"])).code).toBe(0);
    await closeAllWarehouses();
    let restored = await cli(root, ["restore", "compute", "--json"]);
    if (restored.code === 5) restored = await cli(root, ["confirm", restored.json!.confirmation.token, "--json"]);
    expect(restored.json?.problems.filter((p: { severity: string }) => p.severity === "error")).toEqual([]);
    const out = await runIn(root, [], at(2));
    expect(out.exit).toBe(0);
    expect(stepOf(out, "compute").usingLastGood?.loadedAt).toBe("2026-09-21T06:00:00-07:00");
  });

  test("a rebuild that loads is a good load; one that fails after it emptied the table leaves nothing to use", async () => {
    const paged = `import { ingest } from "@zabaca/croft";
export default ingest({
  key: "id", incremental: "amount", allowFailure: true,
  async *rows({ http }) {
    yield (await http.get("${api.url}/compute")).json<Record<string, unknown>[]>();
    yield (await http.get("${api.url}/hosting")).json<Record<string, unknown>[]>();
  },
});
`;
    const root = makeProject({ "assets/compute.ts": paged });
    await runIn(root, [], at(0));
    const rebuild = async () => {
      const asked = await runIn(root, ["compute"], { ...at(1), rebuild: true });
      return runIn(root, ["compute"], { ...at(1), rebuild: true, confirmToken: asked.confirmation!.token });
    };
    expect((await rebuild()).exit).toBe(0);
    api.down.compute = 500;
    expect(stepOf(await runIn(root, [], at(2)), "compute").usingLastGood).toBeDefined();
    delete api.down.compute;

    // The second rebuild saves its first page and fails on the next one.
    const before = PARTIAL_COMMIT.rows;
    PARTIAL_COMMIT.rows = 1;
    api.down.hosting = 500;
    api.rows.hosting = [{ id: 9, amount: 99 }];
    try {
      expect((await rebuild()).exit).toBe(1);
    } finally {
      PARTIAL_COMMIT.rows = before;
    }
    expect((await rows(root, "select count(*) n from compute"))[0]!.n).toBeGreaterThan(0n);
    const out = await runIn(root, [], at(3));
    expect(out.exit).toBe(1);
    expect(stepOf(out, "compute").usingLastGood).toBeUndefined();
  });
});

const lakeReady = extensionsReady(["ducklake", "sqlite"]);

describe.skipIf(!lakeReady.ready)("in a lake", () => {
  test("move-to-lake takes the last good load along", async () => {
    const root = makeProject(vendors());
    useLake(root, { block: { enabled: false, ...localLakeBlock() } });
    const env = cliEnv({ CROFT_EXTENSION_DIR: lakeReady.dir, CROFT_TEST_HARNESS: "1" });
    expect((await runIn(root, [], at(0))).exit).toBe(0);
    await closeAllWarehouses();
    const asked = await cli(root, ["move-to-lake", "--json"], env);
    expect(asked.json?.confirmation, asked.stdout + asked.stderr).toBeDefined();
    expect((await cli(root, ["confirm", asked.json!.confirmation.token, "--json"], env)).code).toBe(0);
    rmSync(join(root, ".croft", "runs.sqlite"), { force: true });
    api.down.compute = 500;
    const out = await runIn(root, [], { ...at(4), shell: { CROFT_EXTENSION_DIR: lakeReady.dir } });
    expect(stepOf(out, "compute").usingLastGood).toEqual({ loadedAt: "2026-09-21T06:00:00-07:00", ageSeconds: 4 * 3600 });
  });

  test("the lake remembers the last good load for a machine with no run history", async () => {
    const root = makeProject(vendors());
    useLake(root, { block: localLakeBlock() });
    const run = (o: Parameters<typeof runIn>[2]) => runIn(root, [], { ...o, shell: { CROFT_EXTENSION_DIR: lakeReady.dir } });
    expect((await run(at(0))).exit).toBe(0);
    await closeAllWarehouses();
    rmSync(join(root, ".croft"), { recursive: true, force: true });
    api.down.compute = 500;
    const out = await run(at(4));
    expect(out.exit).toBe(0);
    expect(stepOf(out, "compute").usingLastGood).toEqual({ loadedAt: "2026-09-21T06:00:00-07:00", ageSeconds: 4 * 3600 });
    // Its reader is not refused the part, and the run knows from the lake that nothing it reads changed.
    expect(stepOf(out, "spend")).toMatchObject({ status: "skipped", skippedBecause: "up to date: compute, hosting did not change" });
  });
});

describe("when the source comes back", () => {
  test("its readers are rebuilt on the new data", async () => {
    const root = await loadedThenDown();
    await runIn(root, [], at(1));
    delete api.down.compute;
    api.rows.compute = [{ id: 1, amount: 11 }, { id: 2, amount: 20 }, { id: 3, amount: 30 }];
    const out = await runIn(root, [], at(2));
    expect(out.exit).toBe(0);
    expect(stepOf(out, "compute").status).toBe("ok");
    expect(stepOf(out, "spend")).toMatchObject({ status: "ok" });
    expect((await spend(root)).filter((r) => r.vendor === "compute").map((r) => r.amount)).toEqual([11, 20, 30]);
    const status = await statusOf(root, 3);
    expect(status.row("compute").usingLastGood).toBeUndefined();
    expect(status.state.data.healthy).toBe(true);
    expect(status.state.problems.map((p) => p.code)).not.toContain("SOURCE_FAILED");
  });
});

describe("what allowFailure does not cover", () => {
  async function failsAsBefore(root: string, code: string) {
    const out = await runIn(root, [], at(1));
    expect(stepOf(out, "compute").error?.code).toBe(code);
    expect(stepOf(out, "compute").usingLastGood).toBeUndefined();
    expect(stepOf(out, "spend").status).toBe("skipped");
    expect(out.exit).not.toBe(0);
    expect(out.data.status).toBe("failed");
    return out;
  }

  test("a failed blocking check: the data is wrong, not missing", async () => {
    const root = makeProject(vendors("\n  allowFailure: true, checks: [\"amount > 0\"],"));
    await runIn(root, [], at(0));
    api.rows.compute = [{ id: 3, amount: -1 }];
    await failsAsBefore(root, "CHECK_FAILED");
  });

  test("a load that would shrink the table", async () => {
    const root = makeProject({ ...vendors(), "assets/compute.ts": source("compute", "\n  allowFailure: true,").replace('key: "id",', "") });
    await runIn(root, [], at(0));
    api.rows.compute = [];
    await failsAsBefore(root, "SHRINK_GUARD");
  });

  /** compute's code runs `broken` once a flag file is there: a loaded module stays loaded in this process. */
  async function breaksItself(broken: string, extra = "") {
    const root = makeProject(vendors());
    const flag = join(root, "broken.flag");
    writeFiles(root, {
      "assets/compute.ts": source("compute", `\n  allowFailure: true,${extra}`)
        .replace('import { ingest }', 'import { existsSync } from "node:fs";\nimport { ingest }')
        .replace("{ http }", "{ http, secret }")
        .replace("yield (", `if (existsSync(${JSON.stringify(flag)})) ${broken};\n    yield (`),
    });
    expect((await runIn(root, [], at(0))).exit).toBe(0);
    writeFiles(root, { "broken.flag": "" });
    return root;
  }

  test("a mistake in the asset's own code", async () => {
    await failsAsBefore(await breaksItself('JSON.parse("{")'), "ASSET_CODE_ERROR");
  });

  test("a missing secret", async () => {
    await failsAsBefore(await breaksItself('secret("VENDOR_TOKEN")', ' secrets: ["VENDOR_TOKEN"],'), "SECRET_MISSING");
  });

  test("an answer that says the request is wrong: a 404 is for the asset to change", async () => {
    const root = await loadedThenDown(vendors(), 404);
    await failsAsBefore(root, "HTTP_ERROR");
  });

  test("which HTTP answers count as the source failing", () => {
    const http = (reason: string, status: number | null = null) => isSourceFailure(problem("HTTP_ERROR", { message: "x", hint: "h", details: { reason, status } }));
    expect([401, 402, 403, 408, 429, 500, 502, 503, 599].filter((n) => !http("status", n))).toEqual([]);
    expect([400, 404, 405, 409, 410, 422].filter((n) => http("status", n))).toEqual([]);
    expect([http("network"), http("timeout"), http("invalid_json", 200), http("invalid_url")]).toEqual([true, true, true, false]);
    expect(isSourceFailure(problem("HTTP_ERROR", { message: "x", hint: "h", details: { reason: "network", lateRows: 2 } }))).toBe(false);
  });

  test("--from and --rebuild: what a person asked for did not happen", async () => {
    const root = makeProject({ ...vendors(), "assets/compute.ts": source("compute", '\n  allowFailure: true, incremental: "amount",') });
    await runIn(root, [], at(0));
    api.down.compute = 500;
    const from = await runIn(root, ["compute"], { ...at(1), from: "1" });
    expect(from.exit).toBe(1);
    expect(stepOf(from, "compute").usingLastGood).toBeUndefined();
    const asked = await runIn(root, ["compute"], { ...at(1), rebuild: true });
    const token = asked.confirmation!.token;
    const rebuild = await runIn(root, ["compute"], { ...at(1), rebuild: true, confirmToken: token });
    expect(rebuild.exit).toBe(1);
    expect(stepOf(rebuild, "compute").usingLastGood).toBeUndefined();
  });
});

describe("a source croft cannot see", () => {
  test('fail("SOURCE_UNAVAILABLE") from asset code counts as the source failing', async () => {
    const flag = join(makeProject({}), "down.flag");
    const own = `import { fail, ingest } from "@zabaca/croft";
import { existsSync } from "node:fs";
export default ingest({
  key: "id", allowFailure: true,
  async *rows() {
    if (existsSync(${JSON.stringify(flag)})) fail("SOURCE_UNAVAILABLE", "the database refused the connection");
    yield [{ id: 1, amount: 1 }];
  },
});
`;
    const root = makeProject({ ...vendors(), "assets/compute.ts": own });
    await runIn(root, [], at(0));
    writeFileSync(flag, "");
    const out = await runIn(root, [], at(1));
    expect(out.exit).toBe(0);
    expect(stepOf(out, "compute")).toMatchObject({ error: { code: "SOURCE_UNAVAILABLE" }, attempt: 3 });
    expect(stepOf(out, "compute").error?.message).toContain("the database refused the connection");
    expect(stepOf(out, "compute").usingLastGood).toBeDefined();
  });
});

describe("notifications", () => {
  const failure = (o: Partial<ScheduledFailure> = {}): ScheduledFailure => ({
    project: "shop", runId: "r_0921_0700_ab12",
    failed: [{ asset: "compute", usingLastGood: { loadedAt: "2026-09-21T06:00:00-07:00", ageSeconds: 93_600 }, error: {
      severity: "error", code: "HTTP_ERROR", message: "GET https://api.example.com failed with 500 after 4 attempts", hint: "", docs: "",
    } }],
    ...o,
  });
  const plain = { text: (t: string) => t, data: (t: string) => t };

  test("the words say the source failed and how old the data in use is", () => {
    const m = desktopMessage("shop", failure().failed, plain, "r_1", { scheduled: true });
    expect(m.body).toBe("compute failed in a scheduled run: HTTP_ERROR: GET https://api.example.com failed with 500 after 4 attempts. "
      + "The run went on with its data from 26 h ago. See it with: croft logs compute --failed");
  });

  test("a run nobody watches posts the webhook, not the desktop, when a source failed; a run at a terminal does not", async () => {
    const root = await loadedThenDown();
    const told: ScheduledFailure[] = [];
    const hooks = { notifyScheduledFailure: async (_r: string, f: ScheduledFailure) => void told.push(f) };
    await runIn(root, [], { ...at(1), hooks });
    expect(told).toEqual([]);                          // no webhook in croft.json: nothing to post
    writeFiles(root, { "croft.json": JSON.stringify({ database: "warehouse.duckdb", timezone: "America/Los_Angeles", notify: { webhook: "http://127.0.0.1:9/hook" } }) });
    await runIn(root, [], { ...at(2), hooks, interactive: true });
    expect(told).toEqual([]);
    await runIn(root, [], { ...at(3), hooks });
    expect(told.map((f) => [f.scheduled, f.failed.map((x) => x.asset)])).toEqual([[false, ["compute"]]]);
    // A failure the exit code already says is not posted for a run by hand, as before.
    api.down.hosting = 500;
    delete api.down.compute;
    await runIn(root, [], { ...at(4), hooks });
    expect(told.length).toBe(1);
  });

  test("an unscheduled run's notification never shows on the desktop", async () => {
    const root = makeProject(vendors());
    await notifyScheduledFailure(root, failure({ scheduled: false }), { processEnv: { CROFT_NOTIFY_DRY: "1" } });
    await expect(Bun.file(notificationsPath(join(root, ".croft"))).exists()).resolves.toBe(false);
  });
});

/** A source that serves `pages` one request at a time, then answers `status` once `failAfter` of them were served. */
function pagedSource() {
  let pages: Record<string, unknown>[][] = [];
  let served = 0;
  let failAfter = Infinity;
  let status = 500;
  let retryAfter: string | undefined;
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch() {
      if (served >= failAfter) return new Response("upstream exploded", { status, ...(retryAfter ? { headers: { "retry-after": retryAfter } } : {}) });
      return Response.json(pages[served++] ?? []);
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/events`,
    serve(next: Record<string, unknown>[][], o: { failAfter?: number; status?: number; retryAfter?: string } = {}) {
      pages = next;
      served = 0;
      failAfter = o.failAfter ?? Infinity;
      status = o.status ?? 500;
      retryAfter = o.retryAfter;
    },
    stop: () => server.stop(true),
  };
}

const events = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: from + i, seq: from + i }));

describe("a load that did not finish is not mixed in", () => {
  const source = pagedSource();
  const before = PARTIAL_COMMIT.rows;
  beforeEach(() => void (PARTIAL_COMMIT.rows = 7));
  afterEach(() => void (PARTIAL_COMMIT.rows = before));
  afterAll(() => source.stop());

  const ingestOf = (extra = "\n  allowFailure: true,") => `import { ingest } from "@zabaca/croft";
export default ingest({
  key: "id", incremental: "seq",${extra}
  async *rows({ http }) {
    for (;;) {
      const page = (await http.get("${source.url}")).json<Record<string, unknown>[]>();
      if (!page.length) return;
      yield page;
    }
  },
});
`;
  const project = (extra?: string) => makeProject({
    ...vendors(), "assets/events.ts": ingestOf(extra), "assets/totals.sql": "SELECT count(*)::INTEGER AS n FROM events\n",
  });
  const counted = async (root: string, table: string) => Number((await rows(root, `select count(*) n from ${table}`))[0]!.n);
  const total = async (root: string) => Number((await rows(root, "select n from totals"))[0]!.n);
  const codes = (out: Awaited<ReturnType<typeof runIn>>) => out.problems.map((p) => p.code);

  // A part holds back the newest cursor value it has seen, so a page of 8 saves 7 rows.
  /** 6 good rows, then 26 h later a load that saves 7 more before every attempt gets `status`. */
  async function partlyLoaded(o: { status?: number; retryAfter?: string; extra?: string } = {}) {
    const root = project(o.extra);
    source.serve([events(1, 6)]);
    expect((await runIn(root, [], at(0))).exit).toBe(0);
    source.serve([events(7, 8)], { failAfter: 1, ...o });
    return { root, out: await runIn(root, [], at(26)) };
  }

  test("a good load, then a load that saves part and fails: readers keep what they were built on and the run fails", async () => {
    const { root, out } = await partlyLoaded();
    expect(await counted(root, "events")).toBe(13);
    expect(await total(root)).toBe(6);
    expect(out.exit).toBe(1);
    expect(out.data.status).toBe("failed");
    expect(stepOf(out, "events").usingLastGood).toBeUndefined();
    expect(stepOf(out, "totals")).toMatchObject({
      status: "skipped",
      skippedBecause: `input events failed (${out.data.runId}); a newer load of events was saved only in part, so what reads it keeps what it was built on`,
    });
    expect(codes(out)).not.toContain("SOURCE_FAILED");
    const said = out.problems.find((p) => p.code === "NO_GOOD_LOAD")!;
    expect(said).toMatchObject({ severity: "error", asset: "events", details: { loadedAt: "2026-09-21T06:00:00-07:00", ageSeconds: 93_600 } });
    expect(said.message).toContain("saved only in part");
    expect(said.message).toContain("26 h old");

    // The next run, with the source still down, saves nothing: the same.
    const again = await runIn(root, [], at(27));
    expect(again.exit).toBe(1);
    expect(stepOf(again, "totals").status).toBe("skipped");
    expect(await total(root)).toBe(6);

    // A run that does not load events at all.
    const reader = await runIn(root, ["totals"], at(28));
    expect(reader.exit).toBe(1);
    expect(stepOf(reader, "totals")).toMatchObject({ status: "skipped", skippedBecause: "input events holds part of a load that did not finish, so this keeps what it was built on" });
    expect(codes(reader)).toContain("NO_GOOD_LOAD");
    expect(await total(root)).toBe(6);

    // Back: the load finishes, and readers go on.
    source.serve([events(14, 2)]);                    // the load resumes after the last part saved
    const back = await runIn(root, [], at(29));
    expect(back.exit).toBe(0);
    expect(await total(root)).toBe(15);
  });

  test("rows that came late in a load that failed, then a plain outage", async () => {
    const root = project();
    source.serve([events(20, 6)]);
    await runIn(root, [], at(0));
    source.serve([events(30, 8), events(40, 8), events(1, 2)], { failAfter: 3 });
    const late = await runIn(root, [], at(1));
    expect(stepOf(late, "events").error?.details?.lateRows).toBe(2);
    expect(late.exit).toBe(1);
    source.serve([], { failAfter: 0 });
    const out = await runIn(root, [], at(2));
    expect(out.exit).toBe(1);
    expect(stepOf(out, "totals").status).toBe("skipped");
    expect(await total(root)).toBe(6);
  });

  test("a load still running elsewhere skips its reader without failing", async () => {
    const { root } = await partlyLoaded();
    const db = RunsDb.open(join(root, ".croft"));
    try {
      tryAcquire(db, ["events"], "r_other");
      const out = await runIn(root, ["totals"], at(27));
      expect(out.exit).toBe(0);
      expect(stepOf(out, "totals").skippedBecause).toBe("input events is being loaded by run r_other, which has saved only part of that load so far");
      release(db, "r_other");
    } finally {
      db.close();
    }
  });

  const confirmed = async (root: string, argv: string[]) => {
    await closeAllWarehouses();
    let r = await cli(root, [...argv, "--json"]);
    if (r.code === 5) r = await cli(root, ["confirm", r.json!.confirmation.token, "--json"]);
    expect(r.json?.problems.filter((p: { severity: string }) => p.severity === "error")).toEqual([]);
    await closeAllWarehouses();
    return r;
  };

  test("a first load that never finished, deleted and restored, is still not a load", async () => {
    const root = project();
    source.serve([events(1, 8)], { failAfter: 1 });       // of 12 rows: 500 part way, 7 saved
    expect((await runIn(root, [], at(0))).exit).toBe(1);
    expect(await counted(root, "events")).toBe(7);
    await confirmed(root, ["delete", "events"]);
    await confirmed(root, ["restore", "events"]);
    source.serve([], { failAfter: 0 });
    const out = await runIn(root, [], at(1));
    expect(out.exit).toBe(1);
    expect(stepOf(out, "events").usingLastGood).toBeUndefined();
    expect(stepOf(out, "totals").status).toBe("skipped");
    expect(await rows(root, "select 1 from information_schema.tables where table_name = 'totals'")).toEqual([]);
  });

  test("a table with a part in it keeps that through delete and restore", async () => {
    const { root } = await partlyLoaded();
    await confirmed(root, ["delete", "events"]);
    await confirmed(root, ["restore", "events"]);
    const out = await runIn(root, [], at(27));
    expect(out.exit).toBe(1);
    expect(await total(root)).toBe(6);
  });

  test("a version trashed with no record of its load is not known to be whole", async () => {
    const root = project();
    source.serve([events(1, 6)]);
    await runIn(root, [], at(0));
    await confirmed(root, ["delete", "events"]);
    // As a version trashed before the record went with it.
    const dir = join(root, ".croft", "trash", "events");
    const file = join(dir, readdirSync(dir).find((f) => f.endsWith(".duckdb"))!);
    const db = await DuckDBInstance.create(file);
    const c = await db.connect();
    await c.run("DROP TABLE _croft.meta");
    c.disconnectSync();
    db.closeSync();
    await confirmed(root, ["restore", "events"]);
    source.serve([], { failAfter: 0 });
    const out = await runIn(root, [], at(1));
    expect(out.exit).toBe(1);
    expect(stepOf(out, "events").usingLastGood).toBeUndefined();
  });

  test("inside a known wait, a first load saved in part blocks its readers", async () => {
    const root = project();
    source.serve([events(1, 8)], { failAfter: 1, status: 429, retryAfter: "7200" });
    expect((await runIn(root, [], at(0))).exit).toBe(1);
    const held = await runIn(root, [], at(0.5));
    expect(codes(held)).toContain("HTTP_WAIT");
    expect(held.exit).toBe(1);
    expect(stepOf(held, "totals").status).toBe("skipped");
  });

  test("inside a known wait, so does a part saved after a good load", async () => {
    const { root } = await partlyLoaded({ status: 429, retryAfter: "7200" });
    const held = await runIn(root, [], at(26.5));
    expect(codes(held)).toContain("HTTP_WAIT");
    expect(held.exit).toBe(1);
    expect(await total(root)).toBe(6);
  });

  describe("is told to whoever is not watching", () => {
    const webhook = { webhook: "http://127.0.0.1:9/hook" };
    const listen = () => {
      const told: ScheduledFailure[] = [];
      return { told, hooks: { notifyScheduledFailure: async (_r: string, f: ScheduledFailure) => void told.push(f) } };
    };
    const configure = (root: string) => writeFiles(root, { "croft.json": JSON.stringify({ database: "warehouse.duckdb", timezone: "America/Los_Angeles", notify: webhook }) });

    test("a scheduled run that fails only with NO_GOOD_LOAD notifies", async () => {
      const { root } = await partlyLoaded();
      const db = RunsDb.open(join(root, ".croft"));
      db.setScheduling({ state: "on" } as Parameters<RunsDb["setScheduling"]>[0]);
      db.close();
      const { told, hooks } = listen();
      const out = await runIn(root, ["totals"], { ...at(27), trigger: "schedule", human: false, hooks });
      expect(out.exit).toBe(1);
      expect(out.data.steps.map((s) => s.status)).toEqual(["skipped"]);
      expect(told.map((f) => f.failed.map((x) => [x.asset, x.error?.code]))).toEqual([[["events", "NO_GOOD_LOAD"]]]);
    });

    test("so does a run by hand that nobody watches, to the webhook; one at a terminal does not", async () => {
      const { root } = await partlyLoaded();
      configure(root);
      const { told, hooks } = listen();
      await runIn(root, ["totals"], { ...at(27), hooks, interactive: true });
      expect(told).toEqual([]);
      await runIn(root, ["totals"], { ...at(28), hooks });
      expect(told.map((f) => [f.scheduled, f.failed.map((x) => x.asset)])).toEqual([[false, ["events"]]]);
    });

    test("the words say the report was not rebuilt, not that a step failed", () => {
      const error = { severity: "error" as const, code: "NO_GOOD_LOAD", message: "events has no good load on record", hint: "", docs: "" };
      const m = desktopMessage("shop", [{ asset: "events", error }], { text: (t) => t, data: (t) => t }, "r_1", { scheduled: true });
      expect(m.body).toBe("What reads events was not rebuilt in a scheduled run: NO_GOOD_LOAD: events has no good load on record. See it with: croft logs events --failed");
    });
  });

  describe("when the source is gone for good", () => {
    test("a run whose rows() yields nothing takes the table as it is", async () => {
      const flag = join(makeProject({}), "gone.flag");
      const root = project();
      writeFiles(root, {
        "assets/events.ts": ingestOf()
          .replace('import { ingest }', 'import { existsSync } from "node:fs";\nimport { ingest }')
          .replace("for (;;) {", `if (existsSync(${JSON.stringify(flag)})) return;\n    for (;;) {`),
      });
      source.serve([events(1, 6)]);
      await runIn(root, [], at(0));
      source.serve([events(7, 8)], { failAfter: 1 });
      expect((await runIn(root, [], at(26))).exit).toBe(1);
      writeFileSync(flag, "");
      const out = await runIn(root, ["events"], at(27));
      expect(out.exit).toBe(0);
      expect(await total(root)).toBe(13);
    });

    test("restoring the version from before the part load brings back a table to build from", async () => {
      const root = project();
      source.serve([events(1, 6)]);
      await runIn(root, [], at(0));
      // A rebuild trashes the good table, saves part of the new one and fails.
      source.serve([events(7, 8)], { failAfter: 1 });
      const asked = await runIn(root, ["events"], { ...at(1), rebuild: true });
      expect((await runIn(root, ["events"], { ...at(1), rebuild: true, confirmToken: asked.confirmation!.token })).exit).toBe(1);
      expect(await counted(root, "events")).toBe(7);
      await confirmed(root, ["restore", "events"]);
      source.serve([], { failAfter: 0 });
      const out = await runIn(root, [], at(2));
      expect(out.exit).toBe(0);
      expect(await total(root)).toBe(6);
      expect(stepOf(out, "events").usingLastGood?.loadedAt).toBe("2026-09-21T06:00:00-07:00");
    });
  });

  test("an ingest without allowFailure is as before inside a wait", async () => {
    const root = project("");
    source.serve([events(1, 8)], { failAfter: 1, status: 429, retryAfter: "7200" });
    expect((await runIn(root, [], at(0))).exit).toBe(1);
    const held = await runIn(root, [], at(0.5));
    expect(held.exit).toBe(0);
    expect(await total(root)).toBe(7);
  });
});

describe("a report built by a run that does not load the source", () => {
  test("says SOURCE_FAILED with the age, also through a transform that is not rebuilt", async () => {
    const root = makeProject({
      ...vendors(), "assets/spend.sql": "SELECT vendor, amount FROM compute_amounts UNION ALL SELECT 'hosting', amount FROM hosting\n",
      "assets/compute_amounts.sql": "SELECT 'compute' AS vendor, amount FROM compute\n",
    });
    await runIn(root, [], at(0));
    api.down.compute = 500;
    await runIn(root, [], at(1));
    api.rows.hosting = [{ id: 1, amount: 5 }, { id: 2, amount: 6 }];
    const out = await runIn(root, ["hosting"], at(26));
    expect(out.exit).toBe(0);
    expect(out.data.steps.map((s) => [s.asset, s.status])).toEqual([["hosting", "ok"], ["spend", "ok"]]);
    const said = out.problems.filter((p) => p.code === "SOURCE_FAILED");
    expect(said.map((p) => [p.asset, p.severity])).toEqual([["compute", "warning"]]);
    expect(said[0]!.message).toContain("its data from 2026-09-21T06:00:00-07:00 (26 h old)");
  });

  test("says nothing once the source has loaded again", async () => {
    const root = await loadedThenDown();
    await runIn(root, [], at(1));
    delete api.down.compute;
    await runIn(root, ["compute"], at(2));
    api.rows.hosting = [{ id: 1, amount: 7 }];
    const out = await runIn(root, ["hosting"], at(3));
    expect(out.problems.map((p) => p.code)).not.toContain("SOURCE_FAILED");
  });
});

describe("the age, wherever the failure is told", () => {
  test("logs --runs", async () => {
    const root = await loadedThenDown();
    await runIn(root, [], at(26));
    await closeAllWarehouses();
    const text = await cli(root, ["logs", "--runs"]);
    expect(text.stdout).toContain("may fail: used data 26 h old");
  });

  test("a notification of a run in which something else failed too", () => {
    const error = { severity: "error" as const, code: "HTTP_ERROR", message: "boom", hint: "", docs: "" };
    const m = desktopMessage("shop", [
      { asset: "compute", error, usingLastGood: { loadedAt: "2026-09-21T06:00:00-07:00", ageSeconds: 93_600 } },
      { asset: "hosting", error },
    ], { text: (t) => t, data: (t) => t }, "r_1");
    expect(m.body).toContain("compute failed too; the run used its data from 26 h ago.");
  });

  test("a table whole but with no record says no good load is on record", async () => {
    const root = await loadedThenDown();
    await closeAllWarehouses();
    rmSync(join(root, ".croft"), { recursive: true, force: true });
    const db = await DuckDBInstance.create(join(root, "warehouse.duckdb"));
    const c = await db.connect();
    await c.run("DELETE FROM _croft.meta WHERE key LIKE 'last_good:%'");
    c.disconnectSync();
    db.closeSync();
    const out = await runIn(root, [], at(1));
    expect(out.exit).toBe(1);
    expect(stepOf(out, "spend").skippedBecause).toBe(
      `input compute failed (${out.data.runId}); compute may fail, but no good load of it is on record to use: a load that finishes records one`);
  });
});

describe("a file another program holds while a reader is about to be built", () => {
  /** `selectors` run off a terminal while the file is held, let go once the first attempt has failed. */
  async function runHeld(root: string, selectors: string[], hours: number) {
    const { releaseHolder, spawnHolder, cleanup } = await import("../read/testkit.ts");
    await closeAllWarehouses();
    const holder = spawnHolder(join(root, "warehouse.duckdb"), "release");
    try {
      await holder.waitFor("held");
      return await runIn(root, selectors, {
        ...at(hours), lockWaitMs: 500, retryDelaysMs: [2000, 2000],
        onEvent: (_line, e) => void (e.type === "retry" && releaseHolder(holder)),
      });
    } finally {
      cleanup();
    }
  }
  const attempts = (root: string, runId: string, asset: string) => {
    const db = RunsDb.open(join(root, ".croft"));
    try {
      return db.stepsFor(runId).filter((s) => s.asset === asset).map((s) => [s.attempt, s.status, s.error?.code ?? null]);
    } finally {
      db.close();
    }
  };

  for (const [what, extra] of [["without allowFailure", ""], ["with it", "\n  allowFailure: true,"]] as const) {
    test(`${what}: the attempt is recorded and retried`, async () => {
      const root = makeProject(vendors(extra));
      await runIn(root, [], at(0));
      const out = await runHeld(root, ["spend"], 1);
      expect(out.exit).toBe(0);
      expect(stepOf(out, "spend")).toMatchObject({ status: "ok", attempt: 2 });
      expect(attempts(root, out.data.runId, "spend")).toEqual([[1, "failed", "DB_HELD_BY_OTHER_PROGRAM"], [2, "ok", null]]);
    }, 30_000);
  }

  test("an ingest held in a wait is still only held", async () => {
    const root = await loadedThenDown(vendors(), 429);
    api.retryAfter = "7200";
    await runIn(root, [], at(1));
    const out = await runHeld(root, [], 1.5);
    expect(stepOf(out, "compute").status).toBe("skipped");
    expect(out.exit).toBe(0);
  }, 30_000);

  test("a project without allowFailure never reads the warehouse for its inputs", async () => {
    const root = makeProject(vendors(""));
    await runIn(root, [], at(0));
    const read = spyOn(DuckWarehouse.prototype, "read");
    try {
      await runIn(root, ["spend"], at(1));
      await runIn(root, [], at(2));
      expect(read.mock.calls.map((c) => c[1]?.purpose ?? "").filter((p) => p.startsWith("find the last good load"))).toEqual([]);
    } finally {
      read.mockRestore();
    }
  });
});

describe("declaring it", () => {
  test("allowFailure is true or false, and only an ingest's", async () => {
    const load = async (body: string) => {
      const root = makeProject({ "assets/thing.ts": body });
      return loadTsAsset({ name: "thing", file: "assets/thing.ts", path: join(root, "assets/thing.ts") }, { root, timezone: "America/Los_Angeles" });
    };
    const ok = await load(source("compute", "\n  allowFailure: true,"));
    expect(ok.spec?.allowFailure).toBe(true);
    const bad = await load(source("compute", '\n  allowFailure: "yes",'));
    expect(bad.problems[0]).toMatchObject({ code: "ASSET_INVALID", message: 'allowFailure must be true or false, got "yes"' });
    const transform = await load(`import { transform } from "@zabaca/croft";
export default transform({ inputs: ["x"], allowFailure: true, async *rows() {} });
`);
    expect(transform.problems.some((p) => p.severity === "error" && p.message.includes("allowFailure"))).toBe(true);
  });
});
