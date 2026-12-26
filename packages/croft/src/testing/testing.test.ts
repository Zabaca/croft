import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { Agent, request } from "node:http";
import { join } from "node:path";
import { testDir } from "../core/temp-testkit.ts";
import { cleanupProjects, cli, makeProject, writeFiles } from "../run/testkit.ts";
import { build, type TestRequest } from "./index.ts";
import { maySetSecrets } from "./code.ts";
import { newRequests, withRequests } from "./sandbox.ts";

afterAll(cleanupProjects);

// The test ran nothing of the project's: no warehouse, no .croft.
const untouched = (root: string) => {
  expect(existsSync(join(root, "warehouse.duckdb"))).toBe(false);
  expect(existsSync(join(root, ".croft"))).toBe(false);
};

const ORDERS = `import { ingest } from "@zabaca/croft";
export default ingest({
  key: "id",
  columns: { id: "BIGINT", customer: "VARCHAR", amount: "DECIMAL(10,2)", placed_at: "TIMESTAMPTZ", note: "VARCHAR" },
  secrets: ["SHOP_TOKEN"],
  incremental: "placed_at",
  async *rows({ since, http, secret, log }) {
    log("since " + (since ?? "the start"));
    let url = "https://shop.invalid/orders";
    for (;;) {
      const res = await http.get(url, { query: { since }, headers: { authorization: "Bearer " + secret("SHOP_TOKEN") } });
      yield res.json();
      if (!res.next) break;
      url = res.next;
    }
  },
});
`;
const DAILY = `-- description: revenue by day, in the project's time zone
-- key: day
-- check: revenue >= 0
-- warn: orders < 100
SELECT placed_at::DATE AS day, count(*) AS orders, sum(amount) AS revenue
FROM orders
GROUP BY day
ORDER BY day
`;
const TOP = `-- check: min_rows(1)
SELECT day, revenue FROM daily_revenue WHERE revenue > 10 ORDER BY day
`;

const shop = (extra: Record<string, string> = {}) => makeProject({
  "assets/orders.ts": ORDERS, "assets/daily_revenue.sql": DAILY, "assets/top_days.sql": TOP, ...extra,
});

const ORDER = (id: number, amount: number, placed_at: string) => ({ id, customer: "ada", amount, placed_at });

describe("SQL assets over made-up rows", () => {
  test("builds the named asset and the ones between, in the project's time zone, with its checks", async () => {
    const root = shop();
    const built = await build("top_days", {
      root,
      given: { orders: [ORDER(1, 20, "2026-01-02T03:00:00Z"), ORDER(2, 5, "2026-01-02T20:00:00Z")] },
    });
    // 03:00Z on the 2nd is the 1st in America/Los_Angeles.
    expect(built.rows("daily_revenue")).toEqual([
      { day: "2026-01-01", orders: 1, revenue: "20.00" },
      { day: "2026-01-02", orders: 1, revenue: "5.00" },
    ]);
    expect(built.rows<{ day: string }>("top_days").map((r) => r.day)).toEqual(["2026-01-01"]);
    expect(built.checks("daily_revenue").map((c) => [c.check, c.ok, c.blocking])).toEqual([
      ["unique(day)", true, true], ["not_null(day)", true, true], ["revenue >= 0", true, true], ["orders < 100", true, false],
    ]);
    expect(built.checks("top_days")).toEqual([{ check: "min_rows(1)", ok: true, blocking: true }]);
    untouched(root);
  });

  test("types come from the declared columns, and a column no row carries is not there, as in a run", async () => {
    const built = await build("daily_revenue", { root: shop(), given: { orders: [ORDER(1, 20, "2026-01-02T12:00:00Z")] } });
    expect(built.columns("orders").map((c) => [c.name, c.type, c.from])).toEqual([
      ["id", "BIGINT", "declared"], ["customer", "VARCHAR", "declared"], ["amount", "DECIMAL(10,2)", "declared"],
      ["placed_at", "TIMESTAMPTZ", "declared"],
    ]);
    expect(built.rows("orders")).toEqual([{ id: 1, customer: "ada", amount: "20.00", placed_at: "2026-01-02T04:00:00-08:00" }]);
  });

  test("a declared column is there when a row carries it as null, when columns names it, or when there is no row", async () => {
    const root = shop({ "assets/notes.sql": "SELECT id, note FROM orders\n" });
    const order = ORDER(1, 20, "2026-01-02T12:00:00Z");
    const build_ = (orders: object[] | { rows: object[]; columns: Record<string, string> }) => build("notes", { root, given: { orders: orders as object[] } });
    await expect(build_([order])).rejects.toThrow(/UNKNOWN_COLUMN.*note/);
    expect((await build_([{ ...order, note: null }])).rows("notes")).toEqual([{ id: 1, note: null }]);
    expect((await build_({ rows: [order], columns: { note: "VARCHAR" } })).rows("notes")).toEqual([{ id: 1, note: null }]);
    expect((await build_([])).rows("notes")).toEqual([]);
  });

  test("a field the asset does not declare is kept, with its type inferred; a given type wins over inference", async () => {
    const root = shop();
    const row = { ...ORDER(1, 20, "2026-01-02T12:00:00Z"), coupon: "X", weight: null };
    const built = await build("daily_revenue", { root, given: { orders: { rows: [row], columns: { weight: "DOUBLE" } } } });
    const types = Object.fromEntries(built.columns("orders").map((c) => [c.name, [c.type, c.from]]));
    expect(types.coupon).toEqual(["VARCHAR", "inferred"]);
    expect(types.weight).toEqual(["DOUBLE", "given"]);
    await expect(build("daily_revenue", { root, given: { orders: [row] } })).rejects.toThrow(/weight is NULL in every row/);
    await expect(build("daily_revenue", { root, given: { orders: { rows: [row], columns: { weight: "DOUBLE", amount: "DOUBLE" } } } }))
      .rejects.toThrow(/amount is DECIMAL\(10,2\) by assets\/orders\.ts, not DOUBLE/);
  });

  test("a failing check is reported with its sample, and keeps what reads the asset from being built", async () => {
    const built = await build("top_days", { root: shop(), given: { orders: [ORDER(1, -3, "2026-01-02T12:00:00Z")] } });
    const failed = built.checks("daily_revenue").find((c) => !c.ok)!;
    expect(failed).toMatchObject({ check: "revenue >= 0", blocking: true, failing: 1 });
    expect(failed.sample?.[0]).toMatchObject({ day: "2026-01-02" });
    expect(built.rows<{ revenue: string }>("daily_revenue")[0]!.revenue).toBe("-3.00");
    expect(() => built.rows("top_days")).toThrow(/top_days was not built: daily_revenue failed a check/);
    expect(() => built.checks("top_days")).toThrow(/was not built/);
  });

  test("a failing warning is reported and keeps nothing back", async () => {
    const root = shop({ "assets/small.sql": "-- warn: revenue < 10\nSELECT day, revenue FROM daily_revenue\n" });
    const built = await build("small", { root, given: { orders: [ORDER(1, 20, "2026-01-02T12:00:00Z")] } });
    expect(built.checks("small")).toMatchObject([{ check: "revenue < 10", ok: false, blocking: false, failing: 1 }]);
    expect(built.rows("small")).toHaveLength(1);
  });

  test("no rows: the declared columns still make the table, and min_rows fails", async () => {
    const built = await build("top_days", { root: shop(), given: { orders: [] } });
    expect(built.rows("daily_revenue")).toEqual([]);
    expect(built.checks("top_days")).toEqual([{ check: "min_rows(1)", ok: false, blocking: true, failing: 1 }]);
  });

  test("SQL that fails in a run fails here: a column that is not there", async () => {
    const root = shop({ "assets/bad.sql": "SELECT custmer FROM orders\n" });
    await expect(build("bad", { root, given: { orders: [ORDER(1, 1, "2026-01-02T12:00:00Z")] } }))
      .rejects.toThrow(/UNKNOWN_COLUMN.*custmer/s);
  });

  test("an ingest that is read and not given stops the build, naming it", async () => {
    await expect(build("top_days", { root: shop() })).rejects.toThrow(/orders is an ingest the build reads and was not given/);
    await expect(build("top_dayz", { root: shop() })).rejects.toThrow(/did you mean top_days/);
  });

  test("a given SQL asset is typed by its SELECT over the declared columns, and refuses a column it has not", async () => {
    const root = shop();
    const built = await build("top_days", { root, given: { daily_revenue: [{ day: "2026-01-01", revenue: 50 }] } });
    expect(built.rows("top_days")).toEqual([{ day: "2026-01-01", revenue: "50.00" }]);
    expect(built.columns("daily_revenue").map((c) => [c.name, c.from])).toContainEqual(["day", "declared"]);
    await expect(build("top_days", { root, given: { daily_revenue: [{ day: "2026-01-01", revenu: 50 }] } }))
      .rejects.toThrow(/has no column revenu; its SELECT gives day, orders, revenue/);
  });
});

describe("code over a stubbed http, secrets, since and clock", () => {
  test("an ingest runs its own rows(), paginating over the stub, and its readers are built from them", async () => {
    const seen: TestRequest[] = [];
    const root = shop();
    writeFileSync(join(root, ".env"), "SHOP_TOKEN=the-real-one\n");
    const built = await build(["orders", "daily_revenue"], {
      root,
      secrets: { SHOP_TOKEN: "test-token" },
      since: { orders: "2026-01-01T00:00:00Z" },
      http: (request) => {
        seen.push(request);
        if (request.url.includes("page=2")) return [ORDER(2, 7, "2026-01-03T12:00:00Z")];
        return new Response(JSON.stringify([ORDER(1, 3, "2026-01-02T12:00:00Z")]), { headers: { link: '<https://shop.invalid/orders?page=2>; rel="next"' } });
      },
    });
    expect(seen.map((r) => [r.method, r.url, r.headers.get("authorization")])).toEqual([
      ["GET", "https://shop.invalid/orders?since=2026-01-01T00%3A00%3A00Z", "Bearer test-token"],
      ["GET", "https://shop.invalid/orders?page=2&since=2026-01-01T00%3A00%3A00Z", "Bearer test-token"],
    ]);
    expect(built.rows<{ id: number }>("orders").map((r) => r.id)).toEqual([1, 2]);
    expect(built.rows("daily_revenue")).toHaveLength(2);
    expect(built.log("orders")).toContain("since 2026-01-01T00:00:00Z");
    untouched(root);
  });

  test("a request the test did not stub fails, naming it, and is not sent", async () => {
    let reached = 0;
    const server = Bun.serve({ port: 0, fetch: () => (reached++, Response.json([])) });
    try {
      const url = `http://localhost:${server.port}/x`;
      const root = makeProject({
        "assets/a.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ async *rows({ http }) { yield (await http.get("${url}")).json(); } });\n`,
        // Plain fetch, and an error the code swallows.
        "assets/b.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ async *rows() { try { await fetch("${url}", { method: "POST", body: "hi" }); } catch {} yield [{ id: 1 }]; } });\n`,
      });
      await expect(build("a", { root })).rejects.toThrow(/HTTP_ERROR: a made a request the test did not stub: GET http:\/\/localhost/);
      await expect(build("a", { root, http: () => undefined })).rejects.toThrow(/did not stub/);
      await expect(build("b", { root })).rejects.toThrow(/b made a request the test did not stub: POST/);
      expect(reached).toBe(0);
    } finally {
      server.stop(true);
    }
  });

  test("a refused request leaves an agent that other code shares as it was", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const ask = (path: string) => new Promise<string>((done) => {
      const r = request({ host: "127.0.0.1", port: server.port, path, agent }, (res) => { res.resume(); res.on("end", () => done("answered")); });
      r.on("error", (e) => done(e.message));
      r.end();
    });
    try {
      expect(await ask("/before")).toBe("answered");
      await expect(withRequests(newRequests(), async () => ask("/inside"))).rejects.toThrow(/GET http:\/\/127.0.0.1\/inside \(node:http\)\. Nothing was sent/);
      // A wedged agent never answers: the test's own time limit is what catches it.
      expect(await ask("/after")).toBe("answered");
    } finally {
      agent.destroy();
      server.stop(true);
    }
  });

  test("no way of sending with node:http gets a byte to a server", async () => {
    const arrived: string[] = [];
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: (s, d) => { arrived.push(d.toString()); s.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"); } } });
    const ways = {
      write: `r().write("key")`, end: `r().end("key")`, flushHeaders: `r().flushHeaders()`, "write, then end": `const x = r(); x.write("key"); x.end()`,
      corked: `const x = r(); x.cork(); x.write("key"); x.uncork()`, "the prototype's write": `http.ClientRequest.prototype.write.call(r(), "key")`,
      // pipe calls end() from an event of its own once the source is done, where nothing can catch the refusal: only
      // what it writes, which is what would send, is looked at here.
      piped: `const x = r(); x.end = () => x; Readable.from(["key"]).pipe(x)`, "made directly": `const x = new http.ClientRequest(url); x.on("error", () => {}); x.write("key")`,
      https: `const x = https.request(url.replace("http:", "https:")); x.on("error", () => {}); x.write("key")`,
      // Bun 1.3.14 puts a request's own methods over a subclass's too, so the subclass's are never what is called.
      "a subclass that overrides write": `class Mine extends http.ClientRequest { write(chunk: any) { return super.write(chunk); } }; const x = new Mine(url); x.on("error", () => {}); x.write("key")`,
      "a subclass that overrides all three": `class Mine extends http.ClientRequest { write() { return true; } end() { return this; } flushHeaders() {} }; const x = new Mine(url); x.on("error", () => {}); x.write("key"); x.flushHeaders(); x.end()`,
      "the rest": `const x = r(); x.setNoDelay(); x.setSocketKeepAlive(); x.on("response", () => {}); x.on("socket", () => {}); x.abort(); x.destroy()`,
    };
    try {
      const root = makeProject(Object.fromEntries(Object.values(ways).map((body, i) => [`assets/w${i}.ts`, `import { ingest } from "@zabaca/croft";
import * as http from "node:http";
import * as https from "node:https";
import { Readable } from "node:stream";
const url = "http://127.0.0.1:${server.port}/w${i}";
const r = () => { const x = http.request(url, { method: "POST", headers: { authorization: "key" } }); x.on("error", () => {}); return x; };
export default ingest({ async *rows() {
  try { ${body}; } catch {}
  // What a pipe writes, it writes a few turns on.
  for (let turn = 0; turn < 3; turn++) await new Promise((next) => setImmediate(next));
  yield [{ id: 1 }];
} });
`])));
      for (const [i, way] of Object.keys(ways).entries()) {
        const built = await build(`w${i}`, { root }).then(() => "built", (e) => String(e.message));
        // Every way that sends is refused and said to be; the last only sets options and drops the request.
        if (way !== "the rest") expect([way, built]).toEqual([way, expect.stringMatching(/made a request a test cannot answer/)]);
      }
      // One request of the test's own, awaited: had a build's been sent, it would have arrived before the answer to this.
      expect((await fetch(`http://127.0.0.1:${server.port}/own`)).status).toBe(200);
      expect(arrived.map((a) => a.split("\r\n")[0])).toEqual(["GET /own HTTP/1.1"]);
    } finally {
      server.stop(true);
    }
  });

  test("node:http and raw sockets are refused, and nothing is sent", async () => {
    let reached = 0;
    const closed = Promise.withResolvers<void>();
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open: (s) => { reached++; s.end(); }, data: () => {} } });
    try {
      const asset = (body: string) => `import { ingest } from "@zabaca/croft";
import { get, request } from "node:http";
import { connect } from "node:net";
export default ingest({ async *rows() {
  ${body}
  yield [{ id: 1 }];
} });
`;
      const root = makeProject({
        "assets/a.ts": asset(`try { get("http://127.0.0.1:${server.port}/a"); } catch {}`),
        "assets/b.ts": asset(`const r = request({ host: "127.0.0.1", port: ${server.port}, path: "/b", method: "POST" }); r.on("error", () => {}); r.end("x");`),
        "assets/c.ts": asset(`connect(${server.port}, "127.0.0.1").on("error", () => {});`),
      });
      await expect(build("a", { root, http: () => [] })).rejects.toThrow(/a made a request a test cannot answer, GET http:\/\/127.0.0.1\/a \(node:http\)/);
      await expect(build("b", { root })).rejects.toThrow(/POST http:\/\/127.0.0.1\/b/);
      await expect(build("c", { root })).rejects.toThrow(/TCP 127.0.0.1:/);
      // One connection of the test's own, awaited: had a build's request been sent, it would be counted before it.
      const own = await Bun.connect({ hostname: "127.0.0.1", port: server.port, socket: { data: () => {}, close: () => closed.resolve() } });
      await closed.promise;
      own.end();
      expect(reached).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("outside a build, a request goes out and the clock is the real one again", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("real") });
    try {
      const date = globalThis.Date;
      const root = makeProject({ "assets/a.sql": "SELECT 1 AS one\n" });
      await build("a", { root, now: "2020-01-01T00:00:00Z" });
      expect(globalThis.Date).toBe(date);
      expect(await (await fetch(`http://127.0.0.1:${server.port}/`)).text()).toBe("real");
    } finally {
      server.stop(true);
    }
  });

  test("a build that has ended sends nothing, from workers still paging or a timer still to fire", async () => {
    let reached = 0;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => (reached++, Response.json([])) });
    const g = globalThis as { workers?: Promise<unknown>; late?: Promise<unknown> };
    try {
      const url = `http://127.0.0.1:${server.port}`;
      const root = makeProject({
        // Page 2 of the first worker is a 404: the build fails while the other two go on.
        "assets/paged.ts": `import { ingest } from "@zabaca/croft";
export default ingest({ async *rows({ http }) {
  const out: unknown[] = [];
  const worker = async (name: string) => {
    for (let page = 1; page <= 6; page++) {
      try {
        await http.get("${url}/" + name + "?page=" + page);
        await fetch("${url}/direct/" + name + "?page=" + page);
      } catch (e) {
        if (name === "a") throw e;
      }
    }
  };
  const all = [worker("a"), worker("b"), worker("c")];
  (globalThis as any).workers = Promise.allSettled(all);
  await Promise.all(all);
  yield out;
} });
`,
        "assets/late.ts": `import { ingest } from "@zabaca/croft";
export default ingest({ async *rows() {
  (globalThis as any).late = new Promise((done) => setTimeout(() => fetch("${url}/late").then(() => done("sent"), (e) => done(e.message)), 1000));
  yield [{ id: 1 }];
} });
`,
      });
      await expect(build("paged", { root, http: (r) => (r.url.includes("/a?page=2") ? new Response("gone", { status: 404 }) : []) })).rejects.toThrow(/404/);
      await g.workers;
      await build("late", { root });
      expect(await g.late).toMatch(/the test build that made this request has ended/);
      expect(reached).toBe(0);
    } finally {
      server.stop(true);
      delete g.workers;
      delete g.late;
    }
  });

  test("what a stub throws is what the build rejects with", async () => {
    const root = makeProject({
      "assets/a.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ async *rows({ http }) { yield (await http.get("https://api.invalid/a")).json(); } });\n`,
    });
    await expect(build("a", { root, http: () => { throw new Error("the stub's own assertion"); } })).rejects.toThrow("the stub's own assertion");
  });

  test("an error status of the stub is the run's HTTP error", async () => {
    const root = makeProject({
      "assets/a.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ async *rows({ http }) { yield (await http.get("https://api.invalid/a")).json(); } });\n`,
    });
    await expect(build("a", { root, http: () => new Response("no", { status: 404 }) })).rejects.toThrow(/404/);
  });

  test("now is the time of the asset's code, in every page, and of _loaded_at, and of nothing else", async () => {
    const root = makeProject({
      "assets/a.ts": `import { ingest } from "@zabaca/croft";
export default ingest({ async *rows() {
  for (const id of [1, 2]) { await new Promise(setImmediate); yield [{ id, at: new Date().toISOString(), ms: Date.now() }]; }
} });
`,
      "assets/b.sql": "SELECT id, _loaded_at AS loaded FROM a ORDER BY id\n",
    }, { timezone: "UTC" });
    const [frozen, live] = await Promise.all([
      build(["a", "b"], { root, now: "2020-05-01T00:00:00Z" }),
      build("a", { root }),
    ]);
    const at = Date.parse("2020-05-01T00:00:00Z");
    expect(frozen.rows<{ ms: number }>("a").map((r) => r.ms)).toEqual([at, at]);
    expect(frozen.rows<{ at: string }>("a")[1]!.at).toStartWith("2020-05-01T00:00:00");
    expect(frozen.rows<{ loaded: string }>("b")[0]!.loaded).toStartWith("2020-05-01T00:00:00");
    expect(live.rows<{ ms: number }>("a")[0]!.ms).toBeGreaterThan(Date.parse("2026-01-01"));
    expect(new Date().getFullYear()).toBeGreaterThan(2025);
  });

  test("a TypeScript transform runs its own rows() over made-up inputs", async () => {
    const root = shop({
      "assets/labels.ts": `import { transform } from "@zabaca/croft";
export default transform({
  inputs: ["daily_revenue"], key: "day",
  async *rows({ rows, http }) {
    for await (const d of rows("daily_revenue")) {
      const res = await http.post("https://labels.invalid/label", { day: d.day });
      yield [{ day: d.day, label: res.json<{ label: string }>().label }];
    }
  },
});
`,
    });
    const bodies: unknown[] = [];
    const built = await build("labels", {
      root,
      given: { daily_revenue: [{ day: "2026-01-01", orders: 1, revenue: 2 }] },
      http: (r) => (bodies.push(JSON.parse(r.body!)), { label: "quiet" }),
    });
    expect(bodies).toEqual([{ day: "2026-01-01" }]);
    expect(built.rows("labels")).toEqual([{ day: "2026-01-01", label: "quiet" }]);
  });

  test("a file ingest is given its rows, with _file where the SQL reads it", async () => {
    const root = makeProject({
      "assets/sales.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ file: "files/sales-*.csv", columns: { total: "BIGINT" } });\n`,
      "assets/by_file.sql": "SELECT _file, sum(total)::BIGINT AS total FROM sales GROUP BY _file ORDER BY _file\n",
    });
    const built = await build("by_file", { root, given: { sales: [{ total: 1, _file: "files/sales-1.csv" }, { total: 2, _file: "files/sales-2.csv" }] } });
    expect(built.rows("by_file")).toEqual([{ _file: "files/sales-1.csv", total: 1 }, { _file: "files/sales-2.csv", total: 2 }].map(({ total }) => ({ total })));
  });
});

describe("no real key", () => {
  const KEYS = `import { ingest } from "@zabaca/croft";
import { seen } from "../lib/env.ts";
export default ingest({ secrets: ["CROFT_KIT_DECLARED"], async *rows({ secret }) {
  yield [{ id: 1, ...seen() }];
} });
`;
  const ENV_LIB = `const atTop = process.env.CROFT_KIT_FILE;
export const seen = () => ({
  at_top: atTop ?? "none",
  declared: process.env.CROFT_KIT_DECLARED ?? "none",
  file: Bun.env.CROFT_KIT_FILE ?? "none",
  meta: import.meta.env.CROFT_KIT_FILE ?? "none",
});
`;
  /** As `bun test` leaves a project with a .env: its values in process.env. CROFT_KIT_DECLARED comes from the shell. */
  const withEnv = async (work: (root: string) => Promise<void>) => {
    const root = makeProject({ "assets/keys.ts": KEYS, "lib/env.ts": ENV_LIB, ".env": "CROFT_KIT_FILE=real-from-file\n" });
    process.env.CROFT_KIT_FILE = "real-from-file";
    process.env.CROFT_KIT_DECLARED = "real-from-shell";
    try {
      await work(root);
    } finally {
      delete process.env.CROFT_KIT_FILE;
      delete process.env.CROFT_KIT_DECLARED;
    }
  };

  test("an asset sees neither a declared secret nor a .env value, only what the test passes", async () => {
    await withEnv(async (root) => {
      // The test's own code has read the module, real key and all: the build's copy is another one.
      const mine = await import(join(root, "lib/env.ts")) as { seen(): Record<string, string> };
      expect(mine.seen().file).toBe("real-from-file");
      const none = await build("keys", { root });
      expect(none.rows("keys")).toEqual([{ id: 1, at_top: "none", declared: "none", file: "none", meta: "none" }]);
      const [a, b] = await Promise.all(["a", "b"].map((k) => build("keys", { root, secrets: { CROFT_KIT_DECLARED: `d-${k}`, CROFT_KIT_FILE: `f-${k}` } })));
      expect(a!.rows("keys")).toEqual([{ id: 1, at_top: "f-a", declared: "d-a", file: "f-a", meta: "f-a" }]);
      expect(b!.rows("keys")).toEqual([{ id: 1, at_top: "f-b", declared: "d-b", file: "f-b", meta: "f-b" }]);
      // Outside a build the real ones are there, as they were.
      expect([process.env.CROFT_KIT_FILE, process.env.CROFT_KIT_DECLARED]).toEqual(["real-from-file", "real-from-shell"]);
    });
  });

  test("what is read or asked for as a module is imported is the build's too, a dynamic import included", async () => {
    let reached = 0;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => (reached++, Response.json([])) });
    const asked: string[] = [];
    try {
      await withEnv(async (root) => {
        writeFiles(root, {
          "lib/later.ts": `export const key = process.env.CROFT_KIT_FILE ?? "none";\n`,
          "assets/early.ts": `import { ingest } from "@zabaca/croft";
const at_top = process.env.CROFT_KIT_FILE ?? "none";
void fetch("http://127.0.0.1:${server.port}/top").catch(() => {});
export default ingest({ async *rows() {
  const { key } = await import("../lib/later.ts");
  yield [{ id: 1, at_top, later: key }];
} });
`,
        });
        const http = (r: TestRequest) => (asked.push(r.url), []);
        const built = await build("early", { root, http, secrets: { CROFT_KIT_FILE: "test" } });
        expect(built.rows("early")).toEqual([{ id: 1, at_top: "test", later: "test" }]);
        expect(asked).toEqual([`http://127.0.0.1:${server.port}/top`]);
        expect(reached).toBe(0);
      });
    } finally {
      server.stop(true);
    }
  });

  test("builds side by side: a file reached with await import() while another build runs never has a real key", async () => {
    const g = globalThis as { started?: () => void; go?: Promise<void> };
    let go!: () => void;
    g.go = new Promise<void>((done) => (go = done));
    const started = new Promise<void>((done) => (g.started = done));
    try {
      await withEnv(async (root) => {
        writeFiles(root, {
          "lib/later.ts": `export const key = process.env.CROFT_KIT_FILE ?? "none";\n`,
          "assets/slow.ts": `import { ingest } from "@zabaca/croft";
export default ingest({ async *rows() {
  (globalThis as any).started();
  await (globalThis as any).go;
  const { key } = await import("../lib/later.ts");
  yield [{ id: 1, key }];
} });
`,
        });
        const slow = build("slow", { root });
        await started;
        await build("keys", { root });
        go();
        expect((await slow).rows("slow")).toEqual([{ id: 1, key: "none" }]);
      });
    } finally {
      delete g.started;
      delete g.go;
    }
  });

  test("a file of the project with a top-level await is never imported: a build that needs it says so, others go on", async () => {
    const g = globalThis as { ran?: string[] };
    g.ran = [];
    const ingest = (body: string, above = "") => `import { ingest } from "@zabaca/croft";\n${above}export default ingest({ async *rows() { ${body} } });\n`;
    const root = makeProject({
      "lib/waits.ts": `(globalThis as any).ran.push("lib");\nawait Promise.resolve();\nexport const id = 1;\n`,
      "assets/waits.ts": ingest("yield [{ id: 1 }];", `(globalThis as any).ran.push("asset");\nawait Promise.resolve();\n`),
      "assets/uses.ts": ingest("yield [{ id }];", `import { id } from "../lib/waits.ts";\n`),
      "assets/later.ts": ingest(`yield [{ id: (await import("../lib/waits.ts")).id }];`),
      "assets/fine.ts": ingest("yield [{ id: await Promise.resolve(2) }];"),
      "assets/reads.sql": "SELECT id FROM uses\n",
      "assets/plain.sql": "SELECT 1 AS n\n",
    });
    try {
      const built = await build(["fine", "plain"], { root });
      expect([built.rows("fine"), built.rows("plain")]).toEqual([[{ id: 2 }], [{ n: 1 }]]);
      const refusal = (target: string, given?: Record<string, object[]>) => build(target, { root, ...(given ? { given } : {}) })
        .then(() => "built", (e: Error & { problem: { message: string; hint: string } }) => `${e.problem.message} | ${e.problem.hint}`);
      expect(await refusal("waits")).toStartWith("assets/waits.ts cannot be built in a test: assets/waits.ts has a top-level await");
      for (const asset of ["uses", "later"]) expect(await refusal(asset)).toStartWith(`assets/${asset}.ts cannot be built in a test: lib/waits.ts has a top-level await`);
      expect(await refusal("reads", { uses: [{ id: 3 }] })).toContain("lib/waits.ts has a top-level await");
      expect(await refusal("waits")).toContain("inside rows()");
      expect(g.ran).toEqual([]);
    } finally {
      delete g.ran;
    }
  });

  test("code that checks a key's form as it loads builds with a key that passes, checks and inputs and all", async () => {
    const root = makeProject({
      "lib/client.ts": `const key = process.env.CROFT_KIT_KEY ?? "";\nif (!key.startsWith("sk_")) throw new Error("CROFT_KIT_KEY must start with sk_");\nexport const mine = key;\n`,
      "assets/orders.ts": `import { ingest } from "@zabaca/croft";
import { mine } from "../lib/client.ts";
export default ingest({ key: "id", secrets: ["CROFT_KIT_KEY"], checks: ["id > 0"], async *rows() { yield [{ id: 1, key: mine }]; } });
`,
      "assets/tagged.ts": `import { transform } from "@zabaca/croft";
import { mine } from "../lib/client.ts";
export default transform({ inputs: ["orders"], checks: ["id > 0"], async *rows({ rows }) { for await (const r of rows("orders")) yield { id: r.id, by: mine }; } });
`,
      "assets/report.sql": "SELECT count(*)::INTEGER AS n FROM tagged\n",
    });
    const secrets = { CROFT_KIT_KEY: "sk_test" };
    const own = await build("orders", { root, secrets });
    expect(own.rows("orders")).toEqual([{ id: 1, key: "sk_test" }]);
    expect(own.checks("orders").map((c) => c.check)).toContain("id > 0");
    // `tagged` is found to read `orders` only once it has loaded.
    const over = await build("report", { root, secrets, given: { orders: [{ id: -1 }] } });
    expect(over.checks("orders").map((c) => [c.check, c.ok])).toContainEqual(["id > 0", false]);
    const good = await build("report", { root, secrets, given: { orders: [{ id: 2 }] } });
    expect([good.rows("tagged"), good.rows("report")]).toEqual([[{ id: 2, by: "sk_test" }], [{ n: 1 }]]);
    expect(good.checks("tagged").map((c) => [c.check, c.ok])).toContainEqual(["id > 0", true]);
    for (const given of [undefined, { orders: [{ id: 1 }] }]) {
      await expect(build(given ? "report" : "orders", { root, secrets: { CROFT_KIT_KEY: "nope" }, ...(given ? { given } : {}) })).rejects.toThrow("CROFT_KIT_KEY must start with sk_");
    }
    await expect(build("orders", { root })).rejects.toThrow("must start with sk_");
  });

  test("planned again, a given asset is run again too: its checks are not what the last build's keys made them", async () => {
    const root = makeProject({
      "assets/limited.ts": `import { ingest } from "@zabaca/croft";
const limit = /^\\d+$/.test(process.env.CROFT_KIT_LIMIT ?? "") ? process.env.CROFT_KIT_LIMIT : "100";
export default ingest({ secrets: ["CROFT_KIT_LIMIT"], checks: [\`n <= \${limit}\`], async *rows() { yield [{ n: 1 }]; } });
`,
      "assets/strict.ts": `import { transform } from "@zabaca/croft";
if (!(process.env.CROFT_KIT_KEY ?? "").startsWith("sk_")) throw new Error("CROFT_KIT_KEY must start with sk_");
export default transform({ inputs: ["limited"], secrets: ["CROFT_KIT_KEY"], async *rows({ rows }) { for await (const r of rows("limited")) yield r; } });
`,
    });
    const first = await build("limited", { root, secrets: { CROFT_KIT_LIMIT: "12345" }, http: () => [] });
    expect(first.rows("limited")).toEqual([{ n: 1 }]);
    const next = await build("strict", { root, secrets: { CROFT_KIT_KEY: "sk_test" }, given: { limited: [{ n: 500 }] } });
    expect(next.checks("limited").map((c) => [c.check, c.ok])).toEqual([["n <= 100", false]]);
  });

  test("a name that was not set reads as not set after a build hid it", async () => {
    const root = makeProject({ "assets/a.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ secrets: ["CROFT_KIT_UNSET"], async *rows() { yield [{ id: 1, set: "CROFT_KIT_UNSET" in process.env }]; } });\n` });
    const built = await build("a", { root, secrets: { CROFT_KIT_UNSET: "test" } });
    expect(built.rows("a")).toEqual([{ id: 1, set: true }]);
    expect("CROFT_KIT_UNSET" in process.env).toBe(false);
    try {
      process.env.CROFT_KIT_UNSET = "mine";
      expect(process.env.CROFT_KIT_UNSET).toBe("mine");
      await build("a", { root, secrets: { CROFT_KIT_UNSET: "test" } });
      expect(process.env.CROFT_KIT_UNSET).toBe("mine");
    } finally {
      delete process.env.CROFT_KIT_UNSET;
    }
  });

  test("a package with its own way to the network is refused before anything runs", async () => {
    let reached = 0;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => (reached++, Response.json([])) });
    try {
      for (const name of ["node-fetch", "undici"]) {
        const root = makeProject({
          "lib/api.ts": `import * as client from "${name}";\nexport const get = () => ((client as any).default ?? (client as any).fetch)("http://127.0.0.1:${server.port}/").then((r: any) => r.json());\n`,
          "assets/a.ts": `import { ingest } from "@zabaca/croft";\nimport { get } from "../lib/api.ts";\nexport default ingest({ async *rows() { yield await get(); } });\n`,
        });
        await expect(build("a", { root, http: () => [] })).rejects.toThrow(new RegExp(`a imports ${name} \\(in lib/api.ts\\)`));
      }
      expect(reached).toBe(0);
    } finally {
      server.stop(true);
    }
  });

  test("each build imports the asset's code anew: no token is carried over, and the top level sees now", async () => {
    const root = makeProject({
      "lib/auth.ts": `let token: string | undefined;
export const started = new Date().toISOString();
export const get = async (http: any) => (token ??= (await http.get("https://api.invalid/token")).json().token);
`,
      "assets/a.ts": `import { ingest } from "@zabaca/croft";
import { get, started } from "../lib/auth.ts";
export default ingest({ async *rows({ http }) { yield [{ id: 1, token: await get(http), started }]; } });
`,
    });
    for (const [token, now] of [["first", "2026-01-02T00:00:00.000Z"], ["second", "2026-03-04T00:00:00.000Z"]] as const) {
      const built = await build("a", { root, now, http: () => ({ token }) });
      expect(built.rows<{ token: string }>("a")[0]!.token).toBe(token);
      expect(Date.parse(built.rows<{ started: string }>("a")[0]!.started)).toBe(Date.parse(now));
    }
  });
});

describe("a secret whose name is not written where it is declared", () => {
  /** Notes what its top level reads of `name` on every load, then what rows() reads. */
  const asset = (keys: string, check = "") => `import { ingest } from "@zabaca/croft";
${keys}
const saw = ((globalThis as any).kitSaw ??= []);
saw.push(process.env[KEY] ?? "none");
${check}
export default ingest({ secrets: [KEY], async *rows() { yield [{ id: 1, v: process.env[KEY] ?? "none" }]; } });
`;
  const run = async (files: Record<string, string>, secrets: Record<string, string>) => {
    const kit = globalThis as { kitSaw?: string[] };
    kit.kitSaw = [];
    // One folder down, so that a file a case keeps outside its project is in a folder of this file's.
    const built = await build("a", { root: makeProject(files, { dir: join(realpathSync(testDir("kit")), "app") }), secrets });
    return { v: (built.rows("a")[0] as Record<string, string>).v, saw: kit.kitSaw };
  };
  const withReal = async (name: string, work: () => Promise<void>) => {
    process.env[name] = "real";
    try {
      await work();
    } finally {
      delete process.env[name];
    }
  };

  test("through a constant, here or in lib/: no load reads the real one", async () => {
    await withReal("CROFT_KIT_CONST", async () => {
      for (const files of <Record<string, string>[]>[
        { "assets/a.ts": asset(`const KEY = "CROFT_KIT_CONST";`) },
        { "assets/a.ts": asset(`import { KEY } from "../lib/keys.ts";`), "lib/keys.ts": `export const KEY = 'CROFT_KIT_CONST';\n` },
      ]) {
        const { v, saw } = await run(files, { CROFT_KIT_CONST: "test" });
        expect([v, saw.includes("real")]).toEqual(["test", false]);
      }
    });
  });

  test("through a constant, by code that will not load without a key of the right form", async () => {
    await withReal("CROFT_KIT_FORM", async () => {
      const { v, saw } = await run({ "assets/a.ts": asset(`const KEY = "CROFT_KIT_FORM";`, `if (!process.env[KEY]?.startsWith("sk_")) throw new Error("no key");`) }, { CROFT_KIT_FORM: "sk_test" });
      expect([v, saw.includes("real")]).toEqual(["sk_test", false]);
    });
  });

  test("put together as the code runs: refused while the real one is set, and built when it is not", async () => {
    const files = { "assets/a.ts": asset(`const KEY = ["CROFT", "KIT", "MADE"].join("_");`) };
    await withReal("CROFT_KIT_MADE", async () => {
      await expect(run(files, { CROFT_KIT_MADE: "test" })).rejects.toThrow(/ASSET_INVALID.*a declares the secret CROFT_KIT_MADE.*secrets: \["CROFT_KIT_MADE"\]/s);
    });
    expect((await run(files, { CROFT_KIT_MADE: "test" })).v).toBe("test");
  });

  const REGION = `import { ingest } from "@zabaca/croft";
const region = process.env["CROFT_KIT_REGION"];
if (region !== "eu") throw new Error("bad region " + region);
export default ingest({ async *rows() { yield [{ id: 1, v: region }]; } });
`;
  const BY_CONSTANT = `import { ingest } from "@zabaca/croft";
const KEY = "CROFT_KIT_OTHER";
export default ingest({ secrets: [KEY], async *rows() { yield [{ id: 1 }]; } });
`;
  const value = async (root: string, secrets?: Record<string, string>) => ((await build("a", { root, ...(secrets ? { secrets } : {}) })).rows("a")[0] as Record<string, string>).v;

  test("where every secret is written as a string, an ordinary variable reads as it did, at the top of a file too", async () => {
    await withReal("CROFT_KIT_REGION", async () => {
      process.env.CROFT_KIT_REGION = "eu";
      const root = makeProject({ "assets/a.ts": REGION, "assets/c.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ secrets: ["CROFT_KIT_OTHER", "CROFT_KIT_MORE"], async *rows() { yield [{ id: 1 }]; } });\n` });
      expect(await value(root)).toBe("eu");
    });
  });

  test("a project of plain lists reads it as before when another asset does not load too, comments about secrets and all", async () => {
    await withReal("CROFT_KIT_REGION", async () => {
      process.env.CROFT_KIT_REGION = "eu";
      const root = makeProject({
        "assets/a.ts": `// The secrets, and where they are: see .env. secrets = none here.\n${REGION}export const note = "see secrets: here, and secrets = there";\n`,
        "assets/broken.ts": `import { ingest } from "@zabaca/croft";\nconst at = "CROFT_KIT_REGION";\nthrow new Error("broken " + at);\nexport default ingest({ async *rows() {} });\n`,
        // Loads only with a key of the right form, so it is planned again in the build that has one.
        "assets/keyed.ts": `import { ingest } from "@zabaca/croft";\nif (!process.env.CROFT_KIT_FORM?.startsWith("sk_")) throw new Error("no key");\nexport default ingest({ secrets: [\n  "CROFT_KIT_FORM", // the shop's\n], async *rows() { yield [{ id: 1 }]; } });\n`,
      });
      expect(await value(root)).toBe("eu");
      const both = await build(["a", "keyed"], { root, secrets: { CROFT_KIT_FORM: "sk_test" } });
      expect((both.rows("a")[0] as Record<string, string>).v).toBe("eu");
    });
  });

  test("a constant under a quoted or computed key is found too", async () => {
    await withReal("CROFT_KIT_QUOTED", async () => {
      for (const key of [`"secrets"`, `'secrets'`, `["secrets"]`]) {
        const { v, saw } = await run({ "assets/a.ts": asset(`const KEY = "CROFT_KIT_QUOTED";`).replace("secrets: [KEY]", `${key}: [KEY]`) }, { CROFT_KIT_QUOTED: "test" });
        expect([key, v, saw.includes("real")]).toEqual([key, "test", false]);
      }
    });
  });

  test("where one is not, such a variable is unset while its file loads: the error names it, and passing it works", async () => {
    await withReal("CROFT_KIT_REGION", async () => {
      process.env.CROFT_KIT_REGION = "eu";
      const root = makeProject({ "assets/a.ts": REGION, "assets/c.ts": BY_CONSTANT });
      await expect(value(root)).rejects.toThrow(/bad region undefined.*CROFT_KIT_REGION.*secrets: \{ CROFT_KIT_REGION/s);
      expect(await value(root, { CROFT_KIT_REGION: "eu" })).toBe("eu");
    });
  });

  test("a file that does not load changes nothing for a build that does not need it", async () => {
    await withReal("CROFT_KIT_REGION", async () => {
      process.env.CROFT_KIT_REGION = "eu";
      const root = makeProject({
        "assets/a.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ async *rows() { yield [{ id: 1, v: process.env["CROFT_KIT_REGION"] ?? "unset" }]; } });\n`,
        "assets/broken.ts": `import { ingest } from "@zabaca/croft";\nconst at = "CROFT_KIT_REGION";\nthrow new Error("broken " + at);\nexport default ingest({ async *rows() {} });\n`,
        "assets/c.ts": BY_CONSTANT,
      });
      expect(await value(root)).toBe("eu");
    });
  });

  test("a quoted key, an assignment and a getter are read as a secrets list, with a form check at the top too", async () => {
    await withReal("CROFT_KIT_KEYED", async () => {
      const form = `const KEY = "CROFT_KIT_KEYED";\nif (!process.env.CROFT_KIT_KEYED?.startsWith("sk_")) throw new Error("no key");`;
      const base = `import { ingest } from "@zabaca/croft";\n${form}\n((globalThis as any).kitSaw ??= []).push(process.env[KEY] ?? "none");\nconst rows = async function* () { yield [{ id: 1, v: process.env[KEY] ?? "none" }]; };\n`;
      const forms = {
        quoted: `export default ingest({ "secrets": ["CROFT_KIT_KEYED"], rows });`,
        "quoted, a constant": `export default ingest({ 'secrets': [KEY], rows });`,
        "assigned, strings": `const spec: any = { rows };\nspec["secrets"] = ["CROFT_KIT_KEYED"];\nexport default ingest(spec);`,
        "assigned, a constant": `const spec: any = { rows };\nspec.secrets = [KEY];\nexport default ingest(spec);`,
        "a getter": `export default ingest({ get secrets() { return [KEY]; }, rows });`,
        "a shorthand": `const secrets = [KEY];\nexport default ingest({ secrets, rows });`,
        "a key on a line of its own": `export default ingest({\n  rows,\n  secrets\n    : [KEY],\n});`,
      };
      for (const [form, body] of Object.entries(forms)) {
        const { v, saw } = await run({ "assets/a.ts": `${base}${body}\n` }, { CROFT_KIT_KEYED: "sk_test" }).catch((e) => ({ v: String(e.message).split("\n")[0]!, saw: [] as string[] }));
        expect([form, v, saw.includes("real")]).toEqual([form, "sk_test", false]);
      }
    });
  });

  // What the spec may take `secrets` from without the asset naming them: the top level of the asset's file has run
  // by the time the list is known, so the word has to be seen wherever it is.
  test("a module spread into the spec, or an object filled in: each way of naming secrets hides the real one [slow]", async () => {
    await withReal("CROFT_KIT_FORMS", async () => {
      const key = `const KEY = "CROFT_KIT_FORMS";`;
      const spread = (from: string) => `import { ingest } from "@zabaca/croft";
import * as common from "${from}";
${key}
((globalThis as any).kitSaw ??= []).push(process.env[KEY] ?? "none");
export default ingest({ ...(common as any).default ?? common, async *rows() { yield [{ id: 1, v: process.env[KEY] ?? "none" }]; } });
`;
      const filled = (body: string) => `import { ingest } from "@zabaca/croft";
${key}
((globalThis as any).kitSaw ??= []).push(process.env[KEY] ?? "none");
const spec: any = { async *rows() { yield [{ id: 1, v: process.env[KEY] ?? "none" }]; } };
${body}
export default ingest(spec);
`;
      const lib = (code: string) => ({ "assets/a.ts": spread("../lib/common.ts"), "lib/common.ts": `${key}\n${code}\n` });
      // Those whose value is a list build; the rest do not, and must still have shown the file nothing real.
      const builds: Record<string, Record<string, string>> = {
        "export const": lib(`export const secrets = [KEY];`),
        "export let": lib(`export let secrets = [KEY];`),
        "export var, typed": lib(`export var secrets: string[] = [KEY];`),
        "a second declarator": lib(`export const schedule = "every hour", secrets = [KEY];`),
        "export { secrets }": lib(`const secrets = [KEY];\nexport { secrets };`),
        "export { as }": lib(`const list = [KEY];\nexport { list as secrets };`),
        "export { as a string }": lib(`const list = [KEY];\nexport { list as "secrets" };`),
        "a destructured export": lib(`export const { secrets } = { secrets: [KEY] };`),
        "a renamed destructured export": lib(`export const { list: secrets } = { list: [KEY] };`),
        "an array destructured export": lib(`export const [secrets] = [[KEY]];`),
        "??=": { "assets/a.ts": filled(`spec.secrets ??= [KEY];`) },
        "||=": { "assets/a.ts": filled(`spec["secrets"] ||= [KEY];`) },
        "defineProperty": { "assets/a.ts": filled(`Object.defineProperty(spec, "secrets", { value: [KEY], enumerable: true });`) },
        "a plain list in a helper beside lib/": { "assets/a.ts": spread("../shared/common.ts"), "shared/common.ts": `export default { secrets: ["CROFT_KIT_FORMS"] };\n` },
        "a list in a JSON file": { "assets/a.ts": spread("../lib/common.json"), "lib/common.json": `{ "secrets": ["CROFT_KIT_FORMS"] }` },
        "pushed onto an empty list": { "assets/a.ts": filled(`Object.assign(spec, { secrets: [] });\nspec.secrets.push(KEY);`) },
        "pushed, the name in brackets": { "assets/a.ts": filled(`Object.assign(spec, { secrets: ["CROFT_KIT_FIRST"] });\nspec["secrets"].push(KEY);`) },
        "pushed only if there": { "assets/a.ts": filled(`Object.assign(spec, { secrets: [] });\nspec.secrets?.push(KEY);`) },
        "handed to push": { "assets/a.ts": filled(`Object.assign(spec, { secrets: [] });\nArray.prototype.push.call(spec.secrets, KEY);`) },
        "an element assigned": { "assets/a.ts": filled(`Object.assign(spec, { secrets: [] });\nspec.secrets[0] = KEY;`) },
        "a loop's target": { "assets/a.ts": filled(`for (spec.secrets of [[KEY]]) {}`) },
        "after a template in a template": { "assets/a.ts": filled("const sh = (a: string) => /^[\\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\\\''`)}'`;\nspec.secrets = [KEY];\nconst later = `x ${1}`;") },
        "after SQL built in a template": { "assets/a.ts": filled("const list = (a: string[]) => `(${a.map((x) => `'${x}`).join(\"', \")}')`;\nspec.secrets = [KEY];\nconst later = `x ${1}`;") },
        "after a split on a backtick": { "assets/a.ts": filled("const parts = (s: string) => `${s.split(\"`\").length} parts`;\nspec.secrets = [KEY];\nconst later = `x ${1}`;") },
        "after a quote inside a template in a template": { "assets/a.ts": filled("const td = (a: string) => `<td${a ? ` class=\"` : \"\"}${a}</td>`;\nspec.secrets = [KEY];\nconst later = `x ${1}`;") },
        "destructured into a list": { "assets/a.ts": filled(`[spec.secrets] = [[KEY]];`) },
        "destructured into an object": { "assets/a.ts": filled(`({ k: spec.secrets } = { k: [KEY] });`) },
        "parsed from text": { "assets/a.ts": filled(`Object.assign(spec, JSON.parse('{"secrets":["' + KEY + '"]}'));`) },
        "parsed from a template": { "assets/a.ts": filled("Object.assign(spec, JSON.parse(`{\"secrets\":[\"${KEY}\"]}`));") },
        "parsed from text that begins at the key": { "assets/a.ts": filled(`const open = "{";\nObject.assign(spec, JSON.parse(open + '"secrets":["' + KEY + '"]}'));`) },
        // With more of the other quotes in it than double ones, Bun prints the text with its escapes.
        "parsed from escaped text": { "assets/a.ts": filled(`const o = JSON.parse("{\\"note\\":\\"${"'".repeat(12)}${"\\`".repeat(12)}\\",\\"secrets\\":[\\"" + KEY + "\\"]}");\ndelete o.note;\nObject.assign(spec, o);`) },
        "added under another name": { "assets/a.ts": filled(`Object.assign(spec, { secrets: [] });\nconst list = spec.secrets;\nlist.push(KEY);`) },
        "a list in a file beyond an import that does not resolve": { "assets/a.ts": spread("../../shared-more/common.ts"), "../shared-more/common.ts": `export const later = () => { try { return require("./gone.ts"); } catch { return null; } };\nimport list from "./list.ts";\nexport default list;\n`, "../shared-more/list.ts": `export default { secrets: ["CROFT_KIT_FORMS"] };\n` },
        "after a regular expression with a quote": { "assets/a.ts": filled(`const bare = (s: string) => s.replace(/"/g, ""); spec.secrets = [KEY]; const q = "x y";`) },
        "a list in a file outside the project": { "assets/a.ts": spread("../../shared-forms/common.ts"), "../shared-forms/common.ts": `export default { secrets: ["CROFT_KIT_FORMS"] };\n` },
      };
      for (const [form, files] of Object.entries(builds)) {
        const { v, saw } = await run(files, { CROFT_KIT_FORMS: "test" }).catch((e) => ({ v: String(e.message).split("\n")[0]!, saw: (globalThis as { kitSaw?: string[] }).kitSaw! }));
        expect([form, v, saw.length > 0 && !saw.includes("real")]).toEqual([form, "test", true]);
      }
      const others: Record<string, string> = {
        "a function": `export function secrets() { return [KEY]; }`,
        "an async function": `export async function secrets() { return [KEY]; }`,
        "a generator": `export function* secrets() { yield KEY; }`,
        "an async generator": `export async function* secrets() { yield KEY; }`,
        "a class": `export class secrets {}`,
        "export * as": `export * as secrets from "./keys.ts";`,
        "a re-export": `export { list as secrets } from "./keys.ts";`,
        "a method": `export default { async secrets() { return [KEY]; } };`,
        "a generator method": `export default { *secrets() { yield KEY; } };`,
        "an async generator method": `export default { async *secrets() { yield KEY; } };`,
      };
      for (const [form, code] of Object.entries(others)) {
        const kit = globalThis as { kitSaw?: string[] };
        kit.kitSaw = [];
        await run({ ...lib(code), "lib/keys.ts": `export const list = ["CROFT_KIT_FORMS"];\n` }, { CROFT_KIT_FORMS: "test" }).catch(() => {});
        expect([form, kit.kitSaw.length > 0 && !kit.kitSaw.includes("real")]).toEqual([form, true]);
      }
    });
  });

  test("a number named secrets is not a list; what only reads or says the word hides, and the failure says what", async () => {
    await withReal("CROFT_KIT_REGION", async () => {
      process.env.CROFT_KIT_REGION = "eu";
      const project = (code: string) => makeProject({ "assets/a.ts": `import "../lib/common.ts";\n${REGION}`, "lib/common.ts": `${code}\n` });
      expect(await value(project(`export const count = () => { const secrets = 3; return secrets; };`))).toBe("eu");
      // Any of these can be one step of making a list, so each is taken for one.
      for (const code of [`export const read = (r: any) => r.secrets;`, `export const c = 'stored as secrets, not files';`, `export const count = () => { let secrets = 0; return secrets; };`]) {
        await expect(value(project(code))).rejects.toThrow(/CROFT_KIT_REGION \(lib\/common\.ts may set "secrets".*secrets: \{ CROFT_KIT_REGION/s);
      }
    });
  });

  // Against a blanking of strings and patterns that lost real lines after one odd quote: nothing of croft's own
  // source, with a list added to its end, may hide that list from the kit.
  test("a secrets list at the end of any of croft's own files is seen", async () => {
    const src = join(import.meta.dir, "..");
    const added = "\nconst sh = (a: string) => `'${a.replace(/'/g, `'\\\\''`)}'`;\nspec.secrets = [KEY];\nconst later = `x ${1}`;\n";
    const missed: string[] = [];
    let files = 0;
    for await (const file of new Bun.Glob("**/*.ts").scan({ cwd: src })) {
      files++;
      if (!maySetSecrets(readFileSync(join(src, file), "utf8") + added, file)) missed.push(file);
    }
    expect(missed).toEqual([]);
    expect(files).toBeGreaterThan(200);
    expect(maySetSecrets("export const a = 1;\n", "a.ts")).toBe(false);
  }, 120_000);

  test("a build that fails for a variable the kit hid says which, why, and how to pass it", async () => {
    await withReal("CROFT_KIT_REGION", async () => {
      process.env.CROFT_KIT_REGION = "eu";
      const failure = (files: Record<string, string>) => value(makeProject(files)).then(() => "built", (e: Error) => e.message);
      const LIST = { "lib/common.json": `{ "secrets": ["CROFT_KIT_REGION"] }` };
      // A list the asset only reads.
      expect(await failure({ "assets/a.ts": `import "../lib/common.json";\n${REGION}`, ...LIST }))
        .toContain(`The test kit hid CROFT_KIT_REGION (lib/common.json lists it under "secrets"), so it read as unset. If the code needs it, pass a test value: build(..., { secrets: { CROFT_KIT_REGION: "..." } })`);
      // A list that is not of plain strings, so what the code spells is hidden.
      expect(await failure({ "assets/a.ts": `import "../lib/common.ts";\n${REGION}`, "lib/common.ts": `const other = [1];\nexport const spec = { secrets: other };\n` }))
        .toContain(`CROFT_KIT_REGION (lib/common.ts may set "secrets" from something other than plain strings`);
      // Read as the asset runs, not as it loads.
      expect(await failure({
        "assets/a.ts": `import { ingest } from "@zabaca/croft";\nimport "../lib/common.json";\nexport default ingest({ async *rows() { const r = process.env["CROFT_KIT_REGION"]; if (!r) throw new Error("no region"); yield [{ id: 1, v: r }]; } });\n`,
        ...LIST,
      })).toContain("The test kit hid CROFT_KIT_REGION (lib/common.json lists it");
      // A secret the asset lists itself is no surprise.
      expect(await failure({ "assets/a.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ secrets: ["CROFT_KIT_REGION"], async *rows() { throw new Error("CROFT_KIT_REGION is wrong"); } });\n` }))
        .not.toContain("The test kit hid");
    });
  });

  test("files that start with #! build, and one that does not parse holds only the assets that import it", async () => {
    const root = makeProject({
      "package.json": `{ "type": "module", "imports": { "#tag": "./lib/tag.ts" } }`,
      "lib/tag.ts": `#!/usr/bin/env bun\nexport const tag = "one";\n`,
      "assets/named.ts": `import { ingest } from "@zabaca/croft";\nimport { tag } from "#tag";\nexport default ingest({ async *rows() { yield [{ id: 1, v: tag }]; } });\n`,
      "assets/a.ts": `#!/usr/bin/env bun\nimport { ingest } from "@zabaca/croft";\nimport { tag } from "../lib/tag.ts";\nexport default ingest({ async *rows() { yield [{ id: 1, v: tag }]; } });\n`,
      "lib/bad.ts": `export const = ;\n`,
      "assets/broken.ts": `import { ingest } from "@zabaca/croft";\nimport "../lib/bad.ts";\nexport default ingest({ async *rows() {} });\n`,
    });
    expect(await value(root)).toBe("one");
    expect((await build("named", { root })).rows("named")[0]).toMatchObject({ v: "one" });
    await expect(build("broken", { root })).rejects.toThrow(/ASSET_INVALID/);
  });

  test("a secret croft.json's own settings name is not read either", async () => {
    await withReal("CROFT_KIT_ALERT", async () => {
      const { v, saw } = await run({
        "croft.json": `{ "timezone": "UTC", "notify": { "webhookSecret": "CROFT_KIT_ALERT" } }`,
        "assets/a.ts": `import { ingest } from "@zabaca/croft";
const name = ["CROFT", "KIT", "ALERT"].join("_");
((globalThis as any).kitSaw ??= []).push(process.env[name] ?? "none");
export default ingest({ async *rows() { yield [{ id: 1, v: process.env[name] ?? "none" }]; } });
`,
      }, {});
      expect([v, saw.includes("real")]).toEqual(["none", false]);
    });
  });
});

describe("the environment around a build (a Bun that takes an accessor on process.env, and one that does not)", () => {
  /** Reads every way there is: now, after an await, and once the test opens the gate, after the build has ended. */
  const WAYS = `import { ingest } from "@zabaca/croft";
const read = () => [process.env.CROFT_KIT_WAYS, Bun.env.CROFT_KIT_WAYS, import.meta.env.CROFT_KIT_WAYS].map((v) => v ?? "none").join();
export default ingest({ secrets: ["CROFT_KIT_WAYS"], async *rows() {
  const kit = globalThis as unknown as { kitGate: Promise<void>; kitLate: Promise<string>[] };
  const now = read();
  await Promise.resolve();
  const awaited = read();
  kit.kitLate.push(kit.kitGate.then(read));
  const listed = [{ ...process.env }.CROFT_KIT_WAYS, { ...Bun.env }.CROFT_KIT_WAYS].map((v) => v ?? "none");
  process.env.CROFT_KIT_WAYS = "written-by-the-asset";
  const written = read();
  yield [{ id: 1, now, awaited, listed: listed.join(), written }];
} });
`;
  const kit = globalThis as unknown as { kitGate: Promise<void>; kitLate: Promise<string>[] };
  const three = (v: string) => [v, v, v].join();

  test("asset code reads the test's value by every way, late and side by side; the test's own code reads and writes the real one", async () => {
    const root = makeProject({ "assets/ways.ts": WAYS });
    const open = Promise.withResolvers<void>();
    kit.kitGate = open.promise;
    kit.kitLate = [];
    // The restoring write below puts another object there, which the files after this one must not be left with.
    const environment = process.env;
    process.env.CROFT_KIT_WAYS = "real";
    const real = () => [process.env.CROFT_KIT_WAYS, Bun.env.CROFT_KIT_WAYS, import.meta.env.CROFT_KIT_WAYS];
    // What a child is given: the environment listed, not asked by name.
    const child = () => Bun.spawnSync([process.execPath, "--no-env-file", "-e", "process.stdout.write(process.env.CROFT_KIT_WAYS ?? 'none')"],
      { env: { ...process.env } }).stdout.toString();
    // The object itself handed to one.
    const nodeChild = () => execFileSync(process.execPath, ["--no-env-file", "-e", "process.stdout.write(process.env.CROFT_KIT_WAYS ?? 'none')"], { env: process.env }).toString();
    try {
      // Kept from before the name was ever hidden: it is the same object, so it hides too.
      const kept = process.env;
      const built = await Promise.all(["a", "b"].map((k) => build("ways", { root, secrets: { CROFT_KIT_WAYS: `test-${k}` } })));
      for (const [i, k] of ["a", "b"].entries()) {
        const row = built[i]!.rows("ways")[0] as Record<string, string>;
        expect([row.now, row.awaited, row.written]).toEqual([three(`test-${k}`), three(`test-${k}`), three("written-by-the-asset")]);
        // Listed, not read by name: the test's value, or (Bun.env on a Bun that refuses the accessor) nothing. Never the real one.
        expect(row.listed!.split(",")[0]).toBe(`test-${k}`);
        expect([`test-${k}`, "none"]).toContain(row.listed!.split(",")[1]!);
      }
      // Late, after both builds have ended: still the build's.
      open.resolve();
      expect((await Promise.all(kit.kitLate)).join()).not.toContain("real");
      expect([real(), kept.CROFT_KIT_WAYS]).toEqual([["real", "real", "real"], "real"]);
      expect([{ ...process.env }.CROFT_KIT_WAYS, Object.keys(process.env).includes("CROFT_KIT_WAYS"), "CROFT_KIT_WAYS" in process.env]).toEqual(["real", true, true]);
      expect([child(), nodeChild()]).toEqual(["real", "real"]);

      // Written by the test's own code between builds, each way: the next build still reads only its own.
      for (const [value, write] of [["set", () => { process.env.CROFT_KIT_WAYS = "set"; }], ["assigned", () => { Object.assign(Bun.env, { CROFT_KIT_WAYS: "assigned" }); }],
        ["restored", () => { process.env = { ...process.env, CROFT_KIT_WAYS: "restored" }; }]] as const) {
        write();
        expect([process.env.CROFT_KIT_WAYS, child()]).toEqual([value, value]);
        const again = await build("ways", { root, secrets: { CROFT_KIT_WAYS: "test" } });
        expect((again.rows("ways")[0] as Record<string, string>).now).toBe(three("test"));
        expect(process.env.CROFT_KIT_WAYS).toBe(value);
      }

      delete process.env.CROFT_KIT_WAYS;
      expect([process.env.CROFT_KIT_WAYS, "CROFT_KIT_WAYS" in process.env, Object.keys(process.env).includes("CROFT_KIT_WAYS")]).toEqual([undefined, false, false]);
      process.env.CROFT_KIT_WAYS = "back";
      await build("ways", { root, secrets: { CROFT_KIT_WAYS: "test" } });
      expect([process.env.CROFT_KIT_WAYS, child()]).toEqual(["back", "back"]);
    } finally {
      process.env = environment;
      delete process.env.CROFT_KIT_WAYS;
    }
  });

  test("a test that puts back a copy of process.env, taken before a build or after one, reads, lists and deletes it as before", async () => {
    const root = makeProject({ "assets/a.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ secrets: ["CROFT_KIT_COPY"], async *rows() { yield [{ id: 1, v: [process.env.CROFT_KIT_COPY, Bun.env.CROFT_KIT_COPY, import.meta.env.CROFT_KIT_COPY].join() }]; } });\n` });
    const environment = process.env;
    process.env.CROFT_KIT_COPY = "real";
    const again = () => build("a", { root, secrets: { CROFT_KIT_COPY: "test" } }).then((b) => (b.rows("a")[0] as Record<string, string>).v);
    const child = () => execFileSync(process.execPath, ["--no-env-file", "-e", "process.stdout.write(process.env.CROFT_KIT_COPY ?? 'none')"], { env: process.env }).toString();
    try {
      const before = { ...process.env };
      expect(await again()).toBe("test,test,test");
      const after = { ...process.env };
      for (const copy of [before, after]) {
        process.env = { ...copy };
        expect([process.env.CROFT_KIT_COPY, child()]).toEqual(["real", "real"]);
        expect(await again()).toBe("test,test,test");
        expect([process.env.CROFT_KIT_COPY, { ...process.env }.CROFT_KIT_COPY, child()]).toEqual(["real", "real", "real"]);
        delete process.env.CROFT_KIT_COPY;
        expect([process.env.CROFT_KIT_COPY, "CROFT_KIT_COPY" in process.env, child()]).toEqual([undefined, false, "none"]);
        expect(await again()).toBe("test,test,test");
        expect(process.env.CROFT_KIT_COPY).toBeUndefined();
      }
    } finally {
      process.env = environment;
      delete process.env.CROFT_KIT_COPY;
    }
  });

  test("a test that puts back the process.env it kept from before the first build lists and deletes through it after the next", async () => {
    const root = makeProject({ "assets/a.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ secrets: ["CROFT_KIT_BACK"], async *rows() { yield [{ id: 1, v: [process.env.CROFT_KIT_BACK, Bun.env.CROFT_KIT_BACK, import.meta.env.CROFT_KIT_BACK].join() }]; } });\n` });
    const environment = process.env;
    process.env.CROFT_KIT_BACK = "real";
    const again = () => build("a", { root, secrets: { CROFT_KIT_BACK: "test" } }).then((b) => (b.rows("a")[0] as Record<string, string>).v);
    try {
      expect(await again()).toBe("test,test,test");
      // What `const original = process.env` held before any build is the object Bun.env is.
      process.env = Bun.env as NodeJS.ProcessEnv;
      expect(await again()).toBe("test,test,test");
      const child = execFileSync(process.execPath, ["--no-env-file", "-e", "process.stdout.write(process.env.CROFT_KIT_BACK ?? 'none')"], { env: process.env }).toString();
      expect([{ ...process.env }.CROFT_KIT_BACK, Object.keys(process.env).includes("CROFT_KIT_BACK"), child]).toEqual(["real", true, "real"]);
      delete process.env.CROFT_KIT_BACK;
      expect([process.env.CROFT_KIT_BACK, Bun.env.CROFT_KIT_BACK]).toEqual([undefined, undefined]);
    } finally {
      process.env = environment;
      delete process.env.CROFT_KIT_BACK;
    }
  });

  test("a build that throws leaves the real value in place", async () => {
    const root = makeProject({ "assets/a.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ secrets: ["CROFT_KIT_THROWS"], async *rows() { throw new Error("read " + process.env.CROFT_KIT_THROWS); } });\n` });
    process.env.CROFT_KIT_THROWS = "real";
    try {
      await expect(build("a", { root, secrets: { CROFT_KIT_THROWS: "test" } })).rejects.toThrow(/read \S*(test|redacted)/);
      expect([process.env.CROFT_KIT_THROWS, Bun.env.CROFT_KIT_THROWS, { ...process.env }.CROFT_KIT_THROWS]).toEqual(["real", "real", "real"]);
    } finally {
      delete process.env.CROFT_KIT_THROWS;
    }
  });

  test("where the swap does not hold, nothing is built and no asset code runs", async () => {
    const root = makeProject({ "assets/a.ts": `import { ingest } from "@zabaca/croft";\n(globalThis as any).kitRan = true;\nexport default ingest({ secrets: ["CROFT_KIT_REFUSED"], async *rows() { yield [{ id: 1 }]; } });\n` });
    process.env.CROFT_KIT_REFUSED = "real";
    const define = Object.defineProperty;
    // A Bun that takes the call and does nothing with it, for the environment alone.
    Object.defineProperty = ((target: object, name: PropertyKey, d: PropertyDescriptor) =>
      name === "CROFT_KIT_REFUSED" ? target : define(target, name, d)) as typeof Object.defineProperty;
    try {
      await expect(build("a", { root, secrets: { CROFT_KIT_REFUSED: "test" } })).rejects.toThrow(/BUN_UNSUPPORTED.*cannot keep your real secrets from asset code on Bun/s);
      expect((globalThis as { kitRan?: boolean }).kitRan).toBeUndefined();
    } finally {
      Object.defineProperty = define;
      delete process.env.CROFT_KIT_REFUSED;
    }
  });
});

describe("what else a run has", () => {
  test("a secret not passed to build() fails, saying where it goes", async () => {
    const root = makeProject({
      "assets/a.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ secrets: ["TOKEN"], async *rows({ secret }) { yield [{ t: secret("TOKEN") }]; } });\n`,
      ".env": "TOKEN=the-real-one\n",
    });
    await expect(build("a", { root })).rejects.toThrow(/SECRET_MISSING.*\n.*secrets: \{ NAME/s);
  });

  test("a transform's rows can be given, and a column the SQL misses says where to put it", async () => {
    const root = makeProject({
      "assets/n.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ key: "id", async *rows() { yield []; } });\n`,
      "assets/t.ts": `import { transform } from "@zabaca/croft";\nexport default transform({ inputs: ["n"], key: "id", async *rows() { yield []; } });\n`,
      "assets/a.sql": "SELECT label FROM t\n",
    });
    const built = await build("a", { root, given: { t: [{ id: 1, label: "x" }] } });
    expect(built.rows("a")).toEqual([{ label: "x" }]);
    await expect(build("a", { root, given: { t: [{ id: 1 }] } })).rejects.toThrow(/UNKNOWN_COLUMN.*given\.<asset>\.columns/s);
  });

  test("a wait the server asks for is accepted as a run accepts it, and not slept", async () => {
    const root = makeProject({
      "assets/a.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ async *rows({ http }) { yield (await http.get("https://api.invalid/a")).json(); } });\n`,
    });
    let asked = 0;
    const http = () => (asked++ === 0 ? new Response("slow down", { status: 429, headers: { "retry-after": "60" } }) : [{ id: 1 }]);
    expect((await build("a", { root, http })).rows("a")).toEqual([{ id: 1 }]);
    expect(asked).toBe(2);
  });

  test("an SQL asset with a column no pin can type, a STRUCT, can be given", async () => {
    const root = shop({
      "assets/boxed.sql": "SELECT id, {'amount': amount} AS box, [customer] AS names FROM orders\n",
      "assets/unboxed.sql": "SELECT id, box.amount AS amount, names[1] AS name FROM boxed\n",
    });
    const built = await build("unboxed", { root, given: { boxed: [{ id: 1, box: { amount: 5 }, names: ["ada"] }] } });
    expect(built.rows("unboxed")).toEqual([{ id: 1, amount: 5, name: "ada" }]);
    expect(built.columns("boxed").find((c) => c.name === "id")!.from).toBe("declared");
  });

  test("given rows merge by key as a run merges them, and need no cursor field", async () => {
    const root = makeProject({
      "assets/z.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ key: "id", incremental: "at", async *rows() { yield []; } });\n`,
      "assets/a.sql": "SELECT v FROM z\n",
    });
    const built = await build("a", { root, given: { z: [{ id: 1, v: "old" }, { id: 1, v: "new" }] } });
    expect(built.rows("a")).toEqual([{ v: "new" }]);
  });

  test("a file ingest the build names reads the project's files", async () => {
    const root = makeProject({
      "assets/sales.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ file: "files/sales.csv", map: (r) => ({ ...r, seen: new Date().getUTCFullYear() }) });\n`,
      "files/sales.csv": "id,total\n1,5\n",
    });
    const built = await build("sales", { root, now: "2001-06-01T00:00:00Z" });
    expect(built.rows("sales")).toEqual([{ id: 1, total: 5, seen: 2001 }]);
  });
});

describe("the project is left alone", () => {
  test("a built project's warehouse and run state are not written, and builds run side by side", async () => {
    const root = makeProject({
      "assets/n.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ key: "id", async *rows() { yield [{ id: 1 }]; } });\n`,
      "assets/double.sql": "SELECT id * 2 AS id FROM n\n",
    });
    expect((await cli(root, ["run", "--foreground"])).code).toBe(0);
    const state = () => [join(root, "warehouse.duckdb"), join(root, ".croft", "runs.sqlite")].map((f) => Bun.hash(readFileSync(f)));
    const before = state();
    const listed = readdirSync(root, { recursive: true }).filter((f) => !String(f).startsWith("node_modules")).sort();
    const many = await Promise.all(Array.from({ length: 8 }, (_, i) => build("double", { root, given: { n: [{ id: i }] } })));
    expect(many.map((b) => b.rows<{ id: number }>("double")[0]!.id)).toEqual([0, 2, 4, 6, 8, 10, 12, 14]);
    expect(state()).toEqual(before);
    expect(readdirSync(root, { recursive: true }).filter((f) => !String(f).startsWith("node_modules")).sort()).toEqual(listed);
  });

  test("a later build sees what has changed in the project's files since the one before", async () => {
    const root = shop();
    const given = { orders: [ORDER(1, 20, "2026-01-02T12:00:00Z")] };
    expect((await build("top_days", { root, given })).rows("top_days")).toHaveLength(1);

    writeFileSync(join(root, "assets/top_days.sql"), TOP.replace("revenue > 10", "revenue > 100").replace("-- check: min_rows(1)\n", ""));
    expect((await build("top_days", { root, given })).rows("top_days")).toEqual([]);

    writeFileSync(join(root, "assets/order_count.sql"), "SELECT count(*) AS n FROM orders\n");
    expect((await build("order_count", { root, given })).rows("order_count")).toEqual([{ n: 1 }]);

    writeFileSync(join(root, "croft.json"), JSON.stringify({ timezone: "Pacific/Auckland" }));
    expect((await build("daily_revenue", { root, given })).rows<{ day: string }>("daily_revenue")[0]!.day).toBe("2026-01-03");
  });

  test("builds one after another each have their own secret, stub, since and clock", async () => {
    const root = shop();
    const one = async (token: string, id: number, day: string) => {
      const asked: TestRequest[] = [];
      const built = await build("orders", {
        root, now: `${day}T12:00:00Z`, since: { orders: `${day}T00:00:00Z` }, secrets: { SHOP_TOKEN: token },
        http: (request) => {
          asked.push(request);
          return [ORDER(id, 1, `${day}T06:00:00Z`)];
        },
      });
      return { built, asked };
    };
    for (const [token, id, day] of [["first", 1, "2026-01-02"], ["second", 2, "2026-03-04"]] as const) {
      const { built, asked } = await one(token, id, day);
      expect(built.rows<{ id: number }>("orders").map((r) => r.id)).toEqual([id]);
      expect(asked).toHaveLength(1);
      expect(asked[0]!.headers.get("authorization")).toBe(`Bearer ${token}`);
      expect(asked[0]!.url).toContain(encodeURIComponent(day));
      expect(built.log("orders")).toContain(`since ${day}`);
    }
  });

  test("a lake project's catalog and bucket are never contacted", async () => {
    let reached = 0;
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open: (s) => { reached++; s.end(); }, data: () => {} } });
    try {
      const root = makeProject({
        "assets/n.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ key: "id", async *rows() { yield []; } });\n`,
        "assets/double.sql": "SELECT id * 2 AS id FROM n\n",
      }, {
        config: {
          database: undefined,
          secretsFrom: { command: ["false"] },
          lake: {
            catalog: { kind: "postgres", host: "127.0.0.1", port: server.port, database: "c", sslMode: "disable",
              writer: { user: "w", passwordSecret: "PW" }, reader: { user: "r", passwordSecret: "PR" } },
            bucket: { name: "my-bucket", folder: "croft/x/", endpoint: `127.0.0.1:${server.port}`, useSsl: false,
              writer: { keyIdSecret: "A", secretKeySecret: "B" }, reader: { keyIdSecret: "C", secretKeySecret: "D" } },
          },
        },
      });
      const built = await build("double", { root, given: { n: [{ id: 21 }] } });
      expect(built.rows("double")).toEqual([{ id: 42 }]);
      expect(reached).toBe(0);
    } finally {
      server.stop(true);
    }
  });
});

describe("settings for a server", () => {
  const given = { n: [{ id: 1 }] };
  const under = async <T>(env: string | undefined, fn: () => Promise<T>): Promise<T> => {
    if (env !== undefined) process.env.CROFT_ENV = env;
    try {
      return await fn();
    } finally {
      delete process.env.CROFT_ENV;
    }
  };

  // The first build loads the project and keeps its plan for the builds after it: under the server's settings it must
  // keep croft.json's, and a later CROFT_ENV must find nothing of an earlier one.
  test("a build reads croft.json alone, whatever CROFT_ENV says, and so does the plan kept for the next", async () => {
    const root = makeProject({ "assets/n.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ key: "id", async *rows() { yield []; } });\n`,
      "assets/dbs.sql": "SELECT count(*) > 0 AS some FROM n, duckdb_databases()\n",
      // A lake of the server's: its gate refuses duckdb_databases(), which this project's own settings allow.
      "croft.server.json": JSON.stringify({ stateDir: ".croft/server", lake: { catalog: { kind: "postgres", host: "db.invalid", database: "c",
        writer: { user: "w", passwordSecret: "PW" }, reader: { user: "r", passwordSecret: "PR" } },
        bucket: { name: "my-bucket", folder: "x/", endpoint: "store.invalid",
          writer: { keyIdSecret: "A", secretKeySecret: "B" }, reader: { keyIdSecret: "C", secretKeySecret: "D" } } } }),
    });
    for (const env of ["server", undefined, "no-such-file", "server"]) {
      const built = await under(env, () => build("dbs", { root, given }));
      expect(built.rows("dbs")).toEqual([{ some: true }]);
    }
  });
});

test("a build running beside other tests leaves the runner's report on the terminal", () => {
  const root = makeProject({
    "assets/a.ts": `import { ingest } from "@zabaca/croft";
export default ingest({ async *rows() {
  (globalThis as any).started();
  await (globalThis as any).go;
  yield [{ id: 1 }];
} });
`,
    "side.test.ts": `import { expect, test } from "bun:test";
import { build } from ${JSON.stringify(join(import.meta.dir, "index.ts"))};
const g = globalThis as any;
let go!: () => void;
g.go = new Promise<void>((done) => (go = done));
const started = new Promise<void>((done) => (g.started = done));
test.concurrent("builds", async () => { await build("a", { root: import.meta.dir }); });
test.concurrent("fails while that builds", async () => {
  await started;
  try { expect("the real value").toBe("the wanted value"); } finally { setImmediate(go); }
});
`,
  });
  // The inner run is given the suite's timeout: at Bun's own 5 s a loaded machine fails it.
  const run = Bun.spawnSync([process.execPath, "test", "--timeout", "60000", "./side.test.ts"], { cwd: root });
  expect(run.stderr.toString()).toContain('Expected: "the wanted value"');
  expect(run.stderr.toString()).toContain("(fail) fails while that builds");
}, 60_000);

test("allowFailure on an input ingest asks nothing of a build: no good load on record, no warning of a failed source", async () => {
  const root = makeProject({
    "assets/prices.ts": `import { ingest } from "@zabaca/croft";
export default ingest({ allowFailure: true, key: "id", columns: { id: "BIGINT", price: "INTEGER" }, async *rows({ http }) { yield (await http.get("https://vendor.invalid/prices")).json(); } });
`,
    "assets/report.sql": "SELECT sum(price)::INTEGER AS total FROM prices\n",
    "assets/doubled.ts": `import { transform } from "@zabaca/croft";
export default transform({ inputs: ["prices"], async *rows({ rows }) { for await (const r of rows("prices")) yield { id: r.id, price: Number(r.price) * 2 }; } });
`,
  });
  const given = await build(["report", "doubled"], { root, given: { prices: [{ id: 1, price: 2 }] } });
  const run = await build(["prices", "report", "doubled"], { root, http: () => [{ id: 1, price: 2 }] });
  for (const built of [given, run]) {
    expect([built.rows("report"), built.rows("doubled")]).toEqual([[{ total: 2 }], [{ id: 1, price: 4 }]]);
    expect(["report", "doubled"].flatMap((a) => built.warnings(a))).toEqual([]);
  }
  expect(run.warnings("prices")).toEqual([]);
  // A source that fails fails the build: no test passes on the rows of a load before it, of which there are none.
  await expect(build(["prices", "report"], { root, http: () => new Response("down", { status: 503 }) })).rejects.toMatchObject({ problem: { code: "HTTP_ERROR" } });
});

test("a package with a top-level await, however far in, ends no test run", () => {
  const root = makeProject({
    "node_modules/waits/package.json": `{ "name": "waits", "type": "module", "exports": "./index.js" }`,
    "node_modules/waits/index.js": "await new Promise((done) => setTimeout(done, 5));\nexport const one = 1;\n",
    "node_modules/through/package.json": `{ "name": "through", "type": "module", "exports": "./index.js" }`,
    "node_modules/through/index.js": `export { one } from "waits";\n`,
    "assets/a.ts": `import { ingest } from "@zabaca/croft";\nimport { one } from "through";\nexport default ingest({ async *rows() { yield [{ id: one }]; } });\n`,
    "assets/b.sql": "SELECT 1 AS n\n",
    "side.test.ts": `import { expect, test } from "bun:test";
import { build } from ${JSON.stringify(join(import.meta.dir, "index.ts"))};
const root = import.meta.dir;
test("builds", async () => {
  expect((await build("b", { root })).rows("b")).toEqual([{ n: 1 }]);
  expect((await build("a", { root })).rows("a")).toEqual([{ id: 1 }]);
});
`,
  });
  // The inner run is given the suite's timeout: at Bun's own 5 s a loaded machine fails it.
  const run = Bun.spawnSync([process.execPath, "test", "--timeout", "60000", "./side.test.ts"], { cwd: root });
  expect([run.exitCode, run.stderr.toString()]).toEqual([0, expect.stringContaining("1 pass")]);
}, 60_000);

test("the example of croft docs testing passes as written", async () => {
  const page = readFileSync(join(import.meta.dir, "../agent/docs/testing.md"), "utf8");
  const files = Object.fromEntries([...page.matchAll(/^```(?:ts|sql) example\n((?:\/\/|--) (\S+)\n[\s\S]*?)^```$/gm)].map((m) => [m[2]!, m[1]!]));
  expect(Object.keys(files)).toEqual(["assets/orders.ts", "assets/daily_revenue.sql", "test/revenue.test.ts"]);
  const root = makeProject(files);
  const run = Bun.spawn([process.execPath, "test"], { cwd: root, stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" } });
  const [out, code] = await Promise.all([new Response(run.stderr).text(), run.exited]);
  expect(out).toContain("3 pass");
  expect(code).toBe(0);
  untouched(root);
}, 60_000);
