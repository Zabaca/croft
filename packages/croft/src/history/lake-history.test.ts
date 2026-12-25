// A lake's history (history/lake-history.ts, D216): what one machine ran, asked, spent and cleaned is known to the next.
// Each "machine" is a project folder of its own (its own .croft) naming the same lake, with its own CROFT_MACHINE_ID,
// against a real Postgres and a test bucket, as in lake-mirror.test.ts.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { cli, cleanup, makeProject, type CliResult, writeFiles } from "../cli/commands/inspect-testkit.ts";
import { lakeRigReady, type LakeRig, rigConnection, type RigLake, startLakeRig, useLake } from "../db/lake-testkit.ts";
import { closeAllWarehouses, openWarehouse } from "../db/warehouse.ts";
import { currentIdentity } from "../core/proc.ts";
import { pauseHooks } from "../db/test-pause.ts";
import { signal, tree } from "../db/lease-machines-testkit.ts";
import { until } from "../run/testkit.ts";
import { writeChildRecord } from "./logs.ts";
import { RunsDb } from "./runs-db.ts";
import { applyHistory, ensureHistory, KEEP_HISTORY, type LakeRun, pruneHistory, putConfirmations, putRuns, readHistory, syncHistory, syncProject } from "./lake-history.ts";
import { takeUnsent } from "./lake-unsent.ts";
import { CroftError } from "../core/errors.ts";
import { ProjectEnv } from "../project/env.ts";

const ready = lakeRigReady();
if (!ready.ready) console.warn(`[lake-history.test] SKIPPING the lake history tests: ${ready.skipReason}`);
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

/** An ingest of a few rows that says a lot and then fails while files/down exists. */
const NOISY = `import { fail, ingest } from "@zabaca/croft";
import { existsSync } from "node:fs";
import { join } from "node:path";
export default ingest({
  description: "noisy",
  key: "id",
  async *rows({ log }) {
    if (existsSync(join(import.meta.dir, "../files/down"))) {
      for (let i = 0; i < 2000; i++) log("line " + i + " " + "x".repeat(100));
      log("the last thing it said");
      fail("SOURCE_UNAVAILABLE", "the source is down");
    }
    yield [{ id: 1 }, { id: 2 }, { id: 3 }];
  },
});
`;
const FILES: Record<string, string> = { "assets/noisy.ts": NOISY };

interface Machine { root: string; stateDir: string; env: Record<string, string>; lake: RigLake }

function machine(lake: RigLake, id: string, o: { from?: Machine; files?: Record<string, string>; config?: Record<string, unknown> } = {}): Machine {
  const p = makeProject({ files: o.from ? {} : o.files ?? FILES });
  if (o.from) for (const d of ["assets", "files"]) cpSync(join(o.from.root, d), join(p.root, d), { recursive: true });
  useLake(p.root, { block: lake.block, env: lake.env });
  if (o.config) {
    const file = join(p.root, "croft.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...o.config }));
  }
  return { root: p.root, stateDir: p.stateDir, lake, env: { CROFT_EXTENSION_DIR: ready.dir, CROFT_MACHINE_ID: id, CROFT_RETRY_DELAYS: "0,0", ...lake.env } };
}

const croft = (m: Machine, argv: string[], env: Record<string, string> = {}): Promise<CliResult> => cli([...argv, "--json"], { cwd: m.root, env: { ...m.env, ...env } });
const run = async (m: Machine, argv: string[] = [], env: Record<string, string> = {}, exit = 0): Promise<CliResult> => {
  const r = await croft(m, ["run", ...argv, "--foreground"], env);
  expect(r.exit, r.stdout).toBe(exit);
  return r;
};
const codes = (r: CliResult): string[] => r.json.problems.map((p: { code: string }) => p.code);

/** The same in a process of its own. */
async function own(m: Machine, argv: string[], env: Record<string, string> = {}): Promise<CliResult> {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../bin/croft.mjs"), ...argv, "--json"], {
    cwd: m.root, stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...m.env, ...env },
  });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exit, stdout, stderr, json: JSON.parse(stdout) };
}

/** A process of its own where CROFT_NOW is the clock of everything it does. */
const at = (m: Machine, hours: number, argv: string[]): Promise<CliResult> =>
  own(m, argv, { CROFT_NOW: new Date(Date.parse("2026-03-01T00:00:00Z") + hours * 3_600_000).toISOString() });

/** A process of a machine whose own clock is wrong by `hours`: the clock of everything it does. */
const wrongBy = (m: Machine, hours: number, argv: string[]): Promise<CliResult> => own(m, argv, {
  CROFT_TEST_HARNESS: "1", CROFT_NOW: new Date(Date.now() + hours * 3_600_000).toISOString(), CROFT_TEST_CLOCK_SKEW_MS: String(hours * 3_600_000),
});

/** Every file under a lake's folder, relative to it. */
function lakeFiles(lake: RigLake): string[] {
  if (!existsSync(lake.files)) return [];
  return (readdirSync(lake.files, { recursive: true }) as string[]).sort();
}

describe("a lake's history on a second machine", () => {
  maybe("a failure on one machine is read on another: the run, the error and the last lines of the log, with no bucket", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    await run(a);
    writeFiles(a.root, { "files/down": "" });
    const failed = await run(a, [], {}, 1);
    const runId = failed.json.data.runId;
    // The history is rows of the catalog: nothing of it is a file in the bucket, however long the log was.
    expect(lakeFiles(lake).filter((f) => f.includes("_croft"))).toEqual([]);

    // B reaches the catalog and no bucket.
    const b = machine(lake, "machine-b", { from: a, config: {} });
    const file = join(b.root, "croft.json");
    const config = JSON.parse(readFileSync(file, "utf8"));
    config.lake.bucket.endpoint = "127.0.0.1:1";
    writeFileSync(file, JSON.stringify(config));

    const listed = await croft(b, ["logs", "--runs"]);
    expect(listed.json.data, listed.stdout).not.toBeNull();
    expect(listed.json.data.runs.map((r: any) => [r.runId ?? r.id, r.status])).toContainEqual([runId, "failed"]);
    const logs = await croft(b, ["logs", "noisy", "--failed"]);
    const step = logs.json.data.steps[0];
    expect([step.runId, step.status, step.error.code, step.error.message]).toEqual([runId, "failed", "SOURCE_UNAVAILABLE", expect.stringContaining("the source is down")]);
    expect(step.lines.some((l: string) => l.includes("the last thing it said"))).toBe(true);
    // The tail only: the first of the two thousand lines stayed on A.
    const whole = await croft(b, ["logs", "noisy", "--failed", "--lines", "5000"]);
    const lines: string[] = whole.json.data.steps[0].lines;
    expect([lines.length <= 200, lines.join("\n").length <= 64 * 1024, lines.some((l) => l.includes("line 0 "))]).toEqual([true, true, false]);
    // wait says of that run what A's run said.
    const waited = await croft(b, ["wait", runId]);
    expect([waited.exit, waited.json.data.status]).toEqual([1, "failed"]);
    // status on B shows the failure.
    const status = await croft(b, ["status"]);
    expect(status.json.data.assets[0].status).toBe("failed");
  }, 180_000);

  // One record the lake will not take must not keep back the others, the tokens or the maintenance clock, and is said.
  maybe("a record that cannot be written is left behind with a warning, and the rest is sent", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    const bad = (await run(a)).json.data.runId as string;
    const local = (sql: string, ...values: string[]) => {
      const db = new Database(join(a.stateDir, "runs.sqlite"));
      try {
        db.query(sql).run(...values);
      } finally {
        db.close();
      }
    };
    const { finished_at } = ((db) => {
      const row = db.query("SELECT finished_at FROM runs WHERE id = ?").get(bad) as { finished_at: string };
      db.close();
      return row;
    })(new Database(join(a.stateDir, "runs.sqlite"), { readonly: true }));
    local("UPDATE runs SET lake = NULL, finished_at = 'not a time' WHERE id = ?", bad);

    const next = await run(a);
    expect([codes(next), next.json.problems[0].severity], next.stdout).toEqual([["LAKE_HISTORY_UNSENT"], "warning"]);
    expect(next.json.problems[0].message).toContain(bad);
    expect(next.json.problems[0].details).toMatchObject({ runIds: [bad] });
    const asked = await croft(a, ["delete", "noisy"]);
    expect([asked.exit, codes(asked)], asked.stdout).toEqual([5, ["CONFIRMATION_REQUIRED", "LAKE_HISTORY_UNSENT"]]);

    const b = machine(lake, "machine-b", { from: a });
    const seen = (await croft(b, ["logs", "--runs"])).json.data.runs.map((r: { runId: string }) => r.runId);
    expect(seen).toContain(next.json.data.runId);
    const done = await croft(b, ["confirm", asked.json.confirmation.token]);
    expect([done.exit, done.json.data?.outcome], done.stdout).toEqual([0, "used"]);

    // It costs a write of its own each time, so it is tried once a day, and said to be unsent meanwhile.
    local("UPDATE runs SET finished_at = ? WHERE id = ?", finished_at, bad);
    const meanwhile = await run(a);
    expect([codes(meanwhile), meanwhile.json.problems[0].details.runIds], meanwhile.stdout).toEqual([["LAKE_HISTORY_UNSENT"], [bad]]);
    const unsent = () => {
      const db = new Database(join(a.stateDir, "runs.sqlite"), { readonly: true });
      try {
        return (db.query("SELECT id FROM runs WHERE lake IS NULL").all() as { id: string }[]).map((r) => r.id);
      } finally {
        db.close();
      }
    };
    expect(unsent()).toEqual([bad]);
    // Once it can be written it is, and nothing more is said.
    const tomorrow = await own(a, ["run", "--foreground"], { CROFT_NOW: new Date(Date.now() + 25 * 3_600_000).toISOString() });
    expect([tomorrow.exit, codes(tomorrow)], tomorrow.stdout).toEqual([0, []]);
    expect(unsent()).toEqual([]);
  }, 180_000);

  test("a send that fails as a whole is said, and one that only waits for another machine is not", async () => {
    const root = mkdtempSync(join(tmpdir(), "croft-unsent-"));
    const runs = RunsDb.open(join(root, ".croft"));
    try {
      const run = runs.createRun({ trigger: "manual", human: true, argv: ["run"], timeZone: "UTC" });
      runs.finishRun(run.id, "succeeded", null);
      const send = (failure: Error) => syncHistory({
        project: { config: { lake: { kind: "sqlite" } }, paths: { stateDir: join(root, ".croft") } } as never,
        env: ProjectEnv.load(root, {}), runs,
        warehouse: { holdLease: async () => null, write: async () => { throw failure; } } as never,
      });
      takeUnsent();
      await send(new CroftError("DB_BUSY", { message: "held by another machine", hint: "wait", retryable: true }));
      expect(takeUnsent()).toEqual([]);
      await send(new Error("permission denied for table ducklake_snapshot"));
      expect(takeUnsent()).toMatchObject([{ code: "LAKE_HISTORY_UNSENT", severity: "warning", message: expect.stringContaining("permission denied") }]);
      expect(runs.unsentRuns().map((r) => r.id)).toEqual([run.id]);
    } finally {
      runs.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a command with nothing to send but a record the lake refused today opens no lake and says it is unsent", async () => {
    const root = mkdtempSync(join(tmpdir(), "croft-unsent-"));
    const runs = RunsDb.open(join(root, ".croft"));
    try {
      const run = runs.createRun({ trigger: "manual", human: true, argv: ["run"], timeZone: "UTC" });
      runs.finishRun(run.id, "succeeded", null);
      runs.setSetting("lake_refused", { [run.id]: { at: runs.now().toISOString(), why: "not a time" } });
      takeUnsent();
      // A project whose lake cannot be opened: opening it would fail the send.
      const project = { config: { lake: { kind: "sqlite" } }, paths: { stateDir: join(root, ".croft") } } as never;
      expect(await syncProject(project, ProjectEnv.load(root, {}), { runId: run.id })).toBe(false);
      expect(takeUnsent()).toMatchObject([{ code: "LAKE_HISTORY_UNSENT", details: { runIds: [run.id], reason: "not a time" } }]);
    } finally {
      runs.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  maybe("what one machine asks to delete another confirms, once", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    await run(a);
    const asked = await croft(a, ["delete", "noisy"]);
    expect(asked.exit, asked.stdout).toBe(5);
    const token = asked.json.confirmation.token;

    const b = machine(lake, "machine-b", { from: a });
    const done = await croft(b, ["confirm", token]);
    expect([done.exit, done.json.data.outcome], done.stdout).toEqual([0, "used"]);
    for (const m of [a, b, machine(lake, "machine-c", { from: a })]) {
      const again = await croft(m, ["confirm", token]);
      expect([codes(again), again.json.problems[0].details.reason], again.stdout).toEqual([["CONFIRMATION_STALE"], "used"]);
    }
  }, 180_000);

  maybe("asking to delete does not wait out another machine's run, and the next write sends what was asked", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    await run(a);
    await rig.pg.sql(`UPDATE public.croft_lease SET holder = 'other', run_id = NULL, what = 'a scheduled run', host = 'elsewhere', clean = false,
      expires_at = clock_timestamp() + interval '1 hour' WHERE name = 'writer'`, lake.db);
    // A process of its own, as a person's command is: it must not wait as long as a write does (90 s off a terminal).
    const t0 = Date.now();
    const asked = await own(a, ["delete", "noisy"]);
    // timing-gap: the 90 s a write waits for another machine off a terminal ends by itself, so no timeout can tell; the ask takes about 6 s.
    expect([asked.exit, Date.now() - t0 < 45_000], asked.stdout).toEqual([5, true]);
    await rig.pg.sql("UPDATE public.croft_lease SET expires_at = '-infinity', clean = true WHERE name = 'writer'", lake.db);
    await run(a);
    const done = await croft(machine(lake, "machine-b", { from: a }), ["confirm", asked.json.confirmation.token]);
    expect([done.exit, done.json.data?.outcome], done.stdout).toEqual([0, "used"]);
  }, 180_000);

  maybe("a request budget spent on one machine holds another", async () => {
    let hits = 0;
    const api = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (hits++, Response.json([{ id: hits }])) });
    try {
      const lake = await rig.lake();
      const files = {
        "assets/paid.ts": `import { ingest } from "@zabaca/croft";
export default ingest({ key: "id", async *rows({ http }) { yield await (await http.get("http://127.0.0.1:${api.port}/")).json(); } });
`,
      };
      const config = { http: { budgets: { "127.0.0.1": { perDay: 2 } } } };
      const a = machine(lake, "machine-a", { files, config });
      await run(a);
      await run(a);
      const b = machine(lake, "machine-b", { from: a, config });
      const held = await croft(b, ["run", "--foreground"]);
      expect(hits, held.stdout).toBe(2);
      expect(codes(held).join()).toContain("HTTP");
    } finally {
      api.stop(true);
    }
  }, 180_000);

  maybe("budgets, tokens and the maintenance clock go by the lake's clock, not by a machine whose own is days behind", async () => {
    let hits = 0;
    const api = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (hits++, Response.json([{ id: hits }])) });
    try {
      const files = {
        "assets/paid.ts": `import { ingest } from "@zabaca/croft";
export default ingest({ key: "id", async *rows({ http }) { yield await (await http.get("http://127.0.0.1:${api.port}/")).json(); } });
`,
      };
      const config = { http: { budgets: { "127.0.0.1": { perDay: 2 } } } };
      // Spent by a machine three days behind: it counts on one whose clock is right.
      const spent = await rig.lake();
      const late = machine(spent, "machine-late", { files, config });
      for (const _ of [1, 2]) expect((await wrongBy(late, -72, ["run", "--foreground"])).exit).toBe(0);
      const held = await croft(machine(spent, "machine-b", { from: late, config }), ["run", "--foreground"]);
      expect([hits, codes(held).join().includes("HTTP")], held.stdout).toEqual([2, true]);
      // And spent by a right one: it counts on a machine three days behind.
      const other = await rig.lake();
      const a = machine(other, "machine-a", { files, config });
      for (const _ of [1, 2]) await run(a);
      await wrongBy(machine(other, "machine-late", { from: a, config }), -72, ["run", "--foreground"]);
      expect(hits).toBe(4);
    } finally {
      api.stop(true);
    }

    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    await run(a);
    expect((await own(a, ["maintain"])).exit).toBe(0);
    const passed = (await croft(a, ["status"])).json.data.lake.maintenance.lastOkAt;
    expect(passed).not.toBeNull();
    // A machine behind writes the lake: the pass stays on record.
    const behind = machine(lake, "machine-late", { from: a });
    expect((await wrongBy(behind, -72, ["run", "--foreground"])).exit).toBe(0);
    const seen = (await croft(machine(lake, "machine-c", { from: a }), ["status"])).json.data.lake.maintenance;
    expect(seen.lastOkAt).toBe(passed);
    // A token asked for two hours behind is a token of now.
    const asked = await wrongBy(behind, -2, ["delete", "noisy"]);
    expect(asked.exit, asked.stdout).toBe(5);
    const done = await croft(machine(lake, "machine-d", { from: a }), ["confirm", asked.json.confirmation.token]);
    expect([done.exit, done.json.data?.outcome], done.stdout).toEqual([0, "used"]);
  }, 180_000);

  maybe("a machine whose clock is 400 days ahead expires no snapshot that the lake's clock keeps", async () => {
    let hits = 0;
    const api = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json([{ id: 1, n: ++hits }]) });
    try {
      const lake = await rig.lake();
      const a = machine(lake, "machine-a", { files: {
        "assets/counts.ts": `import { ingest } from "@zabaca/croft";
export default ingest({ key: "id", async *rows({ http }) { yield await (await http.get("http://127.0.0.1:${api.port}/")).json(); } });
`,
      } });
      // More versions than are kept however old, so that only their age keeps the oldest.
      for (let i = 0; i < 8; i++) await run(a);
      const planned = await wrongBy(a, 400 * 24, ["maintain", "--dry-run"]);
      expect([planned.exit, planned.json.data.plan.expire], planned.stdout).toEqual([0, 0]);
      const passed = await wrongBy(a, 400 * 24, ["maintain"]);
      expect(passed.exit, passed.stdout).toBe(0);
      expect(passed.json.data.report.steps.find((s: any) => s.step === "expire")?.did, passed.stdout).toEqual({ snapshots: 0 });
    } finally {
      api.stop(true);
    }
  }, 180_000);

  maybe("a machine that starts empty makes a maintenance pass when the lake is due for one, and not before", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    const view = async (m: Machine, hours: number) => (await at(m, hours, ["status"])).json.data.lake.maintenance;
    const runAt = async (m: Machine, hours: number) => {
      const r = await at(m, hours, ["run", "--foreground"]);
      expect(r.exit, r.stdout).toBe(0);
    };
    await runAt(a, 0);
    const { nextDueAt: due, everyHours: every } = await view(a, 1);

    const b = machine(lake, "machine-b", { from: a });
    await runAt(b, 1);
    const early = await view(b, 1);
    expect([early.lastOkAt, early.nextDueAt]).toEqual([null, due]);

    const c = machine(lake, "machine-c", { from: a });
    await runAt(c, every + 1);
    const made = (await view(c, every + 1)).lastOkAt;
    expect(made).not.toBeNull();

    const d = machine(lake, "machine-d", { from: a });
    await runAt(d, every + 2);
    expect((await view(d, every + 2)).lastOkAt).toBe(made);
  }, 180_000);

  maybe("a job with no good run for too long is called overdue by every machine", async () => {
    const lake = await rig.lake();
    const config = { jobs: { nightly: { overdueAfterHours: 24 } } };
    const a = machine(lake, "machine-a", { config });
    const first = await at(a, 0, ["run", "--unattended", "--job", "nightly"]);
    expect([first.exit, codes(first).includes("JOB_OVERDUE")], first.stdout).toEqual([0, false]);

    const b = machine(lake, "machine-b", { from: a, config });
    const fine = await at(b, 23, ["status", "--check"]);
    expect([fine.exit, codes(fine)], fine.stdout).toEqual([0, []]);
    const late = await at(b, 30, ["status", "--check"]);
    expect([late.exit, codes(late), late.json.data.healthy], late.stdout).toEqual([1, ["JOB_OVERDUE"], false]);
    expect(codes(await at(b, 30, ["run", "--foreground"]))).toContain("JOB_OVERDUE");
    // Its own good run ends that.
    await at(b, 31, ["run", "--unattended", "--job", "nightly"]);
    expect(codes(await at(a, 32, ["status"]))).not.toContain("JOB_OVERDUE");
  }, 180_000);

  /** An unattended run whose after command waits for files/go and exits with what it holds. Resolves once that command
   *  runs; `end` lets it finish and returns the run's result. */
  async function inAfter(lake: RigLake) {
    const a = machine(lake, "machine-a", { config: { jobs: { nightly: { overdueAfterHours: 24 } }, after: { command: ["sh", "files/after.sh"] } } });
    writeFiles(a.root, { "files/after.sh": "touch files/started\nwhile [ ! -f files/go ]; do sleep 0.2; done\nexit $(cat files/go)\n" });
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../bin/croft.mjs"), "run", "--unattended", "--job", "nightly", "--json"], {
      cwd: a.root, stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...a.env },
    });
    let said = "";
    const heard = (async () => { const d = new TextDecoder(); for await (const chunk of child.stderr) said += d.decode(chunk, { stream: true }); })();
    await until(() => existsSync(join(a.root, "files/started")), 90_000);
    const finished = async () => {
      const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited, heard]);
      return { stdout, stderr: said, code, json: JSON.parse(stdout) };
    };
    const end = (exit: number) => {
      writeFiles(a.root, { "files/go": String(exit) });
      return finished();
    };
    return { a, child, end, finished, said: () => said };
  }
  /** The runs another machine lists, by status. */
  const statuses = async (m: Machine): Promise<string[]> => {
    const listed = await croft(m, ["logs", "--runs"]);
    return listed.json.data.runs.map((r: any) => r.status);
  };

  maybe("until its after command ends, an unattended run is not a good one on another machine; then it is what it ended as", async () => {
    const lake = await rig.lake();
    const { a, end } = await inAfter(lake);
    const b = machine(lake, "machine-b", { from: a });
    expect(await statuses(b)).toEqual(["after_pending"]);
    const [runId] = (await croft(b, ["logs", "--runs"])).json.data.runs.map((r: any) => r.runId ?? r.id);
    const waited = await croft(b, ["wait", runId]);
    expect([waited.exit, waited.json.data.status, codes(waited)], waited.stdout).toEqual([1, "after_pending", ["RUN_OUTCOME_UNKNOWN"]]);
    const done = await end(0);
    expect(done.code, done.stdout + done.stderr).toBe(0);
    expect(await statuses(b)).toEqual(["succeeded"]);
  }, 180_000);

  maybe("an after command that failed while another machine held the lake is recorded once the lake is free", async () => {
    const lake = await rig.lake();
    const { a, end } = await inAfter(lake);
    await rig.pg.sql(`UPDATE public.croft_lease SET holder = 'other', run_id = NULL, what = 'a scheduled run', host = 'elsewhere', clean = false,
      expires_at = clock_timestamp() + interval '15 seconds' WHERE name = 'writer'`, lake.db);
    const done = await end(1);
    expect([done.code, codes(done as never).includes("AFTER_FAILED")], done.stdout + done.stderr).toEqual([1, true]);
    expect(await statuses(machine(lake, "machine-b", { from: a }))).toEqual(["failed"]);
  }, 180_000);

  maybe("a stop ends the wait for a lake another machine holds, and the run keeps its own result", async () => {
    const lake = await rig.lake();
    const { a, child, finished, said } = await inAfter(lake);
    // Another machine's, for longer than this test may run.
    await rig.pg.sql(`UPDATE public.croft_lease SET holder = 'other', run_id = NULL, what = 'a scheduled run', host = 'elsewhere', clean = false,
      expires_at = clock_timestamp() + interval '20 minutes' WHERE name = 'writer'`, lake.db);
    writeFiles(a.root, { "files/go": "0" });
    await until(() => said().includes("waiting up to 10 min"), 90_000);
    expect(said()).toContain("a scheduled run on elsewhere has held the lake since");
    const stopped = Date.now();
    for (const pid of tree(child.pid)) signal(pid, "SIGTERM");
    const done = await finished();
    // timing-gap: the 10 s a stopped run gives itself end it without the stop reaching the wait, so no timeout can tell; the stop ends it in under 1 s.
    expect(Date.now() - stopped).toBeLessThan(8_000);
    expect([done.code, done.json.data.status], done.stdout + done.stderr).toEqual([0, "succeeded"]);
    expect(done.stderr).toContain("the lake could not be told how the after command ended");
  }, 180_000);

  // The machine that records it writes the record itself, and reads the lake's history only where something is new to it.
  maybe("the run of a holder that died is in the history of the machine that records it", async () => {
    const lake = await rig.lake();
    const env = { CROFT_TEST_HARNESS: "1", CROFT_TEST_LEASE: "3000,400,80" };
    const a = machine(lake, "machine-a", { files: { "assets/slow.ts": `import { ingest } from "@zabaca/croft";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const file = (name: string) => join(import.meta.dir, "../files", name);
export default ingest({ key: "id", async *rows() {
  writeFileSync(file("started"), "");
  if (existsSync(file("hold"))) await new Promise(() => {}); // until the test kills it
  yield [{ id: 1 }];
} });
` } });
    const b = machine(lake, "machine-b", { from: a });
    writeFiles(a.root, { "files/started": "" });
    await run(a, [], env);
    await run(b, [], env);
    rmSync(join(a.root, "files/started"));
    writeFiles(a.root, { "files/hold": "" });
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../bin/croft.mjs"), "run", "--foreground", "--json"], {
      cwd: a.root, stdout: "ignore", stderr: "ignore", env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...a.env, ...env },
    });
    await until(() => existsSync(join(a.root, "files/started")), 90_000);
    for (const pid of tree(child.pid)) signal(pid, "SIGKILL");
    await child.exited;
    await run(b, [], env);
    expect(await statuses(b)).toContain("unrecorded");
  }, 180_000);

  maybe("a run killed in its after command, on a machine that is gone, never counts as good", async () => {
    const lake = await rig.lake();
    const { a, child } = await inAfter(lake);
    for (const pid of tree(child.pid)) signal(pid, "SIGKILL");
    await child.exited;
    const b = machine(lake, "machine-b", { from: a });
    expect(await statuses(b)).toEqual(["after_pending"]);
  }, 180_000);

  maybe("a token whose command holds a .env value stays on its machine, and the asking says so", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    writeFileSync(join(a.root, ".env"), `${readFileSync(join(a.root, ".env"), "utf8")}PIN=4417\n`);
    await run(a);
    const asked = await croft(a, ["delete", "noisy", "--where", "id <> 4417"]);
    expect(asked.exit, asked.stdout).toBe(5);
    expect(asked.json.confirmation.onThisMachineOnly, asked.stdout).toBe(true);
    expect(asked.json.next.map((n: any) => n.reason).join()).toContain("on this machine only");
    // Another machine has no such token, and the lake holds no part of it.
    const b = machine(lake, "machine-b", { from: a });
    const there = await croft(b, ["confirm", asked.json.confirmation.token]);
    expect([there.exit, codes(there)], there.stdout).toEqual([2, ["USAGE_ERROR"]]);
    const held = await croft(b, ["query", "SELECT count(*) AS n FROM _croft.confirmations WHERE contains(command, '4417') OR contains(impact, '4417')"]);
    expect(Number(held.json.data.rows[0].n ?? held.json.data.rows[0][0]), held.stdout).toBe(0);
    // Here it is carried out.
    const done = await croft(a, ["confirm", asked.json.confirmation.token]);
    expect([done.exit, done.json.data.outcome], done.stdout).toEqual([0, "used"]);
    // One with nothing to hide is good on either.
    const plain = await croft(a, ["delete", "noisy"]);
    expect(plain.json.confirmation.onThisMachineOnly, plain.stdout).toBeUndefined();
  }, 180_000);

  maybe("a run that lost the lake records nothing of itself in it", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    await run(a);
    const marker = join(a.root, "paused");
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../bin/croft.mjs"), "run", "--foreground", "--json"], {
      cwd: a.root, stdout: "pipe", stderr: "pipe",
      env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...a.env, CROFT_TEST_HARNESS: "1", CROFT_TEST_PAUSE: "commit:ingest noisy", CROFT_TEST_PAUSED: marker, CROFT_TEST_LEASE: "2000,300,100" },
    });
    await until(() => existsSync(marker), 90_000);
    // Another machine took the lake, as while this one slept, and has let go of it: it is there to be taken.
    await rig.pg.sql(`UPDATE public.croft_lease SET holder = 'other', run_id = NULL, what = 'a scheduled run', host = 'elsewhere', fence = fence + 1,
      clean = true, expires_at = '-infinity' WHERE name = 'writer'`, lake.db);
    await Bun.sleep(1_500);
    for (const pid of tree(child.pid)) signal(pid, "SIGCONT");
    const [stdout, exit] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    const said = JSON.parse(stdout);
    expect([exit, said.problems.map((p: any) => p.code).includes("LAKE_LEASE_LOST")], stdout).toEqual([4, true]);
    const listed = await croft(machine(lake, "machine-b", { from: a }), ["logs", "--runs"]);
    expect(listed.json.data.runs.map((r: any) => r.runId ?? r.id), listed.stdout).not.toContain(said.data.runId);
  }, 180_000);

  maybe("a machine whose clock is a year ahead removes nothing of the others' and holds no maintenance back", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    await run(a);
    const asked = await croft(a, ["delete", "noisy"]);
    const b = machine(lake, "machine-b", { from: a });
    const ahead = { CROFT_NOW: new Date(Date.now() + 400 * 86_400_000).toISOString() };
    // A pass, and a token of its own to send, which drops the tokens that have expired.
    expect((await own(b, ["maintain"], ahead)).exit).toBe(0);
    expect((await own(b, ["delete", "noisy"], ahead)).exit).toBe(5);
    const c = machine(lake, "machine-c", { from: a });
    const view = (await croft(c, ["status"])).json.data.lake.maintenance;
    expect([view.lastOkAt, Date.parse(view.nextDueAt) < Date.now() + 2 * 86_400_000], JSON.stringify(view)).toEqual([null, true]); // timing-gap: a stamp, not a duration; wrong is a year away
    const done = await croft(c, ["confirm", asked.json.confirmation.token]);
    expect([done.exit, done.json.data?.outcome], done.stdout).toEqual([0, "used"]);
    // A pass by hand on a machine whose clock is right is the lake's last pass from then on.
    expect((await own(c, ["maintain"])).exit).toBe(0);
    const seen = (await croft(machine(lake, "machine-d", { from: a }), ["status"])).json.data.lake.maintenance;
    expect([seen.lastOkAt !== null && Date.parse(seen.lastOkAt) <= Date.now()], JSON.stringify(seen)).toEqual([true]); // timing-gap: a stamp of the past; wrong is a year ahead
  }, 180_000);

  maybe("logs shows this machine's records, and says they are its own, when the lake or its secrets cannot be had", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    const id = (await run(a)).json.data.runId;
    const env = readFileSync(join(a.root, ".env"), "utf8");
    const file = join(a.root, "croft.json");
    const config = JSON.parse(readFileSync(file, "utf8"));
    const gone = [
      // The catalog answers no one.
      () => writeFileSync(file, JSON.stringify({ ...config, lake: { ...config.lake, catalog: { ...config.lake.catalog, port: 1 } } })),
      // No secret at all.
      () => writeFileSync(join(a.root, ".env"), ""),
    ];
    for (const lose of gone) {
      writeFileSync(file, JSON.stringify(config));
      writeFileSync(join(a.root, ".env"), env);
      lose();
      const listed = await own({ ...a, env: { CROFT_EXTENSION_DIR: ready.dir } }, ["logs", "--runs"]);
      expect([listed.exit, listed.json.problems.map((p: any) => [p.severity, p.details?.unread]), listed.json.data.runs.map((r: any) => r.runId ?? r.id)], listed.stdout)
        .toEqual([0, [["warning", true]], [id]]);
      expect(listed.json.data.note, listed.stdout).toContain("on this machine");
      const one = await own({ ...a, env: { CROFT_EXTENSION_DIR: ready.dir } }, ["logs", "noisy"]);
      expect([one.exit, one.json.data.steps[0].runId, one.json.data.note.includes("on this machine")], one.stdout).toEqual([0, id, true]);
    }
  }, 180_000);

  maybe("a restore says where the trash is when it asks, and again on a machine that has not got it", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    await run(a);
    const gone = await croft(a, ["delete", "noisy"]);
    expect((await croft(a, ["confirm", gone.json.confirmation.token])).exit).toBe(0);
    const asked = await croft(a, ["restore", "noisy"]);
    expect([asked.exit, asked.json.confirmation.impact.trashOn], asked.stdout).toEqual([5, { host: hostname(), machine: expect.any(String) }]);
    expect(asked.json.problems.map((p: any) => p.hint).join(" "), asked.stdout).toContain(`on this machine (${hostname()})`);
    const b = machine(lake, "machine-b", { from: a });
    // A process of its own: the machine's id is read from the process's environment.
    const refused = await own(b, ["confirm", asked.json.confirmation.token]);
    expect([refused.exit, refused.json.data.outcome], refused.stdout).toEqual([2, "unused"]);
    expect(refused.json.problems[0].message, refused.stdout).toContain(`is on the machine ${hostname()}, not on this one`);
    // Unspent, so the machine that has it still can.
    expect((await croft(a, ["confirm", asked.json.confirmation.token])).json.data.outcome).toBe("used");
  }, 180_000);

  maybe("a catalog that takes the connection and answers nothing is given up on, not waited for for good", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    await run(a);
    // As a network that drops packets looks to a client: the connection opens, and nothing ever comes back.
    const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const file = join(a.root, "croft.json");
    const config = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...config, lake: { ...config.lake, catalog: { ...config.lake.catalog, port: silent.port } } }));
    try {
      const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../bin/croft.mjs"), "query", "select count(*) from noisy", "--json"], {
        cwd: a.root, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...a.env, PGCONNECT_TIMEOUT: "2" }, timeout: 90_000,
      });
      expect([child.exitCode, child.signalCode ?? null], child.stdout.toString()).toEqual([2, null]);
      expect(child.stdout.toString()).toContain("LAKE_ATTACH_FAILED");
      // The reason comes first: libpq's own, with no list of croft's limits ahead of it.
      expect(child.stdout.toString()).toContain("timeout expired");
      expect(child.stdout.toString()).not.toContain("keepalives_idle");
    } finally {
      silent.stop(true);
    }
  }, 180_000);

  maybe("the note of a holder that stopped replaces no record its run had made", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    const first = await run(a);
    await rig.pg.sql(`UPDATE public.croft_lease SET holder = 'gone', run_id = '${first.json.data.runId}', what = 'a scheduled run', host = 'old-box',
      expires_at = clock_timestamp() WHERE name = 'writer'`, lake.db);
    await run(machine(lake, "machine-b", { from: a }));
    const c = machine(lake, "machine-c", { from: a });
    const listed = await croft(c, ["logs", "--runs"]);
    expect(listed.json.data.runs.find((r: any) => (r.runId ?? r.id) === first.json.data.runId)?.status, listed.stdout).toBe("succeeded");
  }, 180_000);

  maybe("a run whose machine stopped is noted by the next one to take the lake: its end was not recorded", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    await run(a);
    // The lease as a machine that lost power leaves it: held by a run, its time over.
    await rig.pg.sql(`UPDATE public.croft_lease SET holder = 'gone', run_id = 'r_0301_0000_dead', what = 'a scheduled run', host = 'old-box',
      expires_at = clock_timestamp() WHERE name = 'writer'`, lake.db);
    const b = machine(lake, "machine-b", { from: a });
    await run(b);
    const c = machine(lake, "machine-c", { from: a });
    const listed = await croft(c, ["logs", "--runs"]);
    const dead = listed.json.data.runs.find((r: any) => (r.runId ?? r.id) === "r_0301_0000_dead");
    expect(dead?.status, listed.stdout).toBe("unrecorded");
    const waited = await croft(c, ["wait", "r_0301_0000_dead"]);
    expect([waited.exit, codes(waited)], waited.stdout).toEqual([1, ["RUN_OUTCOME_UNKNOWN"]]);
    expect((await croft(c, ["logs", "--runs", "--failed"])).json.data.runs.map((r: any) => r.runId ?? r.id)).toContain("r_0301_0000_dead");
    expect(await rig.pg.sql("SELECT coalesce(dead, 'none') FROM public.croft_lease WHERE name = 'writer'", lake.db)).toBe("none");
  }, 180_000);

  // What a command wrote moves the mark past its own commit only: a commit of another's between its read and its send
  // is still to be read.
  maybe("a run made while a command is between its read of the history and its own record is not passed over", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    // Twice: after the first, this machine's maintenance clock is new to it, which by itself has the history read again.
    await run(a);
    await run(a);
    const b = machine(lake, "machine-b", { from: a });
    let theirs = "";
    pauseHooks.set("send", async () => {
      theirs = (await own(b, ["run", "--foreground"])).json.data.runId;
    });
    const asked = await croft(a, ["delete", "noisy"]);
    expect([asked.exit, pauseHooks.has("send")], asked.stdout).toEqual([5, false]);
    const listed = await croft(a, ["logs", "--runs"]);
    expect(listed.json.data.runs.map((r: any) => r.runId ?? r.id), listed.stdout).toContain(theirs);
  }, 180_000);

  /** DuckLake's own tables of a catalog, kept aside in a schema now; what returns puts them back in place, as a restore
   *  of a backup that leaves the tables themselves does. */
  async function keptCatalog(db: string): Promise<() => Promise<unknown>> {
    const eachTable = (body: string) => `DO $$ DECLARE t text; BEGIN FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND starts_with(tablename, 'ducklake_') LOOP ${body} END LOOP; END $$`;
    await rig.pg.sql(`CREATE SCHEMA kept; ${eachTable("EXECUTE format('CREATE TABLE kept.%I AS TABLE public.%I', t, t);")}`, db);
    return () => rig.pg.sql(eachTable(`IF to_regclass('kept.' || quote_ident(t)) IS NULL THEN EXECUTE format('DROP TABLE public.%I', t);
      ELSE EXECUTE format('TRUNCATE public.%I', t); EXECUTE format('INSERT INTO public.%I SELECT * FROM kept.%I', t, t); END IF;`), db);
  }
  const top = (lake: RigLake) => rig.pg.sql("SELECT max(snapshot_id) FROM public.ducklake_snapshot", lake.db);

  // A catalog restored from a backup, its tables the ones they were, reaches a snapshot number again with other snapshots.
  // A snapshot with no commit tag of croft's is told apart by its time.
  for (const [how, message] of [["by the commit's tag", undefined], ["by the snapshot's time", "NULL"],
    ["by its time where another client commits with the same words each time", "'nightly load'"]] as const) {
    maybe(`a catalog put back to an earlier state that reaches the same snapshot number again hides nothing (${how})`, async () => {
      const lake = await rig.lake();
      const a = machine(lake, "machine-a");
      await run(a);
      const b = machine(lake, "machine-b", { from: a });
      const putBack = await keptCatalog(lake.db);
      const retag = async () => {
        if (message) await rig.pg.sql(`UPDATE public.ducklake_snapshot_changes SET commit_message = ${message} WHERE snapshot_id = (SELECT max(snapshot_id) FROM public.ducklake_snapshot)`, lake.db);
      };
      await run(a);
      await retag();
      // A machine that has read nothing yet reads the lake as it stands, so its mark is of that snapshot.
      const reader = machine(lake, "machine-c", { from: a });
      await own(reader, ["logs", "--runs"]);
      const reached = await top(lake);
      await putBack();
      const theirs = (await own(b, ["run", "--foreground"])).json.data.runId;
      await retag();
      expect(await top(lake)).toBe(reached);
      const listed = await own(reader, ["logs", "--runs"]);
      expect(listed.json.data.runs.map((r: any) => r.runId ?? r.id), listed.stdout).toContain(theirs);
    }, 180_000);
  }

  // The outcome of an after command is sent by a command that has not held the lake since it read it.
  maybe("a catalog put back during an after command, to the same snapshot number, hides no run from the machine that sends the outcome", async () => {
    const lake = await rig.lake();
    const first = machine(lake, "machine-c");
    await run(first);
    const putBack = await keptCatalog(lake.db);
    const { a, end } = await inAfter(lake);
    const reached = await top(lake);
    await putBack();
    const theirs = (await own(machine(lake, "machine-b", { from: first }), ["run", "--foreground"])).json.data.runId;
    expect(await top(lake)).toBe(reached);
    const done = await end(0);
    expect(done.code, done.stdout + done.stderr).toBe(0);
    const listed = await own(a, ["logs", "--runs"]);
    expect(listed.json.data.runs.map((r: any) => r.runId ?? r.id), listed.stdout).toContain(theirs);
  }, 180_000);

  maybe("a project pointed at another lake gives that lake its maintenance clock", async () => {
    const [first, second] = [await rig.lake(), await rig.lake()];
    const a = machine(first, "machine-a");
    // Processes of their own: one process keeps the lake it first attached for a project's folder.
    const ran = async (m: Machine, argv: string[]) => {
      const r = await own(m, argv);
      expect(r.exit, r.stdout).toBe(0);
      return r;
    };
    await ran(a, ["run", "--foreground"]);
    await ran(a, ["maintain"]);
    useLake(a.root, { block: second.block, env: second.env });
    const moved = { ...a, lake: second, env: { ...a.env, ...second.env } };
    await ran(moved, ["run", "--foreground"]);
    const status = await ran(machine(second, "machine-b", { from: moved }), ["status"]);
    expect(status.json.data.lake.maintenance.lastOkAt, status.stdout).not.toBeNull();
  }, 180_000);

  maybe("a renamed asset keeps its history on every machine", async () => {
    const lake = await rig.lake();
    const a = machine(lake, "machine-a");
    writeFiles(a.root, { "files/down": "" });
    const failed = await run(a, [], {}, 1);
    const renamed = await croft(a, ["rename", "noisy", "quiet"]);
    expect(renamed.exit, renamed.stdout).toBe(0);
    const b = machine(lake, "machine-b", { from: a });
    const logs = await croft(b, ["logs", "quiet", "--failed"]);
    expect([logs.json.data.steps[0]?.runId, logs.json.data.steps[0]?.lines.some((l: string) => l.includes("the last thing it said"))], logs.stdout)
      .toEqual([failed.json.data.runId, true]);
    // And on the machine that renamed it, whose own log file stays where it is.
    const own = await croft(a, ["logs", "quiet", "--failed", "--lines", "5000"]);
    expect(own.json.data.steps[0].lines.some((l: string) => l.includes("line 0 "))).toBe(true);
  }, 180_000);
});

describe("the records themselves", () => {
  const NOW = new Date("2026-06-30T00:00:00Z");
  const record = (id: string, job: string | null, daysAgo: number): { rev: string; record: LakeRun } => {
    const at = new Date(NOW.getTime() - daysAgo * 86_400_000).toISOString();
    return {
      rev: `rev-${id}`,
      record: {
        run: { id, job, trigger: "manual", human: true, argv: ["run"], pid: null, procStart: null, bootId: null, startedAt: at, finishedAt: at, status: "succeeded", summary: null },
        steps: [], logs: {}, requests: [],
      },
    };
  };

  test("a note that a run crashed is not taken while that run's process is alive on this machine", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "croft-history-note-"));
    const db = RunsDb.open(stateDir);
    try {
      const note = (id: string) => {
        const r = record(id, null, 0);
        r.record.run.status = "unrecorded";
        return r;
      };
      writeChildRecord(stateDir, "r_0630_0000_live", currentIdentity());
      writeChildRecord(stateDir, "r_0630_0000_dead", { ...currentIdentity(), pid: 2 ** 30 });
      applyHistory(db, stateDir, { runs: ["r_0630_0000_live", "r_0630_0000_dead", "r_0630_0000_else"].map(note), confirmations: [], clock: null });
      expect(db.getRun("r_0630_0000_live")).toBeNull();
      expect(db.getRun("r_0630_0000_dead")?.status).toBe("unrecorded");
      expect(db.getRun("r_0630_0000_else")?.status).toBe("unrecorded");
    } finally {
      db.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  // A statement of more rows than the lake inlines writes them as a file of the bucket, read at every machine's next look.
  maybe("many records at once stay in the catalog, in statements no longer than the lake inlines", async () => {
    const lake = await rig.lake();
    const dir = mkdtempSync(join(tmpdir(), "croft-history-"));
    const stateDir = join(dir, ".croft");
    const warehouse = openWarehouse({ path: join(dir, "w.duckdb"), mode: "read_write", timezone: "UTC", root: dir, stateDir, isTTY: false, register: false, lake: rigConnection(rig, lake, { stateDir, extensionDir: ready.dir }) });
    try {
      await warehouse.write("test", async (tx) => {
        await ensureHistory(tx);
        await putRuns(tx, Array.from({ length: 45 }, (_, i) => record(`r-${i}`, null, i)));
      }, { runId: "x" });
      const rows = await warehouse.read((sql) => sql.all<{ n: number | bigint }>("SELECT count(*) AS n FROM _croft.history"), { purpose: "test" });
      expect([Number(rows[0]!.n), lakeFiles(lake).filter((f) => f.endsWith(".parquet"))]).toEqual([45, []]);
    } finally {
      await warehouse.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  maybe("a machine that slept while the lake was asked the time is not called wrong by it; one whose clock is wrong is", async () => {
    const lake = await rig.lake();
    const dir = mkdtempSync(join(tmpdir(), "croft-history-"));
    const stateDir = join(dir, ".croft");
    const warehouse = openWarehouse({ path: join(dir, "w.duckdb"), mode: "read_write", timezone: "UTC", root: dir, stateDir, isTTY: false, register: false, lake: rigConnection(rig, lake, { stateDir, extensionDir: ready.dir }) });
    try {
      // The lake's time is asked only where there is something of it to move, as a token.
      await warehouse.write("test", async (tx) => {
        await ensureHistory(tx);
        await putConfirmations(tx, [{ token: "c_aaaaaa", command: "croft delete a", impact: "{}", impact_hash: "h", created_at: NOW.toISOString(), expires_at: NOW.toISOString(), used_at: null }], NOW);
      }, { runId: "x" });
      const HOUR = 3_600_000;
      const skew = (behind: number[]) => warehouse.read(async (sql) => (await readHistory(sql, new Map(), { postgres: true, machine: () => Date.now() - behind.shift()! })).skewMs, { purpose: "test" });
      expect([await skew([HOUR, 0]), await skew([HOUR, HOUR])]).toEqual([0, HOUR]);
    } finally {
      await warehouse.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  // A machine killed just after its record landed finds its run unfinished when it next runs, and calls it crashed.
  test("a crash found later replaces no record of how a run ended", async () => {
    const dir = mkdtempSync(join(tmpdir(), "croft-history-"));
    const warehouse = openWarehouse({ path: join(dir, "w.duckdb"), mode: "read_write", timezone: "UTC", root: dir, stateDir: join(dir, ".croft") });
    try {
      const as = (id: string, status: LakeRun["run"]["status"]) => {
        const r = record(id, null, 0);
        r.record.run.status = status;
        return r;
      };
      const kept = await warehouse.write("test", async (tx) => {
        await ensureHistory(tx);
        await putRuns(tx, [as("a", "succeeded"), as("b", "failed"), as("c", "after_pending"), as("d", "unrecorded")]);
        await putRuns(tx, ["a", "b", "c", "d"].map((id) => as(id, "crashed")));
        return (await tx.all<{ record: string }>("SELECT record FROM _croft.history ORDER BY run_id")).map((r) => (JSON.parse(r.record) as LakeRun).run.status);
      });
      expect(kept).toEqual(["succeeded", "failed", "crashed", "crashed"]);
    } finally {
      await warehouse.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a token spent in the lake stays spent when a machine that does not know it sends it again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "croft-history-"));
    const warehouse = openWarehouse({ path: join(dir, "w.duckdb"), mode: "read_write", timezone: "UTC", root: dir, stateDir: join(dir, ".croft") });
    try {
      const token = { token: "c_aaaaaa", command: "croft delete a", impact: "{}", impact_hash: "h", created_at: NOW.toISOString(), expires_at: NOW.toISOString(), used_at: null };
      const spent = await warehouse.write("test", async (tx) => {
        await ensureHistory(tx);
        await putConfirmations(tx, [{ ...token, used_at: NOW.toISOString(), impact_hash: "superseded:" }], NOW);
        await putConfirmations(tx, [token], NOW);
        return tx.all("SELECT used_at, impact_hash FROM _croft.confirmations");
      });
      expect(spent).toEqual([{ used_at: NOW.toISOString(), impact_hash: "superseded:" }]);
    } finally {
      await warehouse.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sending a record again leaves one, and pruning keeps 90 days and the newest 20 of each job", async () => {
    const dir = mkdtempSync(join(tmpdir(), "croft-history-"));
    const warehouse = openWarehouse({ path: join(dir, "w.duckdb"), mode: "read_write", timezone: "UTC", root: dir, stateDir: join(dir, ".croft") });
    try {
      const old = KEEP_HISTORY.days + 10;
      const records = [
        ...Array.from({ length: 25 }, (_, i) => record(`nightly-${String(i).padStart(2, "0")}`, "nightly", old + 25 - i)),
        ...Array.from({ length: 2 }, (_, i) => record(`fresh-${i}`, "nightly", i + 1)),
        ...Array.from({ length: 3 }, (_, i) => record(`hand-${i}`, null, old + i)),
      ];
      const left = await warehouse.write("test", async (tx) => {
        await ensureHistory(tx);
        await putRuns(tx, records);
        await putRuns(tx, records.slice(0, 3));
        await putRuns(tx, [record("hand-0", null, 1)], { onlyNew: true });
        const before = await tx.all<{ n: number | bigint }>("SELECT count(*) AS n FROM _croft.history");
        const pruned = await pruneHistory(tx, NOW);
        const ids = (await tx.all<{ run_id: string }>("SELECT run_id FROM _croft.history ORDER BY run_id")).map((r) => r.run_id);
        return { before: Number(before[0]!.n), pruned, ids };
      });
      expect(left.before).toBe(30);
      // Nightly: its 2 fresh ones and the newest 18 of the old; the 7 oldest go. Runs by hand are fewer than 20.
      expect(left.pruned).toBe(7);
      expect(left.ids.filter((id) => id.startsWith("nightly-"))[0]).toBe("nightly-07");
      expect(left.ids.filter((id) => id.startsWith("hand-"))).toEqual(["hand-0", "hand-1", "hand-2"]);
    } finally {
      await warehouse.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
