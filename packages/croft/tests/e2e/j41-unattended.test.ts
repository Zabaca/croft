// Journey 41: a project run from somebody's own cron (DESIGN.md §8 "Unattended runs", D213). Each night
// `croft run --unattended --job nightly` loads the orders and then publishes a report with the project's own script.
// The alert address carries a token, so it is a secret in .env, like the ping's. A good night pings; a night the API
// is down sends one alert; a night the publish script fails sends one alert and keeps the loaded data; a night the
// API key is missing, which croft finds before it can load anything, sends one too.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { cleanupAll, initProject, json, type MockApi, mockApi, ndjson, show } from "./harness.ts";

const KEY = "shop-key-j41-0123456789abcdef";
let api: MockApi;
let hook: ReturnType<typeof Bun.serve>;
const posts: { path: string; body: string }[] = [];

beforeAll(() => {
  api = mockApi();
  hook = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      posts.push({ path: new URL(req.url).pathname, body: await req.text() });
      return new Response("ok");
    },
  });
});
afterAll(async () => {
  api.stop();
  hook.stop(true);
  await cleanupAll();
});

const orders = (base: string) => `import { ingest } from "@zabaca/croft";

export default ingest({
  key: "id",
  secrets: ["SHOP_KEY"],
  async *rows({ http, secret }) {
    const res = await http.get("${base}/v1/orders", { headers: { Authorization: \`Bearer \${secret("SHOP_KEY")}\` } });
    yield res.json<Record<string, unknown>[]>();
  },
});
`;

// The report: what croft query answers, written down. It can read the data because no lock is held by then.
const PUBLISH = `import { appendFileSync } from "node:fs";
if (await Bun.file("registry-down").exists()) {
  console.error("registry refused the upload for " + process.env.PUBLISH_TOKEN);
  process.exit(1);
}
const q = Bun.spawnSync([process.execPath, "node_modules/@zabaca/croft/bin/croft.mjs", "query", "select count(*) as orders from orders", "--json"]);
appendFileSync("report.ndjson", JSON.stringify({ run: process.env.CROFT_RUN_ID, job: process.env.CROFT_JOB, old: process.env.CROFT_OLD_SOURCES,
  token: process.env.PUBLISH_TOKEN, rows: JSON.parse(q.stdout.toString()).data.rows }) + "\\n");
`;

describe("journey 41: unattended runs from cron", () => {
  test("a good night pings and publishes; every bad night sends one alert and nothing else", async () => {
    let apiDown = false;
    api.route("/v1/orders", () => (apiDown ? json({ error: "maintenance" }, { status: 400 }) : json([{ id: 1 }, { id: 2 }, { id: 3 }])));

    const { project } = await initProject("shop");
    const config = JSON.parse(project.read("croft.json")) as Record<string, unknown>;
    project.write("croft.json", JSON.stringify({
      ...config,
      notify: { webhookSecret: "ALERT_URL", webhookFormat: "text", pingSecret: "PING_URL" },
      after: { command: ["bun", "scripts/publish.ts"], secrets: ["PUBLISH_TOKEN"] },
      jobs: { nightly: {} },
    }, null, 2));
    project.write("assets/orders.ts", orders(api.url));
    project.write("scripts/publish.ts", PUBLISH);
    const base = `http://127.0.0.1:${hook.port}`;
    project.secret("SHOP_KEY", KEY);
    project.secret("PUBLISH_TOKEN", "pub_token_0123456789");
    project.secret("ALERT_URL", `${base}/alerts/topic-secret-part`);
    project.secret("PING_URL", `${base}/ping/check-secret-part`);
    const night = () => project.json(["run", "--unattended", "--job", "nightly"]);
    const sent = () => posts.splice(0);
    const hidden = (text: string) => {
      for (const word of [KEY, "pub_token_0123456789", "secret-part"]) expect(text).not.toContain(word);
    };

    const good = await night();
    expect(good.code, show(good)).toBe(0);
    expect(sent()).toEqual([{ path: "/ping/check-secret-part", body: "" }]);
    expect(ndjson(join(project.root, "report.ndjson"))).toEqual([
      { run: good.json.data.runId, job: "nightly", old: "[]", token: "pub_token_0123456789", rows: [{ orders: 3 }] },
    ]);

    apiDown = true;
    const down = await night();
    expect(down.code, show(down)).toBe(1);
    const [alert, ...more] = sent();
    expect(more).toEqual([]);
    expect(alert!.path).toBe("/alerts/topic-secret-part");
    expect(alert!.body.split("\n")).toEqual(["croft: shop (nightly)", expect.stringContaining("orders failed in an unattended run: HTTP_ERROR")]);
    hidden(alert!.body + down.stdout + down.stderr);
    apiDown = false;

    project.write("registry-down", "");
    const refused = await night();
    expect(refused.code, show(refused)).toBe(1);
    const [after, ...rest] = sent();
    expect(rest).toEqual([]);
    expect(after!.body).toContain("AFTER_FAILED: the after command (bun scripts/publish.ts) exited with status 1");
    expect(after!.body).not.toContain("registry refused");
    expect(refused.stderr).toContain("registry refused the upload for [redacted:PUBLISH_TOKEN]");
    hidden(after!.body + refused.stdout + refused.stderr);
    project.remove("registry-down");
    expect(ndjson(join(project.root, "report.ndjson"))).toHaveLength(1);

    project.edit(".env", `SHOP_KEY=${KEY}`, "SHOP_KEY=");
    const noKey = await night();
    expect(noKey.code, show(noKey)).toBe(2);
    const [missing, ...others] = sent();
    expect(others).toEqual([]);
    expect(missing!.body).toContain("SECRET_MISSING");
    hidden(missing!.body + noKey.stdout + noKey.stderr);
  });
});
