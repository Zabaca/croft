// `croft run --unattended` (DESIGN.md §8 "Unattended runs", D213): one alert for each failed run, none for a good one;
// the ping; the after command, its environment, its time limit and what stops it. The addresses are a mock server's.
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Server } from "bun";
import { closeAllWarehouses } from "../db/warehouse.ts";
import * as leases from "../history/leases.ts";
import { RunsDb } from "../history/runs-db.ts";
import { notifyScheduledFailure, type ScheduledFailure } from "../schedule/notify.ts";
import { cleanupProjects, cli, cliEnv, type CliResult, makeProject, runIn, startCli, until } from "./testkit.ts";

interface Post { path: string; type: string; body: string }

const posts: Post[] = [];
const world = { enrich: 200, extra: false, down: 0, retryAfter: "", gate: null as Promise<void> | null, webhookStatus: 200, pingStatus: 200, requests: 0 };
const server: Server<undefined> = Bun.serve({
  port: 0, hostname: "127.0.0.1",
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/items") {
      world.requests++;
      if (world.gate) await world.gate;
      if (world.down) return new Response("upstream exploded", { status: world.down, ...(world.retryAfter ? { headers: { "retry-after": world.retryAfter } } : {}) });
      return Response.json([{ id: 1, name: "a" }, { id: 2, name: "b" }, ...(world.extra ? [{ id: 3, name: "c" }] : [])]);
    }
    if (path === "/enrich") return new Response("{}", { status: world.enrich, headers: world.enrich === 429 ? { "retry-after": "3600" } : {} });
    posts.push({ path, type: req.headers.get("content-type") ?? "", body: await req.text() });
    return new Response("ok", { status: path.startsWith("/hook") ? world.webhookStatus : world.pingStatus });
  },
});
const URL_ = `http://127.0.0.1:${server.port}`;

afterAll(async () => {
  server.stop(true);
  await closeAllWarehouses();
  cleanupProjects();
});
beforeEach(() => {
  posts.length = 0;
  Object.assign(world, { enrich: 200, extra: false, down: 0, retryAfter: "", gate: null, webhookStatus: 200, pingStatus: 200, requests: 0 });
});
afterEach(async () => closeAllWarehouses());

/** What must appear in no body, output or record. */
const HIDDEN = { WEBHOOK_URL: `${URL_}/hook/T0-hook-secret-path`, PING_URL: `${URL_}/ping/ping-secret-path`, DEPLOY_TOKEN: "dt_1234567890abcdef", API_KEY: "ak_abcdef1234567890" };
const env = (extra: Record<string, string> = {}) => cliEnv({ ...HIDDEN, CROFT_RETRY_DELAYS: "10,20", ...extra });

const items = (extra = "") => `import { ingest } from "@zabaca/croft";
export default ingest({
  key: "id",
  secrets: ["API_KEY"],${extra}
  async *rows({ http, secret }) {
    secret("API_KEY");
    yield (await http.get("${URL_}/items")).json<Record<string, unknown>[]>();
  },
});
`;

// Writes what it was given to published.ndjson; the files publish.fails and publish.hangs steer it.
const PUBLISH = `import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const e = process.env;
appendFileSync("published.ndjson", JSON.stringify({ run: e.CROFT_RUN_ID, job: e.CROFT_JOB ?? null, old: e.CROFT_OLD_SOURCES,
  deploy: e.DEPLOY_TOKEN ?? null, api: e.API_KEY ?? null, webhook: e.WEBHOOK_URL ?? null, ping: e.PING_URL ?? null, grant: e.CROFT_CONFIRM_GRANT ?? null,
  serve: e.CROFT_SERVE_TOKEN ?? null, other: e.UNRELATED ?? null, env: e.CROFT_ENV ?? null }) + "\\n");
console.log("publishing with " + (e.DEPLOY_TOKEN ?? "nothing"));
if (existsSync("publish.fails")) { console.error("refused for " + e.DEPLOY_TOKEN); process.exit(3); }
if (existsSync("publish.hangs")) {
  // A child of the command: it must be stopped with it.
  const child = Bun.spawn(["sleep", "60"]);
  writeFileSync("sleeper.pid", String(child.pid));
  await child.exited;
}
`;

const PUBLISH_COMMAND = ["bun", "--no-env-file", "scripts/publish.ts"];
const NOTIFY = { webhookSecret: "WEBHOOK_URL", pingSecret: "PING_URL" };
const AFTER = { command: PUBLISH_COMMAND, secrets: ["DEPLOY_TOKEN"] };

function project(config: Record<string, unknown> = {}, files: Record<string, string> = { "assets/items.ts": items() }): string {
  return makeProject({ "scripts/publish.ts": PUBLISH, ...files }, { timezone: "UTC", config: { notify: NOTIFY, after: AFTER, ...config } });
}

const unattended = (root: string, args: string[] = [], extra: Record<string, string> = {}) =>
  cli(root, ["run", "--unattended", "--json", ...args], env(extra));

const alerts = () => posts.filter((p) => p.path.startsWith("/hook"));
const pings = () => posts.filter((p) => p.path.startsWith("/ping"));
const alert = () => JSON.parse(alerts()[0]!.body) as Record<string, any>;
const published = (root: string) => (existsSync(join(root, "published.ndjson"))
  ? readFileSync(join(root, "published.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, any>) : []);

/** Every file under the state folder but the warehouse, as text. */
function stateText(root: string): string {
  const dir = join(root, ".croft");
  if (!existsSync(dir)) return "";
  return (readdirSync(dir, { recursive: true, withFileTypes: true }) as import("node:fs").Dirent[])
    .filter((f) => f.isFile()).map((f) => readFileSync(join(f.parentPath, f.name), "latin1")).join("\n");
}

function noSecrets(root: string, r: CliResult): void {
  const seen = `${r.stdout}\n${r.stderr}\n${posts.map((p) => p.body).join("\n")}\n${stateText(root)}`;
  for (const [name, value] of Object.entries(HIDDEN)) expect(seen.includes(value), `${name} appears`).toBe(false);
  expect(seen).not.toContain("secret-path");
}

describe("a good run", () => {
  test("runs the after command with the run's id and job, pings once, and alerts nobody", async () => {
    const root = project({ jobs: { nightly: {} } });
    const r = await unattended(root, ["--job", "nightly"], { UNRELATED: "from-shell", CROFT_SERVE_TOKEN: "serve-token-123456" });
    expect(r.code, r.stderr + r.stdout).toBe(0);
    expect(published(root)).toEqual([{
      run: r.json!.data.runId, job: "nightly", old: "[]", deploy: HIDDEN.DEPLOY_TOKEN, api: null, webhook: null, ping: null, grant: null, serve: null, other: null, env: null,
    }]);
    expect(alerts()).toEqual([]);
    expect(pings()).toEqual([{ path: "/ping/ping-secret-path", type: "text/plain; charset=utf-8", body: "" }]);
    // The command's output is shown, redacted.
    expect(r.stderr).toContain("publishing with [redacted:DEPLOY_TOKEN]");
    expect(r.stderr).toContain("croft: ping sent");
    noSecrets(root, r);
  });

  test("the job's after command replaces croft.json's, false means none, and --no-after skips it", async () => {
    const root = project({ jobs: { quiet: { after: false }, other: { after: { command: ["bun", "-e", "await Bun.write('other.txt', process.env.CROFT_JOB)"] } } } });
    expect((await unattended(root, ["--job", "quiet"])).code).toBe(0);
    expect((await unattended(root, ["--job=other"])).code).toBe(0);
    expect((await unattended(root, ["--no-after"])).code).toBe(0);
    expect(published(root)).toEqual([]);
    expect(readFileSync(join(root, "other.txt"), "utf8")).toBe("other");
    expect(pings()).toHaveLength(3);
    expect(alerts()).toEqual([]);
  });

  test("on a server, the alert keys, after and jobs come from croft.server.json, and after is told CROFT_ENV", async () => {
    const root = project({ notify: {}, after: null });
    writeFileSync(join(root, "croft.server.json"), JSON.stringify({
      notify: { ...NOTIFY, webhookFormat: "text" }, jobs: { nightly: { after: AFTER } },
    }));
    const r = await unattended(root, ["--job", "nightly"], { CROFT_ENV: "server" });
    expect(r.code, r.stderr + r.stdout).toBe(0);
    expect(published(root)).toEqual([expect.objectContaining({ job: "nightly", env: "server", deploy: HIDDEN.DEPLOY_TOKEN })]);
    expect(pings()).toHaveLength(1);
    world.down = 400;
    expect((await unattended(root, ["--job", "nightly"], { CROFT_ENV: "server" })).code).toBe(1);
    expect(alerts().map((a) => a.type)).toEqual(["text/plain; charset=utf-8"]);
  });

  test("an allowed source down: the run is good, after is told which source is old, and the webhook hears it once [slow]", async () => {
    const root = project({}, { "assets/items.ts": items("\n  allowFailure: true,") });
    expect((await unattended(root)).code).toBe(0);
    posts.length = 0;
    world.down = 500;
    const r = await unattended(root);
    expect(r.code, r.stderr + r.stdout).toBe(0);
    const old = JSON.parse(published(root)[1]!.old) as { asset: string; kind: string; loadedAt: string; ageSeconds: number }[];
    expect(old).toEqual([{ asset: "items", kind: "ingest", loadedAt: expect.stringMatching(/^\d{4}-/), ageSeconds: expect.any(Number) }]);
    expect(pings()).toHaveLength(1);
    expect(alerts()).toHaveLength(1);
    expect(r.stderr).toContain("croft: notice of old data sent");
    // Told apart from an alert by its first words and by a field, with the source and since when.
    expect(alert()).toMatchObject({ ok: true, exit: 0, outcome: "old_data", oldSources: old, data: { status: "succeeded" } });
    const since = `${old[0]!.loadedAt.slice(0, 10)} ${old[0]!.loadedAt.slice(11, 16)} UTC`;
    expect(alert().text).toStartWith(`croft OK, old data: ${basename(root)}: `);
    expect(alert().text).toContain(`: The run succeeded and the after command ran, with old data: items since ${since} (`);
    expect(alert().text).toContain("See it with: croft logs items --failed");

    // It repeats at every run while the source is down, and stops when it is back.
    expect((await unattended(root, ["--no-after"])).code).toBe(0);
    expect(alerts()).toHaveLength(2);
    expect(JSON.parse(alerts()[1]!.body).text).toContain(": The run succeeded, with old data: items since ");
    world.down = 0;
    posts.length = 0;
    expect((await unattended(root)).code).toBe(0);
    expect(alerts()).toEqual([]);
    expect(pings()).toHaveLength(1);
  });

  // A long Retry-After holds the source from the next run on, and that run is good: it must not pass for up to date.
  test.each([true, false])("a source held for a wait is old data, one that may not fail included (loaded before: %p)", async (loaded) => {
    const root = project();
    if (loaded) expect((await unattended(root)).code).toBe(0);
    Object.assign(world, { down: 429, retryAfter: "3600" });
    expect((await unattended(root)).code).toBe(1);
    posts.length = 0;
    const before = published(root).length;
    const r = await unattended(root);
    expect(r.code, r.stderr + r.stdout).toBe(0);
    expect(r.json!.problems.map((p: { code: string }) => p.code)).toEqual(["HTTP_WAIT"]);
    const old = JSON.parse(published(root)[before]!.old) as { asset: string; kind: string; loadedAt: string | null; ageSeconds: number | null }[];
    expect(old).toEqual([loaded
      ? { asset: "items", kind: "ingest", loadedAt: expect.stringMatching(/^\d{4}-/), ageSeconds: expect.any(Number) }
      : { asset: "items", kind: "ingest", loadedAt: null, ageSeconds: null }]);
    expect(alerts()).toHaveLength(1);
    expect(alert()).toMatchObject({ ok: true, outcome: "old_data", oldSources: old });
    expect(alert().text).toContain(loaded ? `with old data: items since ${old[0]!.loadedAt!.slice(0, 10)} ` : "with old data: items (no whole load on record). ");
    expect(pings()).toHaveLength(1);

  });

  // A transform that asks an API for each row is held by its 429 as a source is, and the run that holds it is good.
  test.each([true, false])("a transform held for a wait is old data, told apart from a source (built before: %p)", async (built) => {
    const enriched = `import { transform } from "@zabaca/croft";
export default transform({
  inputs: ["items"], key: "id", incremental: true,
  async *rows({ newRows, http }) {
    for await (const r of newRows("items")) { await http.get("${URL_}/enrich"); yield { id: r.id }; }
  },
});
`;
    const root = project({}, { "assets/items.ts": items(), "assets/enriched.ts": enriched });
    if (built) expect((await unattended(root)).code).toBe(0);
    Object.assign(world, { enrich: 429, extra: true });
    expect((await unattended(root)).code).toBe(1);
    posts.length = 0;
    const before = published(root).length;
    const r = await unattended(root);
    expect(r.code, r.stderr + r.stdout).toBe(0);
    const old = JSON.parse(published(root)[before]!.old) as { loadedAt: string | null }[];
    expect(old).toEqual([built
      ? { asset: "enriched", kind: "transform", loadedAt: expect.stringMatching(/^\d{4}-/), ageSeconds: expect.any(Number) }
      : { asset: "enriched", kind: "transform", loadedAt: null, ageSeconds: null }] as never);
    expect(alerts()).toHaveLength(1);
    expect(alert()).toMatchObject({ ok: true, outcome: "old_data", oldSources: old });
    expect(alert().text).toContain(built ? `with old data: transform enriched since ${old[0]!.loadedAt!.slice(0, 10)} ` : "with old data: transform enriched (no whole build on record). ");
  });

  test("the notice in plain text opens with the words an alert does not have [slow]", async () => {
    const root = project({ notify: { ...NOTIFY, webhookFormat: "text" }, jobs: { nightly: {} } }, { "assets/items.ts": items("\n  allowFailure: true,") });
    expect((await unattended(root)).code).toBe(0);
    posts.length = 0;
    world.down = 500;
    expect((await unattended(root, ["--job", "nightly"])).code).toBe(0);
    expect(alerts()).toHaveLength(1);
    const [first, second] = alerts()[0]!.body.split("\n");
    expect(first).toStartWith(`croft OK, old data: ${basename(root)}`);
    expect(first).toEndWith(" (nightly)");
    expect(second).toStartWith("The run succeeded and the after command ran, with old data: items since ");
  });
});

describe("a failed run sends exactly one alert, and neither pings nor runs after", () => {
  async function failed(root: string, args: string[] = [], extra: Record<string, string> = {}, o: { exit: number; code: string }): Promise<CliResult> {
    const r = await unattended(root, args, extra);
    expect(r.code, r.stderr + r.stdout).toBe(o.exit);
    expect(alerts(), r.stderr).toHaveLength(1);
    expect(alert()).toMatchObject({ ok: false, exit: o.exit, outcome: "failed" });
    expect(alert().text).toStartWith("croft: ");
    expect(alert().problems.map((p: { code: string }) => p.code)).toContain(o.code);
    expect(alert().text).toContain(o.code);
    expect(pings()).toEqual([]);
    expect(published(root)).toEqual([]);
    expect(r.stderr).toContain("croft: alert sent");
    noSecrets(root, r);
    return r;
  }

  test("a failed step", async () => {
    world.down = 400;
    const r = await failed(project(), [], {}, { exit: 1, code: "HTTP_ERROR" });
    expect(alert().data).toMatchObject({ runId: r.json!.data.runId, status: "failed", steps: [{ asset: "items", status: "failed" }] });
    expect(alert().text).toContain("items failed in an unattended run");
  });

  test("a failed blocking check", async () => {
    const root = project({}, { "assets/items.ts": items('\n  checks: ["id < 2"],') });
    await failed(root, [], {}, { exit: 3, code: "CHECK_FAILED" });
  });

  test("a missing secret of an asset", async () => {
    await failed(project(), [], { API_KEY: "" }, { exit: 2, code: "SECRET_MISSING" });
  });

  test("a croft.json that does not validate: the address keys that can be read are enough", async () => {
    const root = project({ concurency: 2 });
    await failed(root, [], {}, { exit: 2, code: "CONFIG_INVALID" });
    expect(alert().data).toEqual({ runId: null, status: "failed", steps: [] });
    expect(alert().text).toContain("It did not start.");
  });

  test("a selector that names nothing, before any run exists", async () => {
    await failed(project(), ["nothing_here"], {}, { exit: 2, code: "USAGE_ERROR" });
  });

  test("a flag croft does not have", async () => {
    await failed(project(), ["--frm", "x"], {}, { exit: 2, code: "USAGE_ERROR" });
  });

  test("flags an unattended run does not take", async () => {
    for (const flag of ["--rebuild", "--allow-shrink", "--dry-run", "--due"]) {
      posts.length = 0;
      const r = await failed(project(), ["items", flag], {}, { exit: 2, code: "USAGE_ERROR" });
      expect(r.json!.problems[0].message).toBe(`--unattended does not go with ${flag}`);
    }
  });

  test("a job croft.json does not have", async () => {
    const r = await failed(project({ jobs: { nightly: {} } }), ["--job", "nigthly"], {}, { exit: 2, code: "USAGE_ERROR" });
    expect(r.json!.problems[0].hint).toBe("did you mean --job nightly?");
  });

  test("a lake that cannot be reached", async () => {
    const lake = {
      catalog: { kind: "postgres", host: "127.0.0.1", port: 9, database: "croft_lake", sslMode: "disable",
        writer: { user: "w", passwordSecret: "LAKE_PW" }, reader: { user: "r", passwordSecret: "LAKE_PW" } },
      bucket: { name: "my-bucket", folder: "croft/x", endpoint: "127.0.0.1:9", useSsl: false,
        writer: { keyIdSecret: "LAKE_ID", secretKeySecret: "LAKE_KEY" }, reader: { keyIdSecret: "LAKE_ID", secretKeySecret: "LAKE_KEY" } },
    };
    const root = project({ lake });
    const r = await unattended(root, [], { LAKE_PW: "lake-password-123456", LAKE_ID: "lake-key-id-123456", LAKE_KEY: "lake-key-secret-123456" });
    expect(r.code, r.stderr + r.stdout).not.toBe(0);
    expect(alerts(), r.stderr).toHaveLength(1);
    expect(alert().ok).toBe(false);
    expect(pings()).toEqual([]);
    expect(published(root)).toEqual([]);
    expect(alerts()[0]!.body).not.toContain("lake-password-123456");
  });

  test("an asset another run holds, with --no-wait", async () => {
    const root = project();
    expect((await unattended(root, ["--no-after"])).code).toBe(0);
    posts.length = 0;
    const runs = RunsDb.open(join(root, ".croft"));
    try {
      expect(leases.tryAcquire(runs, ["items"], "r_0101_0000_aaaa").ok).toBe(true);
      await failed(root, ["--no-wait"], {}, { exit: 4, code: "ASSET_BUSY" });
    } finally {
      leases.release(runs, "r_0101_0000_aaaa");
      runs.close();
    }
  });

  test("a transform that needs a person's yes fails, and no confirmation is made", async () => {
    const root = project({}, {
      "assets/items.ts": items(),
      "assets/paid.ts": `import { transform } from "@zabaca/croft";
export default transform({
  inputs: ["items"], key: "id", incremental: true, confirmAbove: 1,
  async *rows({ newRows, http }) {
    for await (const r of newRows("items")) { await http.get("${URL_}/items"); yield { id: r.id }; }
  },
});
`,
    });
    const r = await unattended(root);
    expect(r.code, r.stderr + r.stdout).toBe(1);
    expect(r.json!.confirmation).toBeUndefined();
    expect(alerts()).toHaveLength(1);
    expect(alert().problems.map((p: { code: string }) => p.code)).toContain("LARGE_REPROCESS");
    expect(published(root)).toEqual([]);
    const runs = RunsDb.open(join(root, ".croft"));
    try {
      expect(runs.sqlite.query("SELECT count(*) AS n FROM confirmations").get()).toEqual({ n: 0 });
      // Nobody ran this code: the scheduler holds it until a person does (ADR 0004).
      expect(runs.approvedCode("items")).toBeNull();
    } finally {
      runs.close();
    }
  });
});

describe("the after command", () => {
  test("one that fails makes the run not good: exit 1, one alert, no ping, no retry, the data stays", async () => {
    const root = project();
    writeFileSync(join(root, "publish.fails"), "");
    const r = await unattended(root);
    expect(r.code, r.stderr + r.stdout).toBe(1);
    expect(published(root)).toHaveLength(1);
    expect(pings()).toEqual([]);
    expect(alerts()).toHaveLength(1);
    const p = r.json!.problems.find((x: { code: string }) => x.code === "AFTER_FAILED");
    expect(p.message).toBe("the after command (bun --no-env-file scripts/publish.ts) exited with status 3");
    expect(r.json).toMatchObject({ ok: false, data: { status: "failed", steps: [{ asset: "items", status: "ok" }] } });
    expect(alert().text).toContain("An unattended run failed: AFTER_FAILED: ");
    // The command's output stays on this machine: it may hold what croft does not know to hide.
    expect(alerts()[0]!.body).not.toContain("refused for");
    expect(r.stderr).toContain("refused for [redacted:DEPLOY_TOKEN]");
    expect(readFileSync(join(root, p.details.log), "utf8")).toContain("refused for [redacted:DEPLOY_TOKEN]");
    noSecrets(root, r);
    // The run's record says the same to whoever asks later.
    const later = await cli(root, ["wait", r.json!.data.runId, "--json"], env());
    expect(later.code).toBe(1);
    expect(later.json!.data.status).toBe("failed");
    const rows = await cli(root, ["query", "select count(*) as n from items", "--json"], env());
    expect(rows.stdout).toContain('"n":2');
  });

  test("one past its time limit is stopped with everything it started", async () => {
    const root = project({ after: { ...AFTER, timeout: "2s" } });
    writeFileSync(join(root, "publish.hangs"), "");
    const r = await unattended(root);
    expect(r.code, r.stderr + r.stdout).toBe(1);
    expect(r.json!.problems.find((x: { code: string }) => x.code === "AFTER_FAILED").message).toContain("did not finish within 2 s and was stopped");
    expect(alerts()).toHaveLength(1);
    expect(pings()).toEqual([]);
    const pid = Number(readFileSync(join(root, "sleeper.pid"), "utf8"));
    await until(() => !alive(pid), 5_000);
  });

  test("SIGTERM while it runs stops it and its children: exit 130, one alert, no ping", async () => {
    const root = project();
    writeFileSync(join(root, "publish.hangs"), "");
    const { proc, done } = startCli(root, ["run", "--unattended", "--json"], env());
    await until(() => existsSync(join(root, "sleeper.pid")) && readFileSync(join(root, "sleeper.pid"), "utf8") !== "");
    proc.kill("SIGTERM");
    const r = await done;
    expect(r.code, r.stderr + r.stdout).toBe(130);
    expect(r.json!.problems.find((x: { code: string }) => x.code === "INTERRUPTED").message).toContain("the after command");
    expect(alerts()).toHaveLength(1);
    expect(pings()).toEqual([]);
    await until(() => !alive(Number(readFileSync(join(root, "sleeper.pid"), "utf8"))), 5_000);
  });

  test("SIGTERM during the run: after does not start, one alert", async () => {
    const root = project();
    const held = Promise.withResolvers<void>();
    world.gate = held.promise;
    const { proc, done } = startCli(root, ["run", "--unattended", "--json"], env());
    await until(() => world.requests > 0);
    proc.kill("SIGTERM");
    const r = await done;
    held.resolve();
    expect(r.code, r.stderr + r.stdout).toBe(130);
    expect(alerts()).toHaveLength(1);
    expect(alert()).toMatchObject({ exit: 130, data: { status: "interrupted" } });
    expect(published(root)).toEqual([]);
    expect(pings()).toEqual([]);
  });

  test("croft logs shows why it failed and what it printed, and croft status says so until one finishes", async () => {
    const root = project();
    writeFileSync(join(root, "publish.fails"), "");
    const r = await unattended(root);
    const runId = r.json!.data.runId as string;
    const read = (args: string[]) => cli(root, args, env());
    for (const args of [["logs", runId], ["logs"], ["logs", "--failed"]]) {
      const shown = await read(args);
      expect(shown.stdout, args.join(" ")).toContain(`── after · ${runId} · failed (AFTER_FAILED)`);
      expect(shown.stdout).toContain("refused for [redacted:DEPLOY_TOKEN]");
      expect(shown.stdout).toContain("exited with status 3");
    }
    const json = await read(["logs", runId, "--json"]);
    expect(json.json!.data.after).toMatchObject({ runId, error: { code: "AFTER_FAILED" }, log: `.croft/logs/${runId}/_after.log` });
    // An asset's own log is the asset's.
    expect((await read(["logs", "items"])).stdout).not.toContain("── after");

    const status = await read(["status", "--json"]);
    expect(status.json!.data).toMatchObject({ healthy: false, afterFailed: { runId, code: "AFTER_FAILED" } });
    expect(status.json!.next).toContainEqual({ command: `croft logs ${runId}`, reason: "the after command failed" });
    expect((await read(["status"])).stdout).toContain(`After command failed `);
    noSecrets(root, status);

    // A run that runs no after command says nothing of it; one that finishes it does.
    expect((await unattended(root, ["--no-after"])).code).toBe(0);
    expect((await read(["status", "--json"])).json!.data.afterFailed.runId).toBe(runId);
    rmSync(join(root, "publish.fails"));
    const good = await unattended(root);
    expect(good.code).toBe(0);
    const later = await read(["status", "--json"]);
    expect(later.json!.data.healthy).toBe(true);
    expect(later.json!.data.afterFailed).toBeUndefined();
    const logs = await read(["logs", good.json!.data.runId]);
    expect(logs.stdout).toContain(`── after · ${good.json!.data.runId}\n`);
    expect(logs.stdout).toContain("croft: the after command finished");
  });

  // Killed croft records nothing: the run stays "succeeded", and only the missing ping would tell.
  /** A run whose croft is killed with SIGKILL while the after command hangs: its id, and the command's process. */
  async function killedDuringAfter(root: string): Promise<{ runId: string; command: number; sleeper: number; record: string }> {
    writeFileSync(join(root, "publish.hangs"), "");
    const { proc, done } = startCli(root, ["run", "--unattended", "--json"], env());
    const sleeper = () => (existsSync(join(root, "sleeper.pid")) ? Number(readFileSync(join(root, "sleeper.pid"), "utf8")) : 0);
    await until(sleeper);
    const runs = RunsDb.open(join(root, ".croft"));
    const runId = runs.listRuns({ limit: 1 })[0]!.id;
    runs.close();
    expect((await cli(root, ["status", "--json"], env())).json!.data.afterFailed, "croft is at work").toBeUndefined();
    proc.kill("SIGKILL");
    await done;
    const record = join(root, ".croft", "logs", runId, "_after.started");
    const command = (JSON.parse(readFileSync(record, "utf8")) as { child: { pid: number } }).child.pid;
    return { runId, command, sleeper: sleeper(), record };
  }
  /** The command ends by itself, with nobody left to see it. */
  async function end(k: { command: number; sleeper: number }): Promise<void> {
    process.kill(k.sleeper, "SIGKILL");
    await until(() => !alive(k.command));
  }

  test("one croft never saw finish is reported by status and logs, once neither croft nor the command runs", async () => {
    const root = project();
    const k = await killedDuringAfter(root);
    const status = async () => (await cli(root, ["status", "--json"], env())).json!;
    try {
      expect(alive(k.command)).toBe(true);
      expect((await status()).data.afterFailed, "the command is at work").toBeUndefined();
      expect((await cli(root, ["logs", k.runId], env())).stdout).not.toContain("failed (AFTER_FAILED)");
    } finally {
      await end(k);
    }
    const after = await status();
    expect(after.data).toMatchObject({ healthy: false, afterFailed: { runId: k.runId, code: "AFTER_FAILED" } });
    expect(after.data.afterFailed.message).toContain("never finished as far as croft saw");
    expect(after.next).toContainEqual({ command: `croft logs ${k.runId}`, reason: "the after command failed" });
    const logs = await cli(root, ["logs", k.runId], env());
    expect(logs.stdout).toContain(`── after · ${k.runId} · failed (AFTER_FAILED)`);
    expect(logs.stdout).toContain("publishing with [redacted:DEPLOY_TOKEN]");
    noSecrets(root, logs);
    // The next one that finishes clears it.
    rmSync(join(root, "publish.hangs"));
    expect((await unattended(root)).code).toBe(0);
    expect((await status()).data.afterFailed).toBeUndefined();
  }, 30_000);

  // A second container on the same state folder: the process ids in the record are another machine's or namespace's.
  test.each(["another boot", "another pid namespace"])("from %s it stays quiet until the command's time is up", async (where) => {
    const root = project();
    const k = await killedDuringAfter(root);
    await end(k);
    const record = JSON.parse(readFileSync(k.record, "utf8")) as { at: string; pidNamespace: string | null; croft: { bootId: string } };
    if (where === "another boot") record.croft.bootId = "00000000-1111-2222-3333-444444444444";
    else record.pidNamespace = "pid:[1]";
    writeFileSync(k.record, JSON.stringify(record));
    const at = async (minutes: number) => {
      const now = new Date(Date.parse(record.at) + minutes * 60_000).toISOString();
      const status = (await cli(root, ["status", "--json"], env({ CROFT_NOW: now }))).json!.data.afterFailed;
      const logs = (await cli(root, ["logs", k.runId], env({ CROFT_NOW: now }))).stdout;
      expect(logs.includes("failed (AFTER_FAILED)")).toBe(status !== undefined);
      return status;
    };
    // The default limit is 30 minutes, and 5 more for clocks that differ.
    expect(await at(1)).toBeUndefined();
    expect(await at(34)).toBeUndefined();
    expect(await at(36)).toMatchObject({ runId: k.runId, code: "AFTER_FAILED" });
  }, 30_000);

  test("a failure of a command the settings no longer have does not keep status red", async () => {
    const command = { command: PUBLISH_COMMAND };
    const root = project({ after: command, jobs: { own: { after: command }, plain: {} } });
    writeFileSync(join(root, "publish.fails"), "");
    const settings = (change: (c: Record<string, any>) => void) => {
      const config = JSON.parse(readFileSync(join(root, "croft.json"), "utf8")) as Record<string, any>;
      change(config);
      writeFileSync(join(root, "croft.json"), JSON.stringify(config));
    };
    const red = async () => (await cli(root, ["status", "--json"], env())).json!.data.afterFailed?.runId ?? null;
    const before = readFileSync(join(root, "croft.json"), "utf8");
    const restore = () => writeFileSync(join(root, "croft.json"), before);
    const fail = async (args: string[]) => (await unattended(root, args)).json!.data.runId as string;

    const top = await fail([]);
    expect(await red()).toBe(top);
    settings((c) => delete c.after);
    expect(await red()).toBeNull();
    expect((await cli(root, ["logs", top], env())).stdout).toContain("failed (AFTER_FAILED)");
    restore();

    const own = await fail(["--job", "own"]);
    settings((c) => (c.jobs.own.after = false));
    // Its job runs nothing now; the older failure of the top-level command still stands.
    expect(await red()).toBe(top);
    settings((c) => delete c.after);
    expect(await red()).toBeNull();
    restore();
    expect(await red()).toBe(own);

    // A job with no "after" of its own has the top-level one.
    const plain = await fail(["--job", "plain"]);
    expect(await red()).toBe(plain);
    settings((c) => delete c.jobs.plain);
    expect(await red()).toBe(own);
  }, 60_000);

  // By hand it runs with the shell's variables and works; the failure has to say what it did not get.
  test("a failure names what was withheld, never a value, and points to after.secrets", async () => {
    const root = project();
    writeFileSync(join(root, ".env"), "FROM_FILE=value-in-the-file\n");
    writeFileSync(join(root, "publish.fails"), "");
    const r = await unattended(root, [], { SSH_AUTH_SOCK: "/tmp/agent-socket-value" });
    const p = r.json!.problems.find((x: { code: string }) => x.code === "AFTER_FAILED");
    expect(p.hint).toContain("a variable it lacks goes in after.secrets (the log names what was left out)");
    const log = readFileSync(join(root, p.details.log), "utf8");
    const line = log.split("\n").find((l) => l.startsWith("croft: not handed to the command (after.secrets lists what it needs): "))!;
    const names = line.slice(line.indexOf(": ", 7) + 2).split(", ");
    for (const n of ["SSH_AUTH_SOCK", "FROM_FILE", "API_KEY", "WEBHOOK_URL", "PING_URL"]) expect(names).toContain(n);
    for (const n of ["PATH", "HOME", "DEPLOY_TOKEN", "CROFT_RUN_ID"]) expect(names).not.toContain(n);
    expect(log).not.toContain("agent-socket-value");
    expect(log).not.toContain("value-in-the-file");
    noSecrets(root, r);
    // One that finishes says nothing of it.
    rmSync(join(root, "publish.fails"));
    const good = await unattended(root);
    expect(readFileSync(join(root, ".croft", "logs", good.json!.data.runId, "_after.log"), "utf8")).not.toContain("not handed to the command");
  });

  test("the line of withheld names is cut, with the likely ones kept and the rest counted", async () => {
    const root = project();
    writeFileSync(join(root, ".env"), "FROM_FILE=value-in-the-file\n");
    writeFileSync(join(root, "publish.fails"), "");
    const ci = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`CI_VARIABLE_${String(i).padStart(3, "0")}`, "x"]));
    const r = await unattended(root, [], { ...ci, SSH_AUTH_SOCK: "/tmp/agent", https_proxy: "" });
    const log = readFileSync(join(root, r.json!.problems.find((x: { code: string }) => x.code === "AFTER_FAILED").details.log), "utf8");
    const line = log.split("\n").find((l) => l.startsWith("croft: not handed to the command"))!;
    const [, listed, more] = /needs\): (.*), and (\d+) more$/.exec(line)!;
    const names = listed!.split(", ");
    expect(names).toHaveLength(20);
    expect(names.slice(0, 3)).toEqual(["FROM_FILE", "SSH_AUTH_SOCK", "https_proxy"]);
    expect(Number(more)).toBeGreaterThanOrEqual(133);
    expect(line.length).toBeLessThan(600);
  });

  test("a flood of output is cut to its start and its end, and the time limit still holds", async () => {
    const flood = "for (let i = 0; ; i++) process.stdout.write('line ' + i + ' ' + 'x'.repeat(200) + '\\n')";
    const root = project({ after: { command: ["bun", "--no-env-file", "-e", flood], timeout: "2s" } });
    const r = await unattended(root);
    expect(r.code).toBe(1);
    expect(r.json!.problems.find((x: { code: string }) => x.code === "AFTER_FAILED").message).toContain("did not finish within 2 s");
    const log = readFileSync(join(root, ".croft", "logs", r.json!.data.runId, "_after.log"), "utf8");
    expect(log.length).toBeLessThan(1_200_000);
    expect(r.stderr.length).toBeLessThan(1_300_000);
    expect(log).toStartWith("line 0 x");
    expect(log).toMatch(/\ncroft: \d+ lines of output left out here\nline \d+ x/);
    expect(log).toContain("croft: the after command did not finish within 2 s");
  }, 30_000);

  test("a secret it is to be handed that is not set, or a program that is not there, fails it", async () => {
    for (const [after, words] of [
      [{ command: PUBLISH_COMMAND, secrets: ["NOT_SET_ANYWHERE"] }, "secret NOT_SET_ANYWHERE (after.secrets) is not set"],
      [{ command: ["no-such-program-anywhere"] }, "no-such-program-anywhere is not on PATH"],
    ] as const) {
      posts.length = 0;
      const r = await unattended(project({ after }));
      expect(r.code).toBe(1);
      expect(r.json!.problems.find((x: { code: string }) => x.code === "AFTER_FAILED").message).toContain(words);
      expect(alerts()).toHaveLength(1);
    }
  });
});

describe("an alert or a ping that cannot be sent", () => {
  test("is said on stderr, and the run keeps its own exit code and error", async () => {
    world.down = 400;
    world.webhookStatus = 400;
    const root = project();
    const r = await unattended(root);
    expect(r.code).toBe(1);
    expect(r.json!.problems.map((p: { code: string }) => p.code)).toContain("HTTP_ERROR");
    expect(r.stderr).toContain("croft: the alert could not be sent: HTTP 400 (not retried)");
    expect(readFileSync(join(root, ".croft", "logs", "notify.log"), "utf8")).toContain("webhook (notify.webhookSecret): HTTP 400 (not retried)");
    noSecrets(root, r);
  });

  test("a ping refused leaves a good run good", async () => {
    world.pingStatus = 404;
    const r = await unattended(project());
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("croft: the ping could not be sent: HTTP 404 (not retried)");
    expect(alerts()).toEqual([]);
  });

  test("an address secret that is not set: the failure stands, and croft says nobody heard", async () => {
    world.down = 400;
    const r = await unattended(project(), [], { WEBHOOK_URL: "" });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("croft: the alert could not be sent: secret WEBHOOK_URL (notify.webhookSecret) is not set");
    expect(posts).toEqual([]);
  });

  test("no address at all is said too", async () => {
    world.down = 400;
    const r = await unattended(project({ notify: {} }));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("so nobody was alerted");
  });
});

test("plain text posts one line each of title and message", async () => {
  world.down = 400;
  const root = project({ notify: { webhookSecret: "WEBHOOK_URL", webhookFormat: "text" } });
  const r = await unattended(root);
  expect(r.code).toBe(1);
  expect(alerts()).toHaveLength(1);
  expect(alerts()[0]!.type).toBe("text/plain; charset=utf-8");
  expect(alerts()[0]!.body.split("\n")[0]).toStartWith(`croft: ${basename(root)}`);
  expect(alerts()[0]!.body.split("\n")[1]).toStartWith("items failed in an unattended run: HTTP_ERROR: ");
});

test("without --unattended the new keys run nothing and send nothing, and a run still detaches off a terminal", async () => {
  world.down = 400;
  const root = project({ jobs: { nightly: {} } });
  const r = await cli(root, ["run", "--json"], env());
  expect(r.code, r.stderr + r.stdout).toBe(1);
  expect(existsSync(join(root, ".croft", "logs", r.json!.data.runId, "_process.log"))).toBe(true);
  world.down = 0;
  expect((await cli(root, ["run", "--foreground", "--json"], env())).code).toBe(0);
  expect(posts).toEqual([]);
  expect(published(root)).toEqual([]);
  const lone = await cli(root, ["run", "--job", "nightly", "--json"], env());
  expect(lone.json!.problems[0].message).toBe("--job goes with --unattended");
  expect(posts).toEqual([]);
});

test("a run off a terminal that allowed a failure still posts, to an address a secret holds", async () => {
  const root = project({}, { "assets/items.ts": items("\n  allowFailure: true,") });
  expect((await runIn(root, [], { shell: HIDDEN })).exit).toBe(0);
  world.down = 500;
  const out = await runIn(root, [], { shell: HIDDEN });
  expect(out.exit).toBe(0);
  expect(alerts()).toHaveLength(1);
  expect(alerts()[0]!.body).not.toContain("secret-path");
});

test("a scheduled run's alert reads the address from its secret, but runs no secretsFrom command a person has not run", async () => {
  const failure: ScheduledFailure = { project: "p", runId: "r_0924_0900_ab12", failed: [{ asset: "items", error: null }] };
  const root = project();
  expect(await notifyScheduledFailure(root, failure, { processEnv: env() })).toEqual({ status: "sent" });
  expect(alerts()).toHaveLength(1);

  const held = project({ secretsFrom: { command: ["bun", "-e", `await Bun.write("ran", "1"); console.log("WEBHOOK_URL=${HIDDEN.WEBHOOK_URL}")`] } });
  const d = await notifyScheduledFailure(held, failure, { processEnv: cliEnv() });
  expect(d.status).toBe("failed");
  expect(d.why).toContain("a scheduled run does not run it");
  expect(existsSync(join(held, "ran"))).toBe(false);
  // An unattended run is no scheduler: its alert reads the store.
  expect(await notifyScheduledFailure(held, { ...failure, scheduled: false, unattended: { job: null } }, { processEnv: cliEnv() })).toEqual({ status: "sent" });
  expect(alerts()).toHaveLength(2);
});

test("an unattended run waits 30 minutes for a busy asset", async () => {
  const spy = spyOn(leases, "acquire");
  try {
    await runIn(project(), [], { unattended: true, human: false, shell: HIDDEN });
    expect(spy.mock.calls[0]![3]).toMatchObject({ waitMs: 30 * 60_000 });
    await runIn(project(), [], { shell: HIDDEN });
    expect(spy.mock.calls[1]![3]).toMatchObject({ waitMs: 90_000 });
  } finally {
    spy.mockRestore();
  }
});

test("the after command gets what a program needs and after.secrets, and nothing else of croft's environment", async () => {
  const command = ["bun", "--no-env-file", "-e", "await Bun.write('env.json', JSON.stringify(process.env))"];
  const root = project({ after: { command, secrets: ["DEPLOY_TOKEN", "FROM_FILE"] } });
  writeFileSync(join(root, ".env"), "FROM_FILE=listed-from-dotenv\nUNLISTED=not-listed\n");
  const r = await unattended(root, [], { SOPS_AGE_KEY: "AGE-SECRET-KEY-1QQQQQQ", CI_JOB_TOKEN: "ci-token-123456", UNRELATED: "x", CROFT_ENV: "" });
  expect(r.code, r.stderr + r.stdout).toBe(0);
  const got = JSON.parse(readFileSync(join(root, "env.json"), "utf8")) as Record<string, string>;
  expect(got).toMatchObject({ PATH: env().PATH!, HOME: env().HOME!, DEPLOY_TOKEN: HIDDEN.DEPLOY_TOKEN, FROM_FILE: "listed-from-dotenv", CROFT_RUN_ID: r.json!.data.runId });
  for (const name of ["SOPS_AGE_KEY", "CI_JOB_TOKEN", "UNRELATED", "UNLISTED", "API_KEY", "WEBHOOK_URL", "PING_URL"]) expect(got, name).not.toHaveProperty(name);
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("the alert's own code loads no DuckDB, so a missing binding or extension can still be told", () => {
  const out = Bun.spawnSync([process.execPath, "-e",
    `await import(${JSON.stringify(join(import.meta.dir, "unattended.ts"))}); console.log(Object.keys(require.cache).filter((k) => k.includes("@duckdb")).length)`],
    { env: cliEnv() });
  expect(out.stdout.toString().trim()).toBe("0");
});

test("a scheduled run's alert with a croft.json that does not validate goes where it did: not to notify.webhook", async () => {
  const root = project({ notify: { webhook: `${URL_}/hook/plain` }, concurency: 2 });
  const failure: ScheduledFailure = { project: root, runId: "r_0924_0900_ab12", failed: [{ asset: "items", error: null }] };
  expect(await notifyScheduledFailure(root, failure, { processEnv: cliEnv({ CROFT_NOTIFY_DRY: "1" }) })).toEqual({ status: "none" });
  expect(posts).toEqual([]);
  expect((await notifyScheduledFailure(root, { ...failure, scheduled: false, unattended: { job: null } }, { processEnv: cliEnv() })).status).toBe("sent");
  expect(alerts()).toHaveLength(1);
});

test("croft.server.json's address is the one used on a server, also when croft.json does not validate with it (D214)", async () => {
  world.down = 400;
  const root = project({ notify: { webhook: `${URL_}/hook/laptop` }, after: null });
  writeFileSync(join(root, "croft.server.json"), JSON.stringify({ notify: { webhook: null, webhookSecret: "WEBHOOK_URL" } }));
  expect((await unattended(root, [], { CROFT_ENV: "server" })).code).toBe(1);
  expect(posts.map((p) => p.path)).toEqual(["/hook/T0-hook-secret-path"]);

  posts.length = 0;
  writeFileSync(join(root, "croft.server.json"), JSON.stringify({ notify: { webhook: null, webhookSecret: "WEBHOOK_URL" }, concurency: 2 }));
  const r = await unattended(root, [], { CROFT_ENV: "server" });
  expect(r.code, r.stderr + r.stdout).toBe(2);
  expect(posts.map((p) => p.path)).toEqual(["/hook/T0-hook-secret-path"]);
});
