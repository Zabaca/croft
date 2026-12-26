// What a command does once it has lost the lake (DESIGN.md D215): for each command that writes, at each step of it, its
// processes are stopped as a closed laptop lid stops them, another machine loads, and they are woken. Nothing the other
// machine wrote may be taken away or doubled, and the woken command must not take the lake a second time.
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type CliResult, cleanupProjects, makeProject, until } from "../run/testkit.ts";
import { delayProxy } from "./delay-proxy-testkit.ts";
import { findPgDump } from "./lake-backup.ts";
import { codes, croft, frozenAt, killRunning, type Machine, machine as makeMachine, rows, run, signal, start, tree } from "./lease-machines-testkit.ts";
import { paidApi } from "./lease-testkit.ts";
import { lakeRigReady, type LakeRig, type RigLake, startLakeRig, useLake } from "./lake-testkit.ts";

const ready = lakeRigReady();
if (!ready.ready) console.warn(`[lake-lease-steps.test] SKIPPING: ${ready.skipReason}`);
const maybe = ready.ready ? test : test.skip;

/** A lease of 2 s renewed every 300 ms, asked for every 100 ms while another has it. */
const TIMES = "2000,300,100";
const api = paidApi();

let rig: LakeRig;
beforeAll(async () => {
  if (ready.ready) rig = await startLakeRig();
}, 120_000);
afterEach(() => {
  api.release();
  killRunning();
});
afterAll(async () => {
  api.stop();
  await rig?.stop();
  cleanupProjects();
});

const machine = (lake: RigLake, id: string, feed: string): Machine => makeMachine({ api, extensionDir: ready.dir, times: TIMES }, lake, id, [feed]);

async function ok(m: Machine, ...argv: string[]): Promise<CliResult> {
  const r = await croft(m, ...argv);
  expect(r.code, r.stdout + r.stderr).toBe(0);
  return r;
}
/** The command asks first: the token of its confirmation. */
async function asked(m: Machine, ...argv: string[]): Promise<string> {
  const r = await croft(m, ...argv);
  expect(r.code, r.stdout + r.stderr).toBe(5);
  return r.json!.confirmation.token as string;
}

/** The asset of the step a machine's running run is on, from its progress record. */
function stepping(m: Machine): string | null {
  try {
    const db = new Database(join(m.root, ".croft", "runs.sqlite"), { readonly: true });
    try {
      const row = db.query("SELECT summary FROM runs WHERE status = 'running'").get() as { summary: string | null } | null;
      return (JSON.parse(row?.summary ?? "{}") as { progress?: { asset?: string } }).progress?.asset ?? null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/** Two machines, one feed, loaded once by A: `total` rows. */
async function pair(feed: string, total = 4): Promise<{ lake: RigLake; a: Machine; b: Machine }> {
  const lake = await rig.lake();
  api.feed(feed, { total });
  const [a, b] = [machine(lake, "a", feed), machine(lake, "b", feed)];
  expect((await run(a).done).code).toBe(0);
  return { lake, a, b };
}

/** What happens while A is stopped: the feed grows and B loads it. */
const loads = (b: Machine, feed: string, total: number) => async () => {
  api.feed(feed, { total });
  const r = await run(b).done;
  expect(r.code, r.stdout + r.stderr).toBe(0);
};

/** Refused: it says it lost the lake, or that what was agreed to is no longer what is there. */
function refused(r: CliResult): void {
  expect(r.code, r.stdout + r.stderr).not.toBe(0);
  const said = codes(r);
  expect(said.some((c) => c === "LAKE_LEASE_LOST" || c === "CONFIRMATION_STALE"), r.stdout + r.stderr).toBe(true);
}

// Where each command is stopped: once it holds the lake and has read nothing, where the fence at the commit is all that refuses it, and at
// its commit, where all it read is stale (D227: the pauses between read the trash and wrote nothing).
const STEPS = ["taken"] as const;

// The sweep is slow (tests/quick-set.test.ts says what that means): one case of it, a run frozen at its commit, is in every
// pull request's run; the rest runs in the full set.
describe("frozen at each step while another machine loads, then woken [slow]", () => {
  describe("croft delete", () => {
    for (const point of [...STEPS, "commit:delete entries"]) {
      maybe(point, async () => {
        const { a, b } = await pair("entries");
        const token = await asked(a, "delete", "entries");
        refused(await frozenAt(a, point, ["confirm", token], loads(b, "entries", 9)));
        expect(await rows(b, "entries")).toEqual([9, 9]);
      }, 180_000);
    }
  });

  describe("croft delete --where", () => {
    for (const point of [...STEPS, "commit:delete rows of visits"]) {
      maybe(point, async () => {
        const { a, b } = await pair("visits");
        const token = await asked(a, "delete", "visits", "--where", "id <= 2");
        refused(await frozenAt(a, point, ["confirm", token], loads(b, "visits", 9)));
        expect(await rows(b, "visits")).toEqual([9, 9]);
      }, 180_000);
    }
  });

  describe("croft restore", () => {
    for (const point of [...STEPS, "commit:restore orders"]) {
      maybe(point, async () => {
        const { a, b } = await pair("orders");
        await ok(a, "confirm", await asked(a, "delete", "orders"));
        await loads(b, "orders", 6)();
        const token = await asked(a, "restore", "orders");
        refused(await frozenAt(a, point, ["confirm", token], loads(b, "orders", 9)));
        expect(await rows(b, "orders")).toEqual([9, 9]);
      }, 180_000);
    }
  });

  describe("croft rename", () => {
    for (const point of ["taken", "commit:rename clicks to taps"]) {
      maybe(point, async () => {
        const { a, b } = await pair("clicks");
        const r = await frozenAt(a, point, ["rename", "clicks", "taps"], loads(b, "clicks", 9));
        expect(r.code, r.stdout + r.stderr).toBe(4);
        expect(codes(r)).toContain("LAKE_LEASE_LOST");
        expect(await rows(b, "clicks")).toEqual([9, 9]);
        expect(existsSync(join(a.root, "assets", "clicks.ts")), "the file is where it was").toBe(true);
      }, 180_000);
    }
  });

  describe("croft run", () => {
    // While it reads, and at its write: exit 4 both ways, never "interrupted".
    for (const point of ["taken", "commit:ingest readings"]) {
      maybe(point === "taken" ? point : `${point} [kept]`, async () => {
        const { a, b } = await pair("readings");
        api.feed("readings", { total: 6 });
        const r = await frozenAt(a, point, ["run", "--foreground"], loads(b, "readings", 9));
        expect(r.code, r.stdout + r.stderr).toBe(4);
        expect(codes(r)).toContain("LAKE_LEASE_LOST");
        expect(codes(r)).not.toContain("INTERRUPTED");
        expect(await rows(b, "readings")).toEqual([9, 9]);
      }, 180_000);
    }
  });

  describe("croft run --rebuild", () => {
    for (const point of [...STEPS, "commit:ingest events"]) {
      maybe(point, async () => {
        const { a, b } = await pair("events");
        const token = await asked(a, "run", "events", "--rebuild", "--foreground");
        refused(await frozenAt(a, point, ["confirm", token], loads(b, "events", 9)));
        expect(await rows(b, "events")).toEqual([9, 9]);
      }, 180_000);
    }
  });

  describe("croft run --allow-shrink", () => {
    for (const point of [...STEPS, "commit:ingest prices"]) {
      maybe(point, async () => {
        const lake = await rig.lake();
        api.feed("prices", { total: 10 });
        const [a, b] = [machine(lake, "a", "prices"), machine(lake, "b", "prices")];
        // A replace ingest: the source's answer is the table.
        for (const m of [a, b]) writeFileSync(join(m.root, "assets", "prices.ts"), `import { ingest } from "@zabaca/croft";
export default ingest({
  write: "replace",
  async *rows({ http }) {
    yield (await http.get("${api.url}/prices")).json<{ rows: { id: number }[] }>().rows;
  },
});
`);
        expect((await run(a).done).code).toBe(0);
        api.feed("prices", { total: 2 });
        const token = await asked(a, "run", "prices", "--allow-shrink", "--foreground");
        refused(await frozenAt(a, point, ["confirm", token], loads(b, "prices", 15)));
        expect(await rows(b, "prices")).toEqual([15, 15]);
      }, 180_000);
    }
  });

  describe("a key added to an append ingest (convert_key)", () => {
    for (const point of [...STEPS, "commit:change logins"]) {
      maybe(point, async () => {
        const lake = await rig.lake();
        api.feed("logins", { total: 4 });
        const [a, b] = [machine(lake, "a", "logins"), machine(lake, "b", "logins")];
        // Three ids, each many times over: a key removes rows, so croft asks.
        for (const m of [a, b]) {
          const file = join(m.root, "assets", "logins.ts");
          writeFileSync(file, readFileSync(file, "utf8").replace("yield page.rows;", "yield page.rows.map((r) => ({ seq: r.seq, id: r.seq % 3 }));"));
        }
        expect((await run(a).done).code).toBe(0);
        const file = join(a.root, "assets", "logins.ts");
        writeFileSync(file, readFileSync(file, "utf8").replace('write: "append",', 'key: "id",'));
        const token = await asked(a, "run", "logins", "--foreground");
        refused(await frozenAt(a, point, ["confirm", token], loads(b, "logins", 9)));
        expect(await rows(b, "logins")).toEqual([9, 3]);
      }, 180_000);
    }
  });

  describe("croft maintain --orphans", () => {
    /** A file of the lake's folder that no snapshot names, old enough to be deleted. */
    function stray(lake: RigLake, table: string): string {
      const path = join(lake.files, "main", table, "ducklake-stray.parquet");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "not a parquet file");
      const past = new Date(Date.now() - 30 * 86_400_000);
      utimesSync(path, past, past);
      return path;
    }
    maybe("taken", async () => {
      const { lake, a, b } = await pair("scans");
      const path = stray(lake, "scans");
      const token = await asked(a, "maintain", "--orphans");
      const r = await frozenAt(a, "taken", ["confirm", token], loads(b, "scans", 9));
      expect(r.code, r.stdout + r.stderr).toBe(4);
      expect(codes(r)).toContain("LAKE_LEASE_LOST");
      expect(existsSync(path), "nothing was deleted").toBe(true);
      expect(await rows(b, "scans")).toEqual([9, 9]);
    }, 180_000);
    maybe("after its last check: only the files that were shown go, and what the other machine wrote stays", async () => {
      const { lake, a, b } = await pair("pings");
      const path = stray(lake, "pings");
      const token = await asked(a, "maintain", "--orphans");
      await frozenAt(a, "orphans", ["confirm", token], loads(b, "pings", 2_009));
      expect(existsSync(path)).toBe(false);
      expect(await rows(b, "pings")).toEqual([2_009, 2_009]);
    }, 180_000);
  });

  describe("packets dropped during a database step: the command ends by itself", () => {
    /** A, whose lake's catalog is reached through a proxy that can drop what passes. */
    async function behind(feed: string) {
      const lake = await rig.lake();
      const proxy = delayProxy(rig.pg.port);
      api.feed(feed, { total: 4 });
      const through = { ...lake, block: { ...lake.block, catalog: { ...(lake.block.catalog as object), port: proxy.port } } };
      // 3 s to end by itself once the lease is lost; the keeper kills it after twice that.
      const a = makeMachine({ api, extensionDir: ready.dir, times: `${TIMES},3000` }, through, "a", [feed]);
      a.env.CROFT_TEST_WOKEN_MS = "0";
      // The same lake without the proxy: what another machine reads there.
      const beside = () => makeMachine({ api, extensionDir: ready.dir, times: TIMES }, lake, "b", [feed]);
      return { proxy, a, beside };
    }

    maybe("it says it lost the lake and exits 4, though the step never returns", async () => {
      const { proxy, a } = await behind("meters");
      const marker = join(a.root, "paused");
      const cmd = start({ ...a, env: { ...a.env, CROFT_TEST_PAUSE: "commit:ingest meters", CROFT_TEST_PAUSED: marker } }, "run", "--foreground");
      await until(() => existsSync(marker), 60_000);
      proxy.drop();
      for (const p of tree(cmd.pid)) signal(p, "SIGCONT");
      const r = await cmd.done;
      expect(r.code, r.stdout + r.stderr).toBe(4);
      expect(codes(r)).toContain("LAKE_LEASE_LOST");
      // The commit was on its way: that nothing was written cannot be claimed.
      const [problem] = r.json!.problems;
      expect(problem).toMatchObject({ retryable: false, details: { written: "unknown", writes: ["ingest meters"] } });
      expect(problem!.message).toStartWith("may have been written (ingest meters): look with croft status before running again.");
      expect(problem!.hint).toContain("an append with no saved position loads its rows again");
      proxy.stop();
    }, 180_000);

    // A person or an agent told that nothing was written runs it again, and an append with no saved position is then in twice.
    maybe("a catalog gone silent after the commit was answered: the command says what was written", async () => {
      const { proxy, a, beside } = await behind("tallies");
      const marker = join(a.root, "paused");
      const cmd = start({ ...a, env: { ...a.env, CROFT_TEST_PAUSE: "landed:ingest tallies", CROFT_TEST_PAUSED: marker } }, "run", "--foreground");
      await until(() => existsSync(marker), 60_000);
      proxy.drop();
      for (const p of tree(cmd.pid)) signal(p, "SIGCONT");
      const r = await cmd.done;
      expect(r.code, r.stdout + r.stderr).toBe(4);
      const problem = r.json!.problems.find((p: { code: string }) => p.code === "LAKE_LEASE_LOST");
      expect(problem, r.stdout).toMatchObject({ retryable: false, details: { written: "yes", writes: ["ingest tallies"] } });
      expect(problem!.details, "a saved position: a second run adds nothing twice").not.toHaveProperty("loadsAgain");
      expect(problem!.message).toStartWith("already written (ingest tallies): look with croft status before running again.");
      expect(r.stdout).not.toContain("nothing was written");
      expect(await rows(beside(), "tallies")).toEqual([4, 4]);
      proxy.stop();
    }, 180_000);

    // An append with no saved position is the one a second run doubles: its error and its alert name it.
    maybe("an unattended append like that, ended after it landed: the alert says its next run loads it again", async () => {
      const { proxy, a, beside } = await behind("snapshots");
      const posts: string[] = [];
      const hook = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => (posts.push(await req.text()), new Response("ok")) });
      try {
        writeFileSync(join(a.root, "assets/snapshots.ts"), `import { ingest } from "@zabaca/croft";
export default ingest({ write: "append", async *rows({ http }) {
  yield (await http.get("${api.url}/snapshots", { query: { since: 0 } })).json<{ rows: { seq: number }[] }>().rows;
} });
`);
        const config = JSON.parse(readFileSync(join(a.root, "croft.json"), "utf8")) as Record<string, unknown>;
        writeFileSync(join(a.root, "croft.json"), JSON.stringify({ ...config, notify: { webhook: `http://127.0.0.1:${hook.port}/x`, webhookFormat: "text" } }));
        const marker = join(a.root, "paused");
        const cmd = start({ ...a, env: { ...a.env, CROFT_TEST_PAUSE: "landed:ingest snapshots", CROFT_TEST_PAUSED: marker } }, "run", "--unattended", "snapshots");
        await until(() => existsSync(marker), 60_000);
        proxy.drop();
        for (const p of tree(cmd.pid)) signal(p, "SIGCONT");
        const r = await cmd.done;
        const problem = r.json!.problems.find((p: { code: string }) => p.code === "LAKE_LEASE_LOST");
        expect(problem, r.stdout).toMatchObject({ details: { written: "yes", loadsAgain: ["snapshots"] } });
        expect(problem!.hint).toStartWith("the next run of snapshots loads its rows again");
        await until(() => posts.length > 0, 60_000);
        expect(posts[0]).toContain("\nsnapshots loads its rows again at its next run, whether or not this load is there. ");
        expect(await rows(beside(), "snapshots")).toEqual([4, 4]);
      } finally {
        hook.stop(true);
        proxy.stop();
      }
    }, 180_000);

    // The statement that never returns holds DuckDB's lock: ending must not wait on closing what it holds.
    maybe("a step cut off in the middle of a run: it still exits 4, and does not hang on its way out", async () => {
      const { proxy, a } = await behind("levels");
      expect((await run(a).done).code).toBe(0);
      api.feed("levels", { total: 6 });
      proxy.reset();
      expect((await run(a).done).code).toBe(0);
      // Halfway through the round trips such a run makes.
      const half = Math.round(proxy.trips() / 2);
      api.feed("levels", { total: 8 });
      proxy.reset();
      proxy.dropAfter(half);
      const r = await run(a).done;
      expect(r.code, r.stdout + r.stderr).toBe(4);
      expect(codes(r)).toContain("LAKE_LEASE_LOST");
      proxy.stop();
    }, 180_000);

    // However it ended, what is read afterwards says the lake was lost, not only that it crashed.
    maybe("a detached run that lost the lake says so, whether it ended itself or its keeper killed it", async () => {
      for (const [feed, woken] of [["rain", true], ["snow", false]] as const) {
        const { proxy, a } = await behind(feed);
        const marker = join(a.root, "paused");
        const started = await start({ ...a, env: { ...a.env, CROFT_TEST_PAUSE: `commit:ingest ${feed}`, CROFT_TEST_PAUSED: marker } }, "run", "--follow", "1s").done;
        // Off a terminal a run goes on by itself; this one is followed for a second.
        expect(started.code, started.stdout + started.stderr).toBe(6);
        const id = String(started.json!.data.runId);
        await until(() => existsSync(marker), 60_000);
        const db = new Database(join(a.root, ".croft", "runs.sqlite"), { readonly: true });
        const runner = db.query<{ pid: number }, [string]>("SELECT pid FROM runs WHERE id = ?").get(id)!.pid;
        db.close();
        proxy.drop();
        // Woken, it ends by itself; left stopped, only its keeper can end it.
        if (woken) for (const p of tree(runner)) signal(p, "SIGCONT");
        // Gone, or a zombie nothing has reaped: either way it runs no more.
        await until(() => ["", "Z"].includes(Bun.spawnSync(["ps", "-o", "state=", "-p", String(runner)]).stdout.toString().trim().slice(0, 1)), 60_000);
        proxy.stop();
        const r = await start(a, "wait", id, "--timeout", "60s").done;
        expect(codes(r), r.stdout + r.stderr).toContain("LAKE_LEASE_LOST");
        expect(codes(r)).not.toContain("RUN_CRASHED");
        expect(r.code).toBe(4);
      }
    }, 240_000);

    // Ended by croft with the lake taken and no run recorded yet: there is no run to read the reason from.
    maybe("a detached run that lost the lake before it recorded its run says that, to its parent and to croft wait", async () => {
      const lake = await rig.lake();
      api.feed("hail", { total: 4 });
      const a = machine(lake, "a", "hail");
      const marker = join(a.root, "paused");
      // Woken, it is ended 200 ms after it hears the lake is gone, long before it would go on to record anything.
      const cmd = start({ ...a, env: { ...a.env, CROFT_TEST_PAUSE: "taken", CROFT_TEST_PAUSED: marker, CROFT_TEST_WOKEN_MS: "30000", CROFT_TEST_LEASE: `${TIMES},200` } }, "run", "--follow", "120s");
      await until(() => existsSync(marker), 60_000);
      await rig.pg.sql("DELETE FROM public.croft_lease WHERE name = 'writer'", lake.db);
      for (const p of tree(cmd.pid)) signal(p, "SIGCONT");
      const r = await cmd.done;
      expect(codes(r), r.stdout + r.stderr).toEqual(["LAKE_LEASE_LOST"]);
      expect(r.code).toBe(4);
      const later = await start(a, "wait", r.json!.problems[0]!.runId!, "--timeout", "30s").done;
      expect(codes(later), later.stdout + later.stderr).toEqual(["LAKE_LEASE_LOST"]);
      expect(later.code).toBe(4);
    }, 180_000);

    // The statement the lake never answers holds DuckDB's lock, and closing the lake on the way out would wait for it
    // with no timer able to fire. The lease here is long: nothing but the way out can end the process in time.
    maybe("an unattended run stopped while the lake, gone silent, is being told its end: it ends with its result", async () => {
      const lake = await rig.lake();
      // Held back a little, so that the send is still going when it is cut.
      const proxy = delayProxy(rig.pg.port, 5);
      api.feed("tides", { total: 4 });
      const a = makeMachine({ api, extensionDir: ready.dir, times: "120000,20000,2000" },
        { ...lake, block: { ...lake.block, catalog: { ...(lake.block.catalog as object), port: proxy.port } } }, "a", ["tides"]);
      const config = JSON.parse(readFileSync(join(a.root, "croft.json"), "utf8"));
      writeFileSync(join(a.root, "croft.json"), JSON.stringify({ ...config, jobs: { nightly: { after: { command: ["true"] } } } }));
      expect((await run(a).done).code).toBe(0);
      const cmd = start(a, "run", "--unattended", "--job", "nightly");
      await until(() => cmd.out().includes("after command finished"), 60_000);
      // Well into the last write, the one that records how the after command ended: a statement of it holds DuckDB's lock.
      const inside = proxy.trips() + 75;
      proxy.dropAfter(inside);
      await until(() => proxy.trips() >= inside, 60_000);
      for (const p of tree(cmd.pid)) signal(p, "SIGTERM");
      const r = await cmd.done;
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(r.stderr).toContain("the lake could not be told how the after command ended");
      proxy.stop();
    }, 120_000);

    // A service manager gives 30 s. The catalog has just gone silent, so whatever the run still asks it goes unanswered.
    for (const [feed, when] of [["dew", "the asset's own code runs"], ["fog", "a statement of the step waits for the lake"], ["ash", "the run reads the lake before its first step"],
      ["dust", "the asset's own code runs and a maintenance pass is due"]] as const) {
      maybe(`an unattended run stopped while ${when}, the lake silent: it ends well within a stop grace`, async () => {
        const lake = await rig.lake();
        const proxy = delayProxy(rig.pg.port);
        const a = makeMachine({ api, extensionDir: ready.dir, times: "120000,20000,2000" },
          { ...lake, block: { ...lake.block, catalog: { ...(lake.block.catalog as object), port: proxy.port } } }, "a", []);
        mkdirSync(join(a.root, "assets"), { recursive: true });
        writeFileSync(join(a.root, "assets", `${feed}.ts`), `import { ingest } from "@zabaca/croft";
import { existsSync, writeFileSync } from "node:fs";
export default ingest({ description: "d", key: "id", async *rows() {
  writeFileSync("in-step", "");
  while (!existsSync("go")) await new Promise((r) => setTimeout(r, 20));
  yield [{ id: 1 }];
} });
`);
        const marker = join(a.root, "paused");
        const early = feed === "ash";
        // A pass is due days after the lake's first run, which the end of a run would make.
        const due = feed === "dust";
        if (due) {
          writeFileSync(join(a.root, "go"), "");
          expect((await croft(a, "run")).code).toBe(0);
          for (const f of ["go", "in-step"]) rmSync(join(a.root, f));
        }
        const env = { ...a.env, ...(early ? { CROFT_TEST_PAUSE: "held", CROFT_TEST_PAUSED: marker } : {}),
          ...(due ? { CROFT_NOW: new Date(Date.now() + 3 * 86_400_000).toISOString() } : {}) };
        const cmd = start({ ...a, env }, "run", "--unattended");
        await until(() => existsSync(early ? marker : join(a.root, "in-step")), 60_000);
        const before = proxy.trips();
        proxy.drop();
        if (early) for (const p of tree(cmd.pid)) signal(p, "SIGCONT");
        if (feed === "fog") writeFileSync(join(a.root, "go"), "");
        if (feed !== "dew") await until(() => proxy.trips() > before, 60_000);
        const stopped = performance.now();
        for (const p of tree(cmd.pid)) signal(p, "SIGTERM");
        const r = await cmd.done;
        // timing-gap: it took 25 s with the asset's code running and 160 s with a statement or a read waiting; now 6 to 11.
        expect(performance.now() - stopped).toBeLessThan(20_000);
        expect(r.code, r.stdout + r.stderr).toBe(130);
        expect(codes(r)).toContain("INTERRUPTED");
        // A run that had not begun has no history to send.
        if (!early) expect(codes(r)).toContain("LAKE_HISTORY_UNSENT");
        proxy.stop();
      }, 240_000);
    }

    // The catalog answers here, and the statement under way is a long one: it is interrupted, so the run can still say how
    // it ended and give the lake up.
    maybe("an unattended run stopped in the middle of a long statement: it ends at once, the lake is free and has its record", async () => {
      const lake = await rig.lake();
      const a = machine(lake, "a", "sleet");
      const b = machine(lake, "b", "sleet");
      api.feed("sleet", { total: 4 });
      expect((await croft(a, "run")).code).toBe(0);
      writeFileSync(join(a.root, "assets", "long.sql"), "-- description: long\nSELECT max(md5(i::VARCHAR)) AS m FROM range(4000000000) t(i)\n");
      const cmd = start(a, "run", "long", "--unattended");
      await until(() => stepping(a) === "long", 60_000);
      await Bun.sleep(1_500); // a few statements precede the long one
      const stopped = performance.now();
      for (const p of tree(cmd.pid)) signal(p, "SIGTERM");
      const r = await cmd.done;
      // timing-gap: the statement runs for minutes; it takes a second or so to interrupt, and it was 8 s with it left running.
      expect(performance.now() - stopped).toBeLessThan(6_000);
      expect(r.code, r.stdout + r.stderr).toBe(130);
      expect(codes(r)).toContain("INTERRUPTED");
      expect(codes(r)).not.toContain("LAKE_HISTORY_UNSENT");
      expect(codes(r)).not.toContain("QUERY_FAILED");
      // The lake is free at once: no wait for a lease to run out.
      const next = await croft(b, "run", "--no-wait");
      expect(next.code, next.stdout + next.stderr).toBe(0);
    }, 180_000);

    maybe("one too stuck to answer at all is killed by its keeper", async () => {
      const { proxy, a } = await behind("gauges");
      const marker = join(a.root, "paused");
      const cmd = start({ ...a, env: { ...a.env, CROFT_TEST_PAUSE: "commit:ingest gauges", CROFT_TEST_PAUSED: marker } }, "run", "--foreground");
      await until(() => existsSync(marker), 60_000);
      // The run stays stopped, as a blocked process is; only its keeper goes on.
      proxy.drop();
      const r = await cmd.done;
      expect(r.code, r.stdout + r.stderr).not.toBe(0);
      proxy.stop();
    }, 180_000);
  });

  describe("croft maintain", () => {
    maybe("taken", async () => {
      const { a, b } = await pair("cycles");
      const r = await frozenAt(a, "taken", ["maintain"], loads(b, "cycles", 9));
      expect(r.code, r.stdout + r.stderr).not.toBe(0);
      expect(codes(r)).toContain("LAKE_LEASE_LOST");
      expect(await rows(b, "cycles")).toEqual([9, 9]);
    }, 180_000);
  });

  describe("croft backup", () => {
    const havePg = findPgDump(process.env) !== null;
    // Its mark in the lease table is lost while it copies (a cut of the network, a row removed): it is never killed.
    (ready.ready && havePg ? test : test.skip)("a backup that lost its mark ends by itself, and is not killed", async () => {
      const lake = await rig.lake();
      api.feed("logs", { total: 4 });
      const a = machine(lake, "a", "logs");
      expect((await run(a).done).code).toBe(0);
      const marker = join(a.root, "paused");
      // 1 s to end by itself for a command that lost the writer's lease, and twice that until its keeper ends it.
      const cmd = start({ ...a, env: { ...a.env, CROFT_TEST_PAUSE: "copy", CROFT_TEST_PAUSED: marker, CROFT_TEST_WOKEN_MS: "0", CROFT_TEST_LEASE: `${TIMES},1000` } }, "backup");
      await until(() => existsSync(marker), 60_000);
      await rig.pg.sql("DELETE FROM public.croft_lease WHERE name LIKE 'backup:%'", lake.db);
      // timing-gap: past the 2 s after which a keeper that had found the row gone would have killed the backup
      await Bun.sleep(3_500);
      for (const p of tree(cmd.pid)) signal(p, "SIGCONT");
      const r = await cmd.done;
      expect(r.code, r.stdout + r.stderr).toBe(0);
    }, 180_000);
  });

  describe("croft move-to-lake", () => {
    maybe("commit:move into the lake", async () => {
      const lake = await rig.lake();
      api.feed("ledger", { total: 4 });
      const b = machine(lake, "b", "ledger");
      // A has the same asset in a file, with the lake named and switched off.
      const root = makeProject({ "assets/ledger.ts": readFileSync(join(b.root, "assets", "ledger.ts"), "utf8") });
      const a: Machine = { root, stateDir: join(root, ".croft"), env: { ...b.env, CROFT_MACHINE_ID: "a" } };
      await ok(a, "run", "--foreground");
      useLake(root, { block: { ...lake.block, enabled: false }, env: lake.env });
      const token = await asked(a, "move-to-lake");
      const r = await frozenAt(a, "commit:move into the lake", ["confirm", token], loads(b, "ledger", 9));
      // Its commit conflicts, and the copy tried again finds the other machine's table: it moves nothing.
      expect(r.code, r.stdout + r.stderr).not.toBe(0);
      expect(codes(r).some((c) => c === "LAKE_LEASE_LOST" || c === "MOVE_LAKE_NOT_EMPTY"), r.stdout + r.stderr).toBe(true);
      expect(await rows(b, "ledger")).toEqual([9, 9]);
      expect(JSON.parse(readFileSync(join(root, "croft.json"), "utf8")).lake.enabled, "the project stays on its file").toBe(false);
    }, 180_000);
  });
});
