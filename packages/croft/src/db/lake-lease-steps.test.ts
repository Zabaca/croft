// What a command does once it has lost the lake (DESIGN.md D215): for each command that writes, at each step of it, its
// processes are stopped as a closed laptop lid stops them, another machine loads, and they are woken. Nothing the other
// machine wrote may be taken away or doubled, and the woken command must not take the lake a second time.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type CliResult, cleanupProjects, makeProject, until } from "../run/testkit.ts";
import { delayProxy } from "./delay-proxy-testkit.ts";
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

const STEPS = ["taken", "trash", "trashed"] as const;

describe("frozen at each step while another machine loads, then woken", () => {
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
      maybe(point, async () => {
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
      return { proxy, a };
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
      proxy.stop();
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
