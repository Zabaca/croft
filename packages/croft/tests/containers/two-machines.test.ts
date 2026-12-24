// Two machines and one lake (DESIGN.md D215), each a container with a disk, a host name and processes of its own,
// sharing a throwaway Postgres, a test bucket and a paid API that counts what it is asked for. It needs Docker and
// runs only under CROFT_CONTAINERS=1, as CI's job of its own does; db/lake-lease.test.ts has the cases that need no
// container. The containers use the host's network (Linux, or a Docker Desktop or OrbStack that offers it).
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { delayProxy } from "../../src/db/delay-proxy-testkit.ts";
import { extensionsReady } from "../../src/db/extension-dir-testkit.ts";
import { feedAsset, paidApi } from "../../src/db/lease-testkit.ts";
import { type LakeRig, type RigLake, startLakeRig, useLake } from "../../src/db/lake-testkit.ts";
import { until } from "../../src/run/testkit.ts";

const on = process.env.CROFT_CONTAINERS === "1";
const here = on ? test : test.skip;
const PKG = resolve(import.meta.dir, "../..");
const IMAGE = "croft-two-machines:test";
/** The release before the lease: it must still open a lake that has one. */
const BEFORE = "0.5.2";
/** A lease of 8 s renewed every second, asked for every 200 ms while another has it. */
const TIMES = "8000,1000,200";

const api = paidApi();
const made: string[] = [];
const running = new Set<string>();
let rig: LakeRig;
let n = 0;

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "croft-machines-"));
  made.push(dir);
  return dir;
}

async function sh(cmd: string[], cwd?: string): Promise<string> {
  const p = Bun.spawn(cmd, { ...(cwd ? { cwd } : {}), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd.slice(0, 3).join(" ")} exited ${code}: ${(err || out).slice(-2000)}`);
  return out;
}

beforeAll(async () => {
  if (!on) return;
  const context = temp();
  await sh([process.execPath, "pm", "pack", "--filename", join(context, "croft.tgz")], PKG);
  await sh(["docker", "build", "-t", IMAGE, "-f", join(import.meta.dir, "Dockerfile"), context]);
  rig = await startLakeRig();
}, 600_000);
afterEach(async () => {
  api.release();
  for (const name of running) await sh(["docker", "rm", "-f", name]).catch(() => {});
  running.clear();
});
afterAll(async () => {
  api.stop();
  await rig?.stop();
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

interface Machine { id: string; root: string; env: Record<string, string> }

function project(lake: { block: Record<string, unknown>; env: Record<string, string> }, assets: string[]): string {
  const root = temp();
  mkdirSync(join(root, "assets"));
  writeFileSync(join(root, "croft.json"), JSON.stringify({ database: "warehouse.duckdb", timezone: "UTC" }));
  for (const a of assets) writeFileSync(join(root, "assets", `${a}.ts`), feedAsset(api, a));
  useLake(root, lake);
  return root;
}

function machine(lake: RigLake, id: string, assets: string[], env: Record<string, string> = {}): Machine {
  return { id, root: project(lake, assets), env: { CROFT_TEST_HARNESS: "1", CROFT_TEST_LEASE: TIMES, CROFT_RETRY_DELAYS: "0,0", ...env } };
}

interface Result { code: number; out: string; json: Record<string, any> | null }

/** One croft command in a container of the machine: its own processes and host name, the machine's disk. */
function start(m: Machine, ...argv: string[]) {
  const name = `croft-machine-${process.pid}-${++n}`;
  const env = { HOME: "/tmp", NO_COLOR: "1", CROFT_EXTENSION_DIR: "/ext", CROFT_NO_FETCH: "1", ...m.env };
  const child = Bun.spawn(["docker", "run", "--rm", "--name", name, "--network", "host", "--hostname", `machine-${m.id}`,
    "--user", `${process.getuid!()}:${process.getgid!()}`, "-v", `${m.root}:/app/project`, "-w", "/app/project",
    ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    IMAGE, "bun", "/app/node_modules/@zabaca/croft/bin/croft.mjs", ...argv, "--json"], { stdout: "pipe", stderr: "pipe" });
  running.add(name);
  let out = "";
  let err = "";
  const drain = async (stream: ReadableStream<Uint8Array>, take: (s: string) => void) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) take(decoder.decode(chunk, { stream: true }));
  };
  const drained = Promise.all([drain(child.stdout, (s) => (out += s)), drain(child.stderr, (s) => (err += s))]);
  const done: Promise<Result> = (async () => {
    const code = await child.exited;
    await drained;
    running.delete(name);
    let json: Record<string, any> | null = null;
    try {
      json = JSON.parse(out);
    } catch {}
    return { code, out: `${out}${err}`, json };
  })();
  return { name, out: () => `${out}${err}`, done };
}

const run = (m: Machine, ...argv: string[]) => start(m, "run", "--foreground", ...argv);
const croft = (m: Machine, ...argv: string[]) => start(m, ...argv).done;
const codes = (r: Result): string[] => [...(r.json?.problems ?? []), ...(r.json?.data?.steps ?? []).flatMap((s: { error?: unknown }) => (s.error ? [s.error] : []))].map((p: { code: string }) => p.code);

async function rows(m: Machine, table: string): Promise<[number, number]> {
  const r = await croft(m, "query", `SELECT count(*) AS n, count(DISTINCT id) AS d FROM ${table}`);
  expect(r.code, r.out).toBe(0);
  const [first] = r.json!.data.rows as ({ n: number; d: number } | unknown[])[];
  return Array.isArray(first) ? [Number(first[0]), Number(first[1])] : [Number(first!.n), Number(first!.d)];
}

const live = async (lake: RigLake) => (await rig.pg.sql("SELECT expires_at > clock_timestamp() FROM public.croft_lease WHERE name = 'writer'", lake.db)) === "t";

describe("two machines, each a container, and one lake", () => {
  here("both at once: one runs, the other waits and says for whom, and each page is asked for once", async () => {
    const lake = await rig.lake();
    api.feed("pages", { total: 4 });
    const [a, b] = [machine(lake, "a", ["pages"]), machine(lake, "b", ["pages"])];
    const release = api.hold();
    const first = run(a);
    await until(() => api.asked("pages").length === 1, 120_000);
    const second = run(b);
    await until(() => second.out().includes("waiting for the lake"), 120_000);
    expect(second.out()).toContain("on machine-a");
    release();
    const [one, two] = await Promise.all([first.done, second.done]);
    expect(one.code, one.out).toBe(0);
    expect(two.code, two.out).toBe(0);
    expect(api.asked("pages")).toEqual([0, 4]);
    expect(await rows(a, "pages")).toEqual([4, 4]);
    expect(await live(lake)).toBe(false);
  }, 600_000);

  here("the holder is killed: the other takes over when the lease has run out", async () => {
    const lake = await rig.lake();
    api.feed("notes", { total: 4 });
    const [a, b] = [machine(lake, "a", ["notes"]), machine(lake, "b", ["notes"])];
    const release = api.hold();
    const first = run(a);
    await until(() => api.asked("notes").length === 1, 120_000);
    await sh(["docker", "kill", first.name]);
    await first.done;
    release();
    expect(await live(lake), "a killed holder's lease still runs").toBe(true);
    const second = await run(b).done;
    expect(second.code, second.out).toBe(0);
    expect(await rows(b, "notes")).toEqual([4, 4]);
  }, 600_000);

  here("the holder is paused past its lease, then woken: its commit is refused and it says it lost the lake", async () => {
    const lake = await rig.lake();
    api.feed("readings", { total: 4 });
    const [a, b] = [machine(lake, "a", ["readings"]), machine(lake, "b", ["readings"])];
    const release = api.hold();
    const first = run(a);
    await until(() => api.asked("readings").length === 1, 120_000);
    await sh(["docker", "pause", first.name]);
    release();
    const second = await run(b).done;
    expect(second.code, second.out).toBe(0);
    await sh(["docker", "unpause", first.name]);
    const woke = await first.done;
    expect(woke.code, woke.out).toBe(4);
    expect(codes(woke)).toContain("LAKE_LEASE_LOST");
    expect(await rows(b, "readings"), "none of the woken run's rows landed").toEqual([4, 4]);
  }, 600_000);

  here("the holder's way to the catalog is cut: it stops fetching and says so", async () => {
    const lake = await rig.lake();
    const proxy = delayProxy(rig.pg.port);
    api.feed("stream", { total: 4 });
    api.hold();
    const a = machine({ ...lake, block: { ...lake.block, catalog: { ...(lake.block.catalog as object), port: proxy.port } } }, "a", ["stream"]);
    const first = run(a);
    await until(() => api.asked("stream").length === 1, 120_000);
    proxy.stop();
    // The source has not answered and never will: the run ends the request itself.
    const out = await first.done;
    expect(out.code, out.out).toBe(4);
    expect(codes(out)).toContain("LAKE_LEASE_LOST");
  }, 600_000);

  here("one clock an hour ahead and one an hour behind: they take turns just the same", async () => {
    const lake = await rig.lake();
    api.feed("pings", { total: 4 });
    const shifted = (id: string, ms: number) => {
      const m = machine(lake, id, ["pings"], { BUN_OPTIONS: "--preload /app/project/shift.ts" });
      writeFileSync(join(m.root, "shift.ts"), `const real = Date.now.bind(Date); const Real = Date;
Date.now = () => real() + ${ms};
globalThis.Date = class extends Real { constructor(...a: any[]) { if (a.length) super(...(a as [number])); else super(real() + ${ms}); } static now() { return real() + ${ms}; } } as DateConstructor;
`);
      return m;
    };
    const [behind, ahead] = [shifted("behind", -3_600_000), shifted("ahead", 3_600_000)];
    const release = api.hold();
    const first = run(behind);
    await until(() => api.asked("pings").length === 1, 120_000);
    const second = await run(ahead, "--no-wait").done;
    expect(second.code, second.out).toBe(4);
    expect(codes(second)).toContain("DB_BUSY");
    release();
    expect((await first.done).code).toBe(0);
    const after = await run(ahead).done;
    expect(after.code, after.out).toBe(0);
    expect(await rows(ahead, "pings")).toEqual([4, 4]);
    expect(api.asked("pings")).toEqual([0, 4]);
  }, 600_000);

  here("with the bucket off, a machine is still told who holds the lake, and reads what is built", async () => {
    const lake = await rig.lake();
    api.feed("visits", { total: 4 });
    const a = machine(lake, "a", ["visits"]);
    expect((await run(a).done).code).toBe(0);
    const block = { ...lake.block, bucket: { ...(lake.block.bucket as object), endpoint: "127.0.0.1:9" } };
    const b = machine({ ...lake, block }, "b", ["visits"]);
    const release = api.hold();
    const first = run(a);
    await until(() => api.asked("visits").length === 2, 120_000);
    const second = await run(b, "--no-wait").done;
    expect(second.code, second.out).toBe(4);
    expect(codes(second)).toContain("DB_BUSY");
    release();
    expect((await first.done).code).toBe(0);
    const status = await croft(b, "status");
    expect(status.code, status.out).toBe(0);
    expect(status.out).not.toContain("LAKE_UNREAD");
    // croft's own tables stay rows of the catalog: none has a file in the bucket.
    expect(await rig.pg.sql(`SELECT count(*) FROM public.ducklake_data_file f JOIN public.ducklake_table t ON t.table_id = f.table_id
      JOIN public.ducklake_schema s ON s.schema_id = t.schema_id WHERE s.schema_name = '_croft'`, lake.db)).toBe("0");
  }, 600_000);

  here(`afterwards, the published ${BEFORE} opens the lake, and run, status, maintain and backup work`, async () => {
    const lake = await rig.lake();
    api.feed("items", { total: 4 });
    const a = machine(lake, "a", ["items"]);
    expect((await run(a).done).code).toBe(0);

    const ext = extensionsReady(["httpfs", "postgres", "ducklake", "sqlite"]);
    expect(ext.ready, "the extension files").toBe(true);
    const install = temp();
    writeFileSync(join(install, "package.json"), JSON.stringify({ name: "before", private: true }));
    await sh([process.execPath, "add", `@zabaca/croft@${BEFORE}`], install);
    const root = project(lake, ["items"]);
    mkdirSync(join(root, "node_modules"));
    await sh(["cp", "-R", join(install, "node_modules") + "/.", join(root, "node_modules")]);
    api.feed("items", { total: 6 });
    for (const argv of [["run", "--foreground"], ["status"], ["maintain"], ["backup"]]) {
      const p = Bun.spawn([process.execPath, "--no-env-file", join(root, "node_modules/@zabaca/croft/bin/croft.mjs"), ...argv, "--json"], {
        cwd: root, stdout: "pipe", stderr: "pipe",
        env: { PATH: process.env.PATH!, HOME: process.env.HOME!, NO_COLOR: "1", CROFT_EXTENSION_DIR: ext.dir, CROFT_NO_FETCH: "1" },
      });
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      expect(code, `${argv[0]}: ${out}${err}`).toBe(0);
    }
    // And this croft goes on where the older one left off.
    api.feed("items", { total: 8 });
    const after = await run(a).done;
    expect(after.code, after.out).toBe(0);
    expect(await rows(a, "items")).toEqual([8, 8]);
  }, 600_000);
});
