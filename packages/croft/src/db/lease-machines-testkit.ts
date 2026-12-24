// Two machines and one Postgres lake, for the lease's tests (db/lake-lease*.test.ts): each "machine" is a project folder
// of its own (its own .croft) naming the same lake, and each command is a real croft process.
import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { cliEnv, type CliResult, makeProject, startCli, until } from "../run/testkit.ts";
import { feedAsset, type PaidApi } from "./lease-testkit.ts";
import { type LakeRig, type RigLake, useLake } from "./lake-testkit.ts";

export interface Machine { root: string; stateDir: string; env: Record<string, string> }

/** `times`: CROFT_TEST_LEASE. */
export function machine(o: { api: PaidApi; extensionDir: string; times: string }, lake: RigLake, id: string, assets: string[],
  env: Record<string, string> = {}): Machine {
  const root = makeProject(Object.fromEntries(assets.map((a) => [`assets/${a}.ts`, feedAsset(o.api, a)])));
  useLake(root, { block: lake.block, env: lake.env });
  return {
    root, stateDir: join(root, ".croft"),
    env: cliEnv({ CROFT_EXTENSION_DIR: o.extensionDir, CROFT_MACHINE_ID: id, CROFT_TEST_HARNESS: "1", CROFT_TEST_LEASE: o.times, CROFT_RETRY_DELAYS: "0,0", ...lake.env, ...env }),
  };
}

const running = new Set<number>();

export function start(m: Machine, ...argv: string[]) {
  const child = startCli(m.root, [...argv, "--json"], m.env);
  const pid = child.proc.pid!;
  running.add(pid);
  let out = "";
  child.proc.stdout!.on("data", (d) => (out += d));
  child.proc.stderr!.on("data", (d) => (out += d));
  return { pid, out: () => out, done: child.done.then((r) => (running.delete(pid), r)) };
}

export const croft = (m: Machine, ...argv: string[]): Promise<CliResult> => start(m, ...argv).done;
export const run = (m: Machine, ...argv: string[]) => start(m, "run", ...argv, "--foreground");

export function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch {
    // It ended.
  }
}

/** A croft command's processes: the one started, the one it hands over to, and the lease's keeper. */
export function tree(pid: number): number[] {
  const out = Bun.spawnSync(["pgrep", "-P", String(pid)]).stdout.toString().trim();
  return [pid, ...(out ? out.split("\n").flatMap((p) => tree(Number(p))) : [])];
}

/** What a test that failed left running. */
export function killRunning(): void {
  for (const pid of running) for (const p of tree(pid)) signal(p, "SIGKILL");
}

interface Row { holder: string; fence: number; what: string; runId: string; live: boolean }
export async function leaseRow(rig: LakeRig, lake: RigLake): Promise<Row | null> {
  const out = await rig.pg.sql("SELECT holder, fence, what, coalesce(run_id, ''), expires_at > clock_timestamp() FROM public.croft_lease WHERE name = 'writer'", lake.db);
  if (!out) return null;
  const [holder, fence, what, runId, live] = out.split("|") as [string, string, string, string, string];
  return { holder, fence: Number(fence), what, runId, live: live === "t" };
}

export const codes = (r: CliResult): string[] => [...(r.json?.problems ?? []), ...(r.json?.data?.steps ?? []).flatMap((s: { error?: unknown }) => (s.error ? [s.error] : []))].map((p: { code: string }) => p.code);

/** The rows of a table and its distinct ids, read by a machine that did not write them. */
export async function rows(m: Machine, table: string): Promise<[number, number]> {
  const r = await croft(m, "query", `SELECT count(*) AS n, count(DISTINCT id) AS d FROM ${table}`);
  expect(r.code, r.stdout).toBe(0);
  const [first] = r.json!.data.rows as ({ n: number; d: number } | unknown[])[];
  return Array.isArray(first) ? [Number(first[0]), Number(first[1])] : [Number(first!.n), Number(first!.d)];
}

let pauses = 0;

/** A command held at `point` (db/test-pause.ts), all its processes stopped as a closed laptop lid stops them, while
 *  `meanwhile` runs; then woken and waited for. */
export async function frozenAt(m: Machine, point: string, argv: string[], meanwhile: () => Promise<void>): Promise<CliResult> {
  const marker = join(m.root, `paused-${++pauses}`);
  const cmd = start({ ...m, env: { ...m.env, CROFT_TEST_PAUSE: point, CROFT_TEST_PAUSED: marker } }, ...argv);
  let ended = false;
  void cmd.done.then(() => { ended = true; });
  await until(() => ended || existsSync(marker), 60_000);
  expect(ended, `the command never came to "${point}": ${cmd.out()}`).toBe(false);
  const all = tree(cmd.pid);
  for (const p of all) signal(p, "SIGSTOP");
  try {
    await meanwhile();
  } finally {
    for (const p of all) signal(p, "SIGCONT");
  }
  return cmd.done;
}
