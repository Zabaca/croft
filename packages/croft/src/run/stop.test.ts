// What a stop does to `croft run --unattended` (DESIGN.md §8 "Unattended runs", D213). A service manager and `timeout`
// signal the whole process group, so croft hears it directly and, with a .env, once more from the launcher: the run
// must still send its one alert. The addresses are a mock server's.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "bun";
import { FORCE_AFTER_MS, listenForStop, type StopHooks } from "./stop.ts";
import { cleanupProjects, cliEnv, makeProject, until } from "./testkit.ts";

/** The installed command, so a .env in the project starts the second croft it does for a person. */
const BIN = join(import.meta.dir, "../../bin/croft.mjs");

const posts: string[] = [];
const world = { down: 0, holdSource: false, holdHook: false, requests: 0 };
const never = () => new Promise<Response>(() => {});
const server: Server<undefined> = Bun.serve({
  port: 0, hostname: "127.0.0.1", idleTimeout: 120,
  async fetch(req) {
    if (new URL(req.url).pathname === "/items") {
      world.requests++;
      if (world.holdSource) return never();
      if (world.down) return new Response("upstream exploded", { status: world.down });
      return Response.json([{ id: 1 }]);
    }
    posts.push(await req.text());
    return world.holdHook ? never() : new Response("ok");
  },
});
const URL_ = `http://127.0.0.1:${server.port}`;

const groups: number[] = [];
afterAll(() => {
  for (const pid of groups) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Gone, as it should be.
    }
  }
  server.stop(true);
  cleanupProjects();
});
beforeEach(() => {
  posts.length = 0;
  Object.assign(world, { down: 0, holdSource: false, holdHook: false, requests: 0 });
});

const ITEMS = `import { ingest } from "@zabaca/croft";
export default ingest({
  key: "id",
  async *rows({ http }) {
    yield (await http.get("${URL_}/items")).json<Record<string, unknown>[]>();
  },
});
`;
const HANG = `import { writeFileSync } from "node:fs";
const child = Bun.spawn(["sleep", "60"]);
writeFileSync("sleeper.pid", String(child.pid));
await child.exited;
`;

function project(dotenv: boolean, config: Record<string, unknown> = {}): string {
  const root = makeProject({ "assets/items.ts": ITEMS, "scripts/hang.ts": HANG }, {
    timezone: "UTC",
    config: { notify: { webhookSecret: "WEBHOOK_URL" }, after: { command: ["bun", "--no-env-file", "scripts/hang.ts"] }, ...config },
  });
  if (dotenv) writeFileSync(join(root, ".env"), "SOMETHING=1\n");
  return root;
}

/** The CLI in a process group of its own, and the signal a service manager sends to all of it. */
function start(root: string) {
  const proc: ChildProcess = spawn(process.execPath, [BIN, "run", "--unattended", "--json"], {
    cwd: root, env: cliEnv({ WEBHOOK_URL: `${URL_}/hook`, CROFT_RETRY_DELAYS: "10,20" }), stdio: ["ignore", "pipe", "pipe"], detached: true,
  });
  groups.push(proc.pid!);
  let stdout = "";
  let stderr = "";
  proc.stdout!.on("data", (d) => (stdout += d));
  proc.stderr!.on("data", (d) => (stderr += d));
  const done = new Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string }>((r) =>
    proc.on("close", (code, signal) => r({ code, signal, stdout, stderr })));
  return { done, signalGroup: (sig: NodeJS.Signals) => process.kill(-proc.pid!, sig) };
}

const alert = () => JSON.parse(posts[0]!) as Record<string, any>;

for (const dotenv of [false, true]) {
  describe(`SIGTERM to the process group, ${dotenv ? "with" : "without"} a .env`, () => {
    test("during the fetch: exit 130 and one alert", async () => {
      world.holdSource = true;
      const run = start(project(dotenv));
      await until(() => world.requests > 0);
      run.signalGroup("SIGTERM");
      const r = await run.done;
      expect(r.code, `${r.signal} ${r.stderr}${r.stdout}`).toBe(130);
      expect(posts, r.stderr).toHaveLength(1);
      expect(alert()).toMatchObject({ exit: 130, data: { status: "interrupted" } });
      expect(r.stderr).toContain("croft: alert sent");
    }, 30_000);

    test("during the after command: exit 130 and one alert", async () => {
      const root = project(dotenv);
      const pid = () => (existsSync(join(root, "sleeper.pid")) ? Number(readFileSync(join(root, "sleeper.pid"), "utf8")) : 0);
      const run = start(root);
      await until(pid);
      run.signalGroup("SIGTERM");
      const r = await run.done;
      expect(r.code, `${r.signal} ${r.stderr}${r.stdout}`).toBe(130);
      expect(posts, r.stderr).toHaveLength(1);
      expect(alert().problems.map((p: { code: string }) => p.code)).toContain("INTERRUPTED");
      expect(r.stderr).toContain("croft: alert sent");
    }, 30_000);

    // The alert's address never answers: what croft does here is all it can do in a service manager's stop grace.
    test("while it alerts, to an endpoint that never answers: the post goes once, and the run keeps its exit code [slow]", async () => {
      world.down = 400;
      world.holdHook = true;
      const run = start(project(dotenv));
      await until(() => posts.length > 0);
      run.signalGroup("SIGTERM");
      const r = await run.done;
      expect(r.code, `${r.signal} ${r.stderr}${r.stdout}`).toBe(1);
      expect(posts).toHaveLength(1);
      expect(r.stderr).toContain("croft: the alert could not be sent: no reply from ");
    }, 30_000);
  });
}

test("a run that never started, stopped while it alerts: the alert is not cut off [slow]", async () => {
  world.holdHook = true;
  const run = start(project(true, { concurency: 2 }));
  await until(() => posts.length > 0);
  run.signalGroup("SIGTERM");
  const r = await run.done;
  expect(r.code, `${r.signal} ${r.stderr}${r.stdout}`).toBe(2);
  expect(posts).toHaveLength(1);
  expect(r.stderr).toContain("croft: the alert could not be sent: ");
}, 30_000);

describe("listenForStop", () => {
  function fake() {
    const handlers = new Map<NodeJS.Signals, (s: NodeJS.Signals) => void>();
    const clock = { at: 0 };
    const exits: number[] = [];
    const hooks: StopHooks = {
      on: (s, h) => handlers.set(s, h), off: (s) => handlers.delete(s), now: () => clock.at, exit: (c) => exits.push(c),
    };
    return { hooks, clock, exits, send: (s: NodeJS.Signals) => handlers.get(s)?.(s), handlers };
  }

  test("the first signal aborts with INTERRUPTED; a repeat, or any SIGTERM later, is ignored", () => {
    const f = fake();
    const stop = listenForStop(f.hooks);
    f.send("SIGTERM");
    expect(stop.signal.reason).toMatchObject({ code: "INTERRUPTED", message: "the run was stopped by SIGTERM" });
    f.send("SIGTERM");
    f.send("SIGINT");
    f.clock.at = 60_000;
    f.send("SIGTERM");
    f.send("SIGHUP");
    expect(f.exits).toEqual([]);
    stop.dispose();
    expect(f.handlers.size).toBe(0);
  });

  test("Ctrl-C again, well after the first, ends the process", () => {
    const f = fake();
    listenForStop(f.hooks);
    f.send("SIGINT");
    f.clock.at = FORCE_AFTER_MS - 1;
    f.send("SIGINT");
    expect(f.exits).toEqual([]);
    f.clock.at = FORCE_AFTER_MS;
    f.send("SIGINT");
    expect(f.exits).toEqual([130]);
  });
});
