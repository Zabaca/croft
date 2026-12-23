import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupProjects, cli, makeProject } from "../run/testkit.ts";
import { build, type TestRequest } from "./index.ts";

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

  test("types come from the declared columns, and a declared column no row carries is NULL", async () => {
    const built = await build("daily_revenue", { root: shop(), given: { orders: [ORDER(1, 20, "2026-01-02T12:00:00Z")] } });
    expect(built.columns("orders").map((c) => [c.name, c.type, c.from])).toEqual([
      ["id", "BIGINT", "declared"], ["customer", "VARCHAR", "declared"], ["amount", "DECIMAL(10,2)", "declared"],
      ["placed_at", "TIMESTAMPTZ", "declared"], ["note", "VARCHAR", "declared"],
    ]);
    expect(built.rows("orders")).toEqual([
      { id: 1, customer: "ada", amount: "20.00", placed_at: "2026-01-02T04:00:00-08:00", note: null },
    ]);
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
      .rejects.toThrow(/amount is already typed/);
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

  test("outside a build, fetch, the clock and sockets are the real ones again", async () => {
    const before = [globalThis.fetch, globalThis.Date];
    const root = makeProject({ "assets/a.sql": "SELECT 1 AS one\n" });
    await build("a", { root, now: "2020-01-01T00:00:00Z" });
    expect([globalThis.fetch, globalThis.Date]).toEqual(before);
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
