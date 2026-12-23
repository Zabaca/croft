import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tsconfigJson } from "../../agent/templates.ts";
import { type CatalogAsset, type CatalogColumn, putCatalog } from "../../history/catalog.ts";
import { ProjectEnv } from "../../project/env.ts";
import { resolveProject } from "../../project/resolve.ts";
import type { Command } from "../command.ts";
import { COMMANDS } from "./index.ts";
import { cleanup, cli, makeProject, PKG, runsDb, type TestProject, writeFiles } from "./inspect-testkit.ts";
import { lakeFileProblems, newRowsCalls, parseTsc, validate, validateProject } from "./validate.ts";
import { validateConfig } from "../../project/root.ts";

afterAll(async () => {
  await cleanup();
});

// ---------------------------------------------------------------------------------------------------------
// Fixtures

const ISSUES_TS = `import { ingest } from "@zabaca/croft";
export default ingest({ key: "id", incremental: "updated_at", async *rows() { yield []; } });
`;
const CHARGES_TS = `import { ingest } from "@zabaca/croft";
export default ingest({ key: "id", async *rows() { yield []; } });
`;

/** A catalog column as a run leaves it. */
const col = (name: string, type: string, o: Partial<CatalogColumn> = {}): CatalogColumn =>
  ({ name, type, sourceName: name, pinned: false, pending: false, format: null, ...o });

/** github_issues as a run built it: id, title, state, created_at, "user" (JSON), "order", _loaded_at. */
const ISSUES_BUILT: CatalogAsset = {
  asset: "github_issues", kind: "ingest", behavior: "updates rows by id", write: "merge", key: ["id"], rows: 3,
  columns: [
    col("id", "BIGINT"), col("title", "VARCHAR"), col("state", "VARCHAR"), col("created_at", "TIMESTAMPTZ"),
    col("user", "JSON"), col("order", "BIGINT"), col("closed_at", "VARCHAR", { pending: true }),
    col("_loaded_at", "TIMESTAMPTZ", { sourceName: null }),
  ],
  cursor: { field: "updated_at", value: "2026-09-22T17:58:03Z", type: "timestamp", unit: null },
  lastLoadedAt: "2026-09-22T18:55:00.000000Z", lastReplacedAt: null, lastRunId: "r_0922_1155_ok01", codeHash: "hash-1",
};

function catalog(p: TestProject, entries: CatalogAsset[]): void {
  const db = runsDb(p.stateDir);
  try {
    for (const e of entries) putCatalog(db, e);
  } finally {
    db.close();
  }
}

async function check(p: TestProject, o: { selectors?: string[]; shell?: Record<string, string> } = {}) {
  return validateProject({
    project: p.project, env: ProjectEnv.load(p.root, o.shell ?? {}), importTimeoutMs: 10_000,
    ...(o.selectors ? { selectors: o.selectors } : {}),
  });
}

const codes = (problems: readonly { code: string }[]) => problems.map((x) => x.code);

// ---------------------------------------------------------------------------------------------------------

describe("the bind check", () => {
  test("an unknown column: file, line and column past the header, the candidate as an edit fix (§4.2)", async () => {
    const p = makeProject({
      files: {
        "assets/github_issues.ts": ISSUES_TS,
        "assets/open_issues.sql": "-- description: open issues\n-- key: id\nSELECT id, title,\n  creatd_at\nFROM github_issues WHERE state = 'open'\n",
      },
    });
    catalog(p, [ISSUES_BUILT]);
    const r = await check(p);
    expect(r.data.order).toEqual(["github_issues", "open_issues"]);
    const unknown = r.problems.find((x) => x.code === "UNKNOWN_COLUMN")!;
    expect(unknown).toMatchObject({
      severity: "error", asset: "open_issues", file: "assets/open_issues.sql", line: 4, column: 3,
      fix: { kind: "edit", file: "assets/open_issues.sql", line: 4, replace: { from: "creatd_at", to: "created_at" } },
    });
    expect(r.data.assets.find((a) => a.name === "open_issues")).toEqual({
      name: "open_issues", kind: "sql", inputs: ["github_issues"], outputColumns: null, behavior: "replace; key id", codeChanged: false,
    });
  });

  test("output columns come from prepare() and feed the next asset, so a rename breaks its reader", async () => {
    const p = makeProject({
      files: {
        "assets/github_issues.ts": ISSUES_TS,
        "assets/open_issues.sql": "SELECT id, title AS headline, \"user\"->>'login' AS author FROM github_issues\n",
        "assets/by_author.sql": "SELECT author, count(*) AS n, max(title) AS last_title FROM open_issues GROUP BY author\n",
      },
    });
    catalog(p, [ISSUES_BUILT]);
    const r = await check(p);
    expect(r.data.order).toEqual(["github_issues", "open_issues", "by_author"]);
    const open = r.data.assets.find((a) => a.name === "open_issues")!;
    expect(open.outputColumns).toEqual([{ name: "id", type: "BIGINT" }, { name: "headline", type: "VARCHAR" }, { name: "author", type: "VARCHAR" }]);
    // by_author reads the renamed column: bound against open_issues' output as the code is now.
    expect(r.problems.find((x) => x.asset === "by_author")).toMatchObject({
      code: "UNKNOWN_COLUMN", line: 1, column: 35, details: { column: "title" },
    });
    // The ingest has no output columns of its own (TS), and never loses its kind or behavior.
    expect(r.data.assets.find((a) => a.name === "github_issues")).toMatchObject({ kind: "ingest", outputColumns: null, behavior: "merge by id" });
  });

  test("INPUT_NOT_BUILT: info, only the readers skip, transitively, with croft preview of the root", async () => {
    const p = makeProject({
      files: {
        "assets/github_issues.ts": ISSUES_TS,
        "assets/stripe_charges.ts": CHARGES_TS,
        "assets/daily_revenue.sql": "SELECT created::DATE AS day, sum(amount) AS revenue FROM stripe_charges GROUP BY 1\n",
        "assets/weekly_revenue.sql": "SELECT date_trunc('week', day) AS week, sum(revenue) AS revenue FROM daily_revenue GROUP BY 1\n",
        "assets/open_issues.sql": "SELECT id, title FROM github_issues\n",
      },
    });
    catalog(p, [ISSUES_BUILT]);
    const r = await check(p);
    expect(r.problems.every((x) => x.severity === "info")).toBe(true);
    const daily = r.problems.find((x) => x.asset === "daily_revenue")!;
    expect(daily).toMatchObject({
      code: "INPUT_NOT_BUILT", file: "assets/daily_revenue.sql",
      message: "columns of stripe_charges are unknown until it has run or been previewed; bind check skipped",
      fix: { kind: "command", command: "croft preview stripe_charges" },
      details: { input: "stripe_charges", notBuilt: ["stripe_charges"] },
    });
    const weekly = r.problems.find((x) => x.asset === "weekly_revenue")!;
    expect(weekly).toMatchObject({
      code: "INPUT_NOT_BUILT",
      message: "columns of daily_revenue are unknown until stripe_charges has run or been previewed; bind check skipped",
      fix: { command: "croft preview stripe_charges" },
    });
    // open_issues binds: its input is built.
    expect(r.data.assets.find((a) => a.name === "open_issues")!.outputColumns).toEqual([{ name: "id", type: "BIGINT" }, { name: "title", type: "VARCHAR" }]);
    expect(r.data.assets.find((a) => a.name === "daily_revenue")!.outputColumns).toBeNull();

    // Through the CLI: ok, exit 0, the info shown with its next step.
    const out = await cli(["validate", "--json"], { cwd: p.root });
    expect(out.exit).toBe(0);
    expect(out.json).toMatchObject({ ok: true, command: "validate" });
  });

  test("an input never built but previewed binds against the preview's columns (the column cache holds previews)", async () => {
    const p = makeProject({
      files: {
        "assets/stripe_charges.ts": CHARGES_TS,
        "assets/daily_revenue.sql": "SELECT created::DATE AS day, sum(amount) AS revenue FROM stripe_charges GROUP BY 1\n",
      },
    });
    expect(codes((await check(p)).problems)).toEqual(["INPUT_NOT_BUILT"]);
    // `croft preview stripe_charges` wrote its catalog entry to .croft/preview/runs.sqlite, with source "preview".
    const previewed: CatalogAsset = {
      asset: "stripe_charges", kind: "ingest", behavior: "replaces the table's contents", write: "replace", key: ["id"], rows: 2,
      columns: [col("id", "VARCHAR"), col("created", "TIMESTAMPTZ"), col("amount", "DOUBLE"), col("_loaded_at", "TIMESTAMPTZ", { sourceName: null })],
      cursor: null, lastLoadedAt: "2026-09-22T18:55:00.000000Z", lastReplacedAt: null, lastRunId: "p_0922_1155_ok01", codeHash: "preview-hash",
    };
    const db = runsDb(join(p.stateDir, "preview"));
    try {
      putCatalog(db, previewed, "preview");
    } finally {
      db.close();
    }
    const after = await check(p);
    expect(after.problems).toEqual([]);
    expect(after.data.assets.find((a) => a.name === "daily_revenue")!.outputColumns).toEqual([{ name: "day", type: "DATE" }, { name: "revenue", type: "DOUBLE" }]);
    // A preview is no build: codeChanged still compares with the live catalog only.
    expect(after.data.assets.find((a) => a.name === "stripe_charges")!.codeChanged).toBe(false);
    // A live entry wins over the preview's.
    catalog(p, [{ ...previewed, lastRunId: "r_0922_1200_live", columns: previewed.columns.map((c) => (c.name === "amount" ? col("amount_cents", "BIGINT") : c)) }]);
    const live = await check(p);
    expect(codes(live.problems)).toEqual(["UNKNOWN_COLUMN"]);
  });

  test("an input with errors: its readers skip the bind and say why", async () => {
    const p = makeProject({
      files: {
        "assets/github_issues.ts": ISSUES_TS,
        "assets/open_issues.sql": "SELECT id FROM github_issues; SELECT 2\n",
        "assets/counted.sql": "SELECT count(*) AS n FROM open_issues\n",
      },
    });
    catalog(p, [ISSUES_BUILT]);
    const r = await check(p);
    expect(codes(r.problems.filter((x) => x.asset === "open_issues"))).toEqual(["SQL_NOT_ONE_STATEMENT"]);
    expect(r.problems.find((x) => x.asset === "counted")).toMatchObject({
      code: "INPUT_NOT_BUILT", severity: "info",
      message: "columns of open_issues are unknown until the errors in assets/open_issues.sql are fixed; bind check skipped",
    });
    expect(r.problems.find((x) => x.asset === "counted")!.fix).toBeUndefined();
  });

  test("a built input keeps its cached columns when its code does not bind now", async () => {
    const p = makeProject({
      files: {
        "assets/github_issues.ts": ISSUES_TS,
        "assets/open_issues.sql": "SELECT id, titel FROM github_issues\n",
        "assets/counted.sql": "SELECT count(title) AS n FROM open_issues\n",
      },
    });
    catalog(p, [ISSUES_BUILT, { ...ISSUES_BUILT, asset: "open_issues", kind: "sql", columns: [col("id", "BIGINT"), col("title", "VARCHAR"), col("_loaded_at", "TIMESTAMPTZ")] }]);
    const r = await check(p);
    expect(codes(r.problems)).toEqual(["UNKNOWN_COLUMN"]);
    expect(r.problems[0]!.asset).toBe("open_issues");
    expect(r.data.assets.find((a) => a.name === "counted")!.outputColumns).toEqual([{ name: "n", type: "BIGINT" }]);
  });

  test("QUOTE_IDENTIFIER replaces the loader's SQL_SYNTAX; NULL_ONLY_COLUMN; DUPLICATE_OUTPUT_COLUMN", async () => {
    const p = makeProject({
      files: {
        "assets/github_issues.ts": ISSUES_TS,
        "assets/ordered.sql": "SELECT id, order FROM github_issues\n",
        "assets/closed.sql": "SELECT id, closed_at + INTERVAL 1 DAY AS due FROM github_issues\n",
        "assets/doubled.sql": "SELECT id,\n  title,\n  state AS title\nFROM github_issues\n",
      },
    });
    catalog(p, [ISSUES_BUILT]);
    const r = await check(p);
    expect(codes(r.problems.filter((x) => x.asset === "ordered"))).toEqual(["QUOTE_IDENTIFIER"]);
    expect(r.problems.find((x) => x.asset === "ordered")).toMatchObject({ fix: { replace: { from: "order", to: "\"order\"" } } });
    expect(r.problems.find((x) => x.asset === "closed")).toMatchObject({ code: "NULL_ONLY_COLUMN", severity: "warning" });
    expect(r.problems.find((x) => x.asset === "doubled")).toMatchObject({ code: "DUPLICATE_OUTPUT_COLUMN", severity: "error", line: 3 });
  });

  test("an SQL asset's checks bind against its output: a missing column is UNKNOWN_COLUMN on the check's line", async () => {
    const p = makeProject({
      files: {
        "assets/github_issues.ts": ISSUES_TS,
        "assets/open_issues.sql": "-- key: issue_id\n-- check: not_null(autor)\n-- warn: id > 0 AND titel <> ''\nSELECT id, title, \"user\"->>'login' AS author FROM github_issues\n",
      },
    });
    catalog(p, [ISSUES_BUILT]);
    const r = await check(p);
    const found = r.problems.filter((x) => x.asset === "open_issues");
    expect(found.map((x) => [x.code, x.line, x.column])).toEqual([
      ["UNKNOWN_COLUMN", 1, undefined], ["UNKNOWN_COLUMN", 2, undefined], ["UNKNOWN_COLUMN", 3, 21],
    ]);
    expect(found[0]!.message).toStartWith("check unique(issue_id): ");
    expect(found[1]).toMatchObject({ message: expect.stringContaining("check not_null(autor): "), fix: { kind: "edit", line: 2, replace: { from: "autor", to: "author" } } });
    expect(found[2]).toMatchObject({ message: expect.stringContaining("warning id > 0 AND titel <> '': "), fix: { line: 3, replace: { from: "titel", to: "title" } } });
    // The asset itself binds: its output columns are still reported.
    expect(r.data.assets[1]!.outputColumns?.map((c) => c.name)).toEqual(["id", "title", "author"]);
  });
});

describe("static checks", () => {
  test("load problems surface: VOLATILE_SQL, CHECK_INVALID, CYCLE, ASSET_OPENS_DATABASE, TRANSFORM_MAKES_REQUESTS, SCHEDULE_INVALID", async () => {
    const p = makeProject({
      files: {
        "assets/github_issues.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ key: "id", schedule: 5, async *rows() { yield []; } });\n`,
        "assets/stamped.sql": "-- check: id >\nSELECT id, now() AS seen FROM github_issues\n",
        "assets/a.sql": "SELECT * FROM b\n",
        "assets/b.sql": "SELECT * FROM a\n",
        "assets/opener.ts": `import { DuckDBInstance } from "@duckdb/node-api";\nimport { transform } from "@zabaca/croft";\nexport default transform({ inputs: ["github_issues"], async *rows() { yield []; } });\n`,
        "assets/enriched.ts": `import { transform } from "@zabaca/croft";\nexport default transform({ inputs: ["github_issues"], async *rows(ctx) { await ctx.http.get("https://example.com"); yield []; } });\n`,
      },
    });
    catalog(p, [ISSUES_BUILT]);
    const r = await check(p);
    const by = (code: string) => r.problems.filter((x) => x.code === code).map((x) => x.asset);
    expect(by("VOLATILE_SQL")).toEqual(["stamped"]);
    expect(by("CHECK_INVALID")).toEqual(["stamped"]);
    expect(by("CYCLE")).toEqual(["a"]);
    // The cycle's assets skip the bind without another problem: CYCLE says why.
    expect(codes(r.problems.filter((x) => x.asset === "a" || x.asset === "b"))).toEqual(["CYCLE"]);
    expect(by("ASSET_OPENS_DATABASE")).toEqual(["opener"]);
    expect(by("TRANSFORM_MAKES_REQUESTS")).toEqual(["enriched"]);
    expect(by("SCHEDULE_INVALID")).toEqual(["github_issues"]);
    // Project problems come first, then each asset's in run order; the cycle's assets are last in `order`.
    expect(r.problems[0]!.code).toBe("CYCLE");
    expect(r.data.order).not.toContain("a");
    expect(r.data.assets.map((x) => x.name)).toEqual(["github_issues", "enriched", "opener", "stamped", "a", "b"]);
  });

  // R2.2: DESIGN §3c's own warn example, with issue_triage reading open_issues, was reported as a CYCLE, and both
  // assets were left out of the order. A warning's subquery does not order the steps (§3f: it runs after commit).
  test("a warning that reads a downstream table is no cycle; a blocking check that does is", async () => {
    const files = {
      "assets/github_issues.ts": ISSUES_TS,
      "assets/open_issues.sql": "-- key: id\n-- warn: id IN (SELECT issue_id FROM issue_triage)\nSELECT id, title FROM github_issues\n",
      "assets/issue_triage.ts": `import { transform } from "@zabaca/croft";\nexport default transform({ inputs: ["open_issues"], key: "issue_id", incremental: true, async *rows() { yield []; } });\n`,
    };
    const p = makeProject({ files });
    catalog(p, [ISSUES_BUILT]);
    const r = await check(p);
    expect(codes(r.problems)).toEqual([]);
    expect(r.data.order).toEqual(["github_issues", "open_issues", "issue_triage"]);
    writeFiles(p.root, { "assets/open_issues.sql": files["assets/open_issues.sql"].replace("-- warn:", "-- check:") });
    const blocking = await check(p);
    expect(codes(blocking.problems)).toEqual(["CYCLE"]);
    expect(blocking.problems[0]!.hint).toContain("a check in assets/open_issues.sql reads issue_triage");
  });

  test("INPUT_NEEDS_KEY: an incremental transform's newRows() input without a key, at the call", async () => {
    const p = makeProject({
      files: {
        "assets/github_issues.ts": ISSUES_TS,
        "assets/open_issues.sql": "SELECT id, title FROM github_issues\n",
        "assets/keyed.sql": "-- key: id\nSELECT id, title FROM github_issues\n",
        "assets/triage.ts": `import { transform } from "@zabaca/croft";
export default transform({
  inputs: ["open_issues", "keyed", "github_issues"], key: "id", incremental: true,
  async *rows(ctx) {
    // ctx.newRows("github_issues") in a comment does not count
    for await (const r of ctx.newRows("keyed")) yield r;
    for await (const r of ctx.newRows<{ id: number }>('open_issues')) yield r;
    for await (const r of ctx.rows("github_issues")) yield r;
  },
});
`,
        "assets/full.ts": `import { transform } from "@zabaca/croft";
export default transform({ inputs: ["open_issues"], async *rows(ctx) { for await (const r of ctx.newRows("open_issues")) yield r; } });
`,
      },
    });
    catalog(p, [ISSUES_BUILT]);
    const r = await check(p);
    const needs = r.problems.filter((x) => x.code === "INPUT_NEEDS_KEY");
    expect(needs).toHaveLength(1);
    expect(needs[0]).toMatchObject({
      severity: "error", asset: "triage", file: "assets/triage.ts", line: 7, details: { input: "open_issues", inputFile: "assets/open_issues.sql" },
    });
    expect(needs[0]!.fix?.description).toContain("-- key: <column> to the header of assets/open_issues.sql");
  });

  test("newRowsCalls: literal names only, comments ignored, strings kept", () => {
    expect(newRowsCalls(`/* ctx.newRows("a") */ const x = "// not a comment"; ctx.newRows("b");\nctx.newRows(name); ctx.newRows(\`c\`, 1)`))
      .toEqual([{ input: "b", line: 1 }, { input: "c", line: 2 }]);
  });

  test("a transform input that is no asset is UNKNOWN_TABLE with a did-you-mean edit fix", async () => {
    const p = makeProject({
      files: {
        "assets/github_issues.ts": ISSUES_TS,
        "assets/triage.ts": `import { transform } from "@zabaca/croft";\nexport default transform({\n  inputs: ["github_isues"],\n  async *rows() { yield []; },\n});\n`,
      },
    });
    const r = await check(p);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toMatchObject({
      code: "UNKNOWN_TABLE", asset: "triage", line: 3, hint: "did you mean github_issues?",
      fix: { kind: "edit", replace: { from: "github_isues", to: "github_issues" } },
    });
  });

  test("SECRET_MISSING is a warning with the .env fix, gone once the secret is set", async () => {
    const p = makeProject({
      files: { "assets/stripe_charges.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ secrets: ["STRIPE_KEY"], async *rows() { yield []; } });\n` },
    });
    const r = await check(p);
    expect(r.problems).toEqual([expect.objectContaining({
      code: "SECRET_MISSING", severity: "warning", asset: "stripe_charges", file: "assets/stripe_charges.ts",
      fix: expect.objectContaining({ kind: "manual", requiresHuman: true }),
    })]);
    expect((await check(p, { shell: { STRIPE_KEY: "sk_test_1234567890" } })).problems).toEqual([]);
    writeFileSync(join(p.root, ".env"), "STRIPE_KEY=sk_test_1234567890\n");
    expect((await check(p)).problems).toEqual([]);
  });
});

describe("croft validate (the command)", () => {
  test("named assets: only those are checked (their inputs are still bound); an unknown name is USAGE_ERROR", async () => {
    const p = makeProject({
      files: {
        "assets/github_issues.ts": ISSUES_TS,
        "assets/open_issues.sql": "SELECT id, title AS headline FROM github_issues\n",
        "assets/by_title.sql": "SELECT headline FROM open_issues\n",
        "assets/broken.sql": "SELECT nope FROM github_issues\n",
      },
    });
    catalog(p, [ISSUES_BUILT]);
    const r = await cli(["validate", "by_title", "--json"], { cwd: p.root });
    expect(r.exit).toBe(0);
    expect(r.json.data.assets.map((a: { name: string }) => a.name)).toEqual(["by_title"]);
    expect(r.json.data.assets[0].outputColumns).toEqual([{ name: "headline", type: "VARCHAR" }]);
    expect(r.json.data.order).toEqual(["github_issues", "broken", "open_issues", "by_title"]);
    expect(r.json.problems).toEqual([]);

    const all = await cli(["validate", "--json"], { cwd: p.root });
    expect(all.exit).toBe(2);
    expect(all.json).toMatchObject({ ok: false, next: [{ command: "croft validate", reason: "re-check after the edit" }] });
    expect(codes(all.json.problems)).toEqual(["UNKNOWN_COLUMN"]);

    const bad = await cli(["validate", "by_titel", "--json"], { cwd: p.root });
    expect(bad.exit).toBe(2);
    expect(bad.json.problems[0]).toMatchObject({ code: "USAGE_ERROR", hint: "did you mean by_title?" });
    // The did-you-mean fix repeats the command typed: validate touches no data, and neither does its fix.
    expect(bad.json.problems[0].fix).toMatchObject({ kind: "command", command: "croft validate by_title" });
    const typed = await cli(["validate", "open_issues", "by_titel", "--types", "--json"], { cwd: p.root });
    expect(typed.json.problems[0].fix.command).toBe("croft validate open_issues by_title --types");
    const glob = await cli(["validate", "open_*", "by_titel", "--json"], { cwd: p.root });
    expect(glob.json.problems[0].fix.command).toBe("croft validate 'open_*' by_title");
  });

  test("codeChanged against the catalog's code hash, and croft preview of what changed as the next step", async () => {
    const p = makeProject({
      files: { "assets/github_issues.ts": ISSUES_TS, "assets/open_issues.sql": "SELECT id, title FROM github_issues\n" },
    });
    catalog(p, [ISSUES_BUILT]);
    const first = await check(p);
    const hash = (name: string) => first.data.assets.find((a) => a.name === name);
    expect(hash("github_issues")!.codeChanged).toBe(true);        // hash-1 is not its code's hash
    expect(hash("open_issues")!.codeChanged).toBe(false);         // never built
    const r = await cli(["validate", "--json"], { cwd: p.root });
    expect(r.json.next).toEqual([{ command: "croft preview github_issues", reason: "see what the changed code builds before running it" }]);
  });

  test("a code hash that changed only because croft.json's timezone did is no code change", async () => {
    const p = makeProject({ timezone: "UTC", files: { "assets/github_issues.ts": ISSUES_TS, "assets/open_issues.sql": "SELECT id, title FROM github_issues\n" } });
    const inLA = await resolveProject({ root: p.root, timezone: "America/Los_Angeles" });
    const hashIn = (name: string) => inLA.assets.find((a) => a.name === name)!.codeHash!;
    catalog(p, [
      { ...ISSUES_BUILT, codeHash: hashIn("github_issues") },
      { ...ISSUES_BUILT, asset: "open_issues", kind: "sql", codeHash: hashIn("open_issues"), columns: [col("id", "BIGINT"), col("title", "VARCHAR")] },
    ]);
    const r = await check(p);
    expect(r.data.assets.map((a) => [a.name, a.codeChanged])).toEqual([["github_issues", false], ["open_issues", false]]);
  });

  test("never opens the warehouse or creates anything: a file that is no database, and a locked one", async () => {
    const p = makeProject({
      files: { "assets/github_issues.ts": ISSUES_TS, "assets/open_issues.sql": "SELECT id, title FROM github_issues\n" },
    });
    catalog(p, [ISSUES_BUILT]);
    writeFileSync(p.database, "not a database");
    const before = readdirSync(p.root, { recursive: true }).map(String).filter((f) => !f.startsWith("node_modules")).sort();
    const r = await cli(["validate", "--json"], { cwd: p.root });
    expect(r.exit).toBe(0);
    expect(r.json.problems).toEqual([]);
    expect(readdirSync(p.root, { recursive: true }).map(String).filter((f) => !f.startsWith("node_modules")).sort()).toEqual(before);

    // A fresh project: no runs.sqlite is created.
    const fresh = makeProject({ files: { "assets/github_issues.ts": ISSUES_TS } });
    expect((await cli(["validate", "--json"], { cwd: fresh.root })).exit).toBe(0);
    expect(existsSync(join(fresh.stateDir, "runs.sqlite"))).toBe(false);
  });

  test("an empty project points at the ingest templates", async () => {
    const p = makeProject();
    const r = await cli(["validate", "--json"], { cwd: p.root });
    expect(r.exit).toBe(0);
    expect(r.json.data).toEqual({ order: [], assets: [] });
    expect(r.json.next).toEqual([{ command: "croft new --list", reason: "assets/ has no assets yet; start from a template" }]);
  });

  test("human output: checked N assets, each problem with its fix or next step, then the counts (§4.2)", async () => {
    const p = makeProject({
      files: {
        "assets/github_issues.ts": ISSUES_TS,
        "assets/stripe_charges.ts": CHARGES_TS,
        "assets/open_issues.sql": "-- key: id\nSELECT id, creatd_at FROM github_issues\n",
        "assets/daily_revenue.sql": "SELECT sum(amount) AS revenue FROM stripe_charges\n",
      },
    });
    catalog(p, [ISSUES_BUILT]);
    // The registry shows validate's problems in its own layout (humanShowsProblems, requested of the registry).
    const commands: Command[] = COMMANDS.map((c) => (c.name !== "validate" ? c : {
      ...c, humanShowsProblems: true, load: async () => ({ ...(await c.load!()), humanShowsProblems: true }),
    }));
    const r = await cli(["validate"], { cwd: p.root, commands });
    expect(r.exit).toBe(2);
    const lines = r.stdout.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^checked 4 assets in \d+(\.\d+)? (ms|s)$/);
    expect(r.stdout).toContain([
      "error UNKNOWN_COLUMN  assets/open_issues.sql:2:12",
      "      Referenced column \"creatd_at\" not found in FROM clause.",
    ].join("\n"));
    expect(r.stdout).toContain("      fix: replace creatd_at with created_at on line 2");
    expect(r.stdout).toContain([
      "info  INPUT_NOT_BUILT  assets/daily_revenue.sql",
      "      columns of stripe_charges are unknown until it has run or been previewed; bind check skipped",
      "      next: croft preview stripe_charges",
    ].join("\n"));
    expect(lines.slice(-2)).toEqual(["1 error, 0 warnings, 1 info", "next: croft validate  # re-check after the edit"]);
    expect(r.stdout.match(/UNKNOWN_COLUMN/g)).toHaveLength(1);
  });

  test("a scheduled ingest shows its cron form and next three fire times in the project time zone (§8)", async () => {
    const p = makeProject({
      files: {
        "assets/github_issues.ts": `import { ingest } from "@zabaca/croft";
export default ingest({ key: "id", schedule: "daily at 02:30", async *rows() { yield []; } });
`,
        "assets/stripe_charges.ts": CHARGES_TS,
        "assets/open_issues.sql": "SELECT id FROM github_issues\n",
      },
    });
    // The day before Los Angeles springs forward: 02:30 on 2026-03-08 does not exist, so it fires at 03:00.
    const env = { CROFT_NOW: "2026-03-07T12:00:00-08:00" };
    const r = await cli(["validate", "--json"], { cwd: p.root, env });
    const byName = (name: string) => r.json.data.assets.find((a: { name: string }) => a.name === name);
    expect(byName("github_issues").schedule).toEqual({
      text: "daily at 02:30", cron: "30 2 * * *",
      next: ["2026-03-08T03:00:00-07:00", "2026-03-09T02:30:00-07:00", "2026-03-10T02:30:00-07:00"],
    });
    expect(byName("stripe_charges").schedule).toBeUndefined();
    expect(byName("open_issues").schedule).toBeUndefined();
    const human = await cli(["validate"], { cwd: p.root, env });
    expect(human.stdout.split("\n")[1]).toBe("github_issues: daily at 02:30 (cron 30 2 * * *); next 2026-03-08 03:00, 2026-03-09 02:30, 2026-03-10 02:30");

    // Several fires a day write the date once.
    const q = makeProject({ files: { "assets/stripe_charges.ts": CHARGES_TS.replace('key: "id",', 'key: "id", schedule: "every hour",') } });
    const hourly = await cli(["validate"], { cwd: q.root, env });
    expect(hourly.stdout).toContain("stripe_charges: every hour (cron 0 * * * *); next 2026-03-07 13:00, 14:00, 15:00");
  });

  test("a schedule croft does not read is SCHEDULE_INVALID with the phrase it is closest to as an edit", async () => {
    const p = makeProject({
      files: {
        "assets/github_issues.ts": `import { ingest } from "@zabaca/croft";
export default ingest({
  key: "id",
  schedule: "weekdays at 9",
  async *rows() { yield []; },
});
`,
      },
    });
    const r = await cli(["validate", "--json"], { cwd: p.root });
    expect(r.exit).toBe(2);
    expect(r.json.problems).toMatchObject([{
      code: "SCHEDULE_INVALID", asset: "github_issues", file: "assets/github_issues.ts", line: 4,
      message: 'schedule "weekdays at 9": 9 could be 09:00 or 21:00', hint: 'did you mean "weekdays at 09:00"?',
      fix: { kind: "edit", replace: { from: "weekdays at 9", to: "weekdays at 09:00" } },
    }]);
  });

  test("human() on its own: a clean project, and --types", () => {
    const ctx = { startedAt: performance.now(), render: { color: false } } as never;
    const clean = validate.human!({ data: { order: ["a"], assets: [{ name: "a", kind: "sql", inputs: [], outputColumns: [], behavior: "replace", codeChanged: false }] }, problems: [], next: [] }, ctx);
    expect(clean).toMatch(/^checked 1 asset in \d+ ms\n0 errors, 0 warnings$/);
    const typed = validate.human!({ data: { order: [], assets: [], types: { status: "failed", errors: 2 } }, problems: [], next: [] }, ctx);
    expect(typed!.split("\n")[1]).toBe("types: 2 errors (tsc --noEmit)");
  });
});

describe("--types", () => {
  /** node_modules as bun install leaves it: .bin/tsc linked to typescript's, and Bun's types. */
  function withTypescript(p: TestProject): void {
    const nm = join(p.root, "node_modules");
    symlinkSync(join(PKG, "node_modules", "typescript"), join(nm, "typescript"));
    mkdirSync(join(nm, "@types"), { recursive: true });
    symlinkSync(join(PKG, "node_modules", "@types", "bun"), join(nm, "@types", "bun"));
    mkdirSync(join(nm, ".bin"), { recursive: true });
    symlinkSync(join("..", "typescript", "bin", "tsc"), join(nm, ".bin", "tsc"));
    writeFileSync(join(p.root, "tsconfig.json"), tsconfigJson());
  }

  test("the project's own tsc --noEmit: each type error a problem at its file and line", async () => {
    const p = makeProject({
      files: {
        "assets/typed.ts": `import { ingest } from "@zabaca/croft";\nconst n: number = "one";\nexport default ingest({ async *rows() { yield [{ n }]; } });\n`,
      },
    });
    withTypescript(p);
    const r = await cli(["validate", "--types", "--json"], { cwd: p.root, env: { PATH: process.env.PATH } });
    expect(r.exit).toBe(2);
    expect(r.json.data.types).toEqual({ status: "failed", errors: 1 });
    expect(r.json.problems).toEqual([expect.objectContaining({
      code: "ASSET_INVALID", severity: "error", asset: "typed", file: "assets/typed.ts", line: 2, column: 7,
      message: expect.stringContaining("TS2322: Type 'string' is not assignable to type 'number'."),
    })]);

    writeFiles(p.root, { "assets/typed.ts": `import { ingest } from "@zabaca/croft";\nconst n: number = 1;\nexport default ingest({ async *rows() { yield [{ n }]; } });\n` });
    const ok = await cli(["validate", "--types", "--json"], { cwd: p.root });
    expect(ok.exit).toBe(0);
    expect(ok.json.data.types).toEqual({ status: "ok", errors: 0 });
  }, 60_000);

  test("no tsc in the project: an info problem and a skip, nothing installed", async () => {
    const p = makeProject({ files: { "assets/github_issues.ts": ISSUES_TS } });
    const r = await cli(["validate", "--types", "--json"], { cwd: p.root });
    expect(r.exit).toBe(0);
    expect(r.json.data.types).toEqual({ status: "skipped", errors: 0 });
    expect(r.json.problems).toEqual([expect.objectContaining({ severity: "info", message: expect.stringContaining("node_modules/.bin/tsc") })]);
    expect(existsSync(join(p.root, "node_modules", ".bin"))).toBe(false);
    // Without --types, no types field.
    expect((await cli(["validate", "--json"], { cwd: p.root })).json.data.types).toBeUndefined();
  });

  test("parseTsc: located and project-wide diagnostics, continuation lines", () => {
    expect(parseTsc([
      "assets/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      "lib/b.ts(10,1): error TS2345: Argument of type 'X' is not assignable to parameter of type 'Y'.",
      "  Property 'z' is missing in type 'X'.",
      "error TS5083: Cannot read file '/x/tsconfig.json'.",
    ].join("\n"))).toEqual([
      { file: "assets/a.ts", line: 3, column: 7, severity: "error", code: "TS2322", message: "Type 'string' is not assignable to type 'number'." },
      { file: "lib/b.ts", line: 10, column: 1, severity: "error", code: "TS2345", message: "Argument of type 'X' is not assignable to parameter of type 'Y'.\nProperty 'z' is missing in type 'X'." },
      { severity: "error", code: "TS5083", message: "Cannot read file '/x/tsconfig.json'." },
    ]);
  });
});

describe("ASSET_RENAMED (§6): a file renamed outside croft", () => {
  test("a never-built asset with an orphan table's code is an error whose fix is croft rename; other code is not", async () => {
    const p = makeProject({ files: { "assets/daily.sql": "-- key: d\nSELECT 1 AS d\n", "assets/other.sql": "SELECT 2 AS d\n" } });
    const hash = (await resolveProject({ root: p.root, timezone: p.project.timezone })).assets.find((a) => a.name === "daily")!.codeHash!;
    catalog(p, [{ ...ISSUES_BUILT, asset: "daily", kind: "sql", write: "replace", key: ["d"], cursor: null, columns: [col("d", "INTEGER")], codeHash: hash, rows: 7 }]);
    renameSync(join(p.root, "assets/daily.sql"), join(p.root, "assets/per_day.sql"));

    const r = await cli(["validate", "--json"], { cwd: p.root });
    expect(r.exit).toBe(2);
    expect(r.json.problems).toEqual([expect.objectContaining({
      severity: "error", code: "ASSET_RENAMED", asset: "per_day", file: "assets/per_day.sql",
      message: "assets/per_day.sql has never been built, and its code is the code that built daily (7 rows), whose asset file is gone: daily was renamed outside croft",
      fix: { kind: "command", description: "adopt daily's table and state as per_day", command: "croft rename daily per_day" },
    })]);
    // Only for the selection.
    expect((await cli(["validate", "other", "--json"], { cwd: p.root })).json.problems).toEqual([]);
    expect((await cli(["validate", "per_day", "--json"], { cwd: p.root })).json.problems.map((x: { code: string }) => x.code)).toEqual(["ASSET_RENAMED"]);
  });
});

// §6 "Behavior changes": a changed key, write mode or cursor field fails the run's step before it fetches; an append
// ingest gaining a key is converted in place after a confirmation. validate says so first, from the catalog mirror.
describe("INGEST_CONFIG_CHANGED (§6): an ingest's code changed how its stored rows are written", () => {
  const EVENTS_TS = (config: string) => `import { ingest } from "@zabaca/croft";
export default ingest({ ${config} async *rows() { yield []; } });
`;
  const EVENTS_BUILT: CatalogAsset = {
    ...ISSUES_BUILT, asset: "events", write: "append", key: [], rows: 40, columns: [col("seq", "BIGINT"), col("_loaded_at", "TIMESTAMPTZ", { sourceName: null })],
    cursor: { field: "seq", value: "40", type: "integer", unit: null }, codeHash: "older-code",
  };
  const rebuild = (asset: string) => `croft run ${asset} --rebuild refetches everything under the new rules (its table goes to the trash first, and it asks for confirmation)`;

  test("a changed key: an error with the run's fixes, exit 2; the same key again says nothing", async () => {
    const p = makeProject({ files: { "assets/github_issues.ts": ISSUES_TS.replace('key: "id"', 'key: "number"') } });
    catalog(p, [ISSUES_BUILT]);
    const r = await check(p);
    expect(r.problems).toEqual([expect.objectContaining({
      code: "INGEST_CONFIG_CHANGED", severity: "error", asset: "github_issues", file: "assets/github_issues.ts",
      message: "github_issues's 3 stored rows were written as merge by id, but its code now says merge by number (key: id → number); croft does not rewrite stored rows on its own",
      hint: `put the key back as it was in assets/github_issues.ts, or ${rebuild("github_issues")}`,
      effect: "croft run github_issues fails before it fetches anything",
      fix: { kind: "edit", description: "put the key back as it was (key: id → number)", file: "assets/github_issues.ts" },
    })]);
    expect(r.problems[0]!.details!.fixes).toEqual([
      { kind: "edit", description: "put the key back as it was (key: id → number)", file: "assets/github_issues.ts" },
      { kind: "manual", requiresHuman: true, description: `ask the user whether to refetch from the source: ${rebuild("github_issues")}` },
    ]);
    const out = await cli(["validate", "--json"], { cwd: p.root });
    expect(out.exit).toBe(2);
    expect(out.json.next).toEqual([{ command: "croft validate", reason: "re-check after the edit" }]);
    // The rebuild asks first: never in next.
    expect(JSON.stringify(out.json.next)).not.toContain("--rebuild");

    // The key it was built with (a new project: an asset module, once imported, stays as it was in this process).
    const same = makeProject({ files: { "assets/github_issues.ts": ISSUES_TS } });
    catalog(same, [ISSUES_BUILT]);
    expect(codes((await check(same)).problems)).toEqual([]);
  });

  test("a key added to an append ingest: a warning (the run asks to convert in place), with the conversion as a third fix", async () => {
    const p = makeProject({ files: { "assets/events.ts": EVENTS_TS(`key: "id", write: "append", incremental: "seq",`) } });
    catalog(p, [EVENTS_BUILT]);
    const r = await check(p);
    expect(r.problems).toEqual([expect.objectContaining({
      code: "INGEST_CONFIG_CHANGED", severity: "warning", asset: "events",
      message: "events now has the key id, but its 40 stored rows were appended without one: croft run events counts the stored rows with the same id and asks before converting them in place (it keeps the latest row of each id, and the table goes to the trash first)",
    })]);
    expect((r.problems[0]!.details!.fixes as unknown[]).at(-1)).toEqual({
      kind: "manual", requiresHuman: true,
      description: "ask the user whether to convert in place: croft run events asks for confirmation, moves the table to the trash first, then keeps the latest row of each id",
    });
    expect((await cli(["validate", "--json"], { cwd: p.root })).exit).toBe(0);
    // A lookback is no behavior change (§6: it applies directly).
    const lookback = makeProject({ files: { "assets/events.ts": EVENTS_TS(`write: "append", incremental: { field: "seq", lookback: "1 day" },`) } });
    catalog(lookback, [{ ...EVENTS_BUILT, cursor: { field: "seq", value: "2026-09-01T00:00:00Z", type: "timestamp", unit: null } }]);
    expect(codes((await check(lookback)).problems)).toEqual([]);
  });
});

describe("the CA files a lake's settings name (the second real-lake trial)", () => {
  const lakeBlock = (over: { catalog?: Record<string, unknown>; bucket?: Record<string, unknown> }) => ({
    timezone: "UTC",
    lake: {
      catalog: { kind: "postgres", host: "db.example.com", database: "croft_lake", writer: { user: "w", passwordSecret: "P1" }, reader: { user: "r", passwordSecret: "P2" }, ...over.catalog },
      bucket: { name: "my-bucket", folder: "f", writer: { keyIdSecret: "K1", secretKeySecret: "K2" }, reader: { keyIdSecret: "K3", secretKeySecret: "K4" }, ...over.bucket },
    },
  });
  const problemsOf = (over: Parameters<typeof lakeBlock>[0], root: string) => {
    const r = validateConfig(lakeBlock(over));
    if (!r.ok) throw new Error(JSON.stringify(r.issues));
    return lakeFileProblems(r.config, root, ProjectEnv.load(root, {}));
  };

  test("a catalog CA file that is not there is CONFIG_INVALID, and one that is there is not", () => {
    const p = makeProject({ files: { "certs/ca.pem": "-----BEGIN CERTIFICATE-----\n" } });
    const missing = problemsOf({ catalog: { sslMode: "verify-full", sslRootCert: "certs/nowhere.pem" } }, p.root);
    expect(missing).toEqual([expect.objectContaining({ code: "CONFIG_INVALID", severity: "error", message: expect.stringContaining('"lake.catalog.sslRootCert" is "certs/nowhere.pem", which is not a file') })]);
    expect(problemsOf({ catalog: { sslMode: "verify-full", sslRootCert: "certs/ca.pem" } }, p.root)).toEqual([]);
  });

  test("the store's CA file is checked the same way; a lake that names none is not asked about a bundle (that is doctor's line)", () => {
    const p = makeProject({});
    expect(problemsOf({ bucket: { sslRootCert: "certs/store.pem" } }, p.root)).toEqual([expect.objectContaining({ code: "CONFIG_INVALID", message: expect.stringContaining('"lake.bucket.sslRootCert"') })]);
    expect(problemsOf({}, p.root)).toEqual([]);
    const both = problemsOf({ catalog: { sslMode: "verify-full", sslRootCert: "a.pem" }, bucket: { sslRootCert: "b.pem" } }, p.root);
    expect(both.map((x) => x.code)).toEqual(["CONFIG_INVALID", "CONFIG_INVALID"]);
  });
});

// ---------------------------------------------------------------------------------------------------------

describe("the bind check over assets never built (declared columns)", () => {
  const ORDERS_TS = `import { ingest } from "@zabaca/croft";
export default ingest({ key: "id", columns: { customer: "VARCHAR", amount: "DECIMAL(10,2)", placed_at: "TIMESTAMPTZ" }, async *rows() { yield []; } });
`;
  const DAILY = "-- check: revenue >= 0\nSELECT placed_at::DATE AS day, sum(amount) AS revenue FROM orders GROUP BY day\n";
  const REGIONS_TS = `import { ingest } from "@zabaca/croft";
export default ingest({ key: "id", columns: { id: "BIGINT", customer: "VARCHAR" }, async *rows() { yield []; } });
`;
  const project = (files: Record<string, string>) => makeProject({ files: { "assets/orders.ts": ORDERS_TS, ...files } });
  const found = (r: Awaited<ReturnType<typeof check>>, asset: string) =>
    r.problems.filter((p) => p.asset === asset && p.severity !== "info").map((p) => [p.code, p.severity]);
  const outputs = (r: Awaited<ReturnType<typeof check>>, asset: string) =>
    r.data.assets.find((a) => a.name === asset)!.outputColumns?.map((c) => c.name) ?? null;

  test("SQL over an ingest that declares columns binds, and so does SQL over that", async () => {
    const p = project({ "assets/daily.sql": DAILY, "assets/top.sql": "SELECT day, revenue FROM daily WHERE revenue > 10\n" });
    const r = await check(p);
    expect(codes(r.problems)).not.toContain("INPUT_NOT_BUILT");
    expect(r.problems.filter((x) => x.severity !== "info")).toEqual([]);
    expect(outputs(r, "daily")).toEqual(["day", "revenue"]);
    expect(outputs(r, "top")).toEqual(["day", "revenue"]);
  });

  test("a column missing from SQL over SQL is an error, with its fix: the SELECT before it says what there is", async () => {
    const p = project({
      "assets/daily.sql": DAILY,
      "assets/top.sql": "SELECT day, revenu FROM daily\n",
      "assets/bad_check.sql": "-- check: reveue >= 0\nSELECT day, revenue FROM daily\n",
    });
    const r = await check(p);
    expect(found(r, "top")).toEqual([["UNKNOWN_COLUMN", "error"]]);
    expect(r.problems.find((x) => x.asset === "top")!.fix).toMatchObject({ kind: "edit", replace: { from: "revenu", to: "revenue" } });
    expect(found(r, "bad_check")).toEqual([["UNKNOWN_COLUMN", "error"]]);
  });

  test("a misspelling of a declared column is a warning with no edit: the source may send it", async () => {
    const p = project({ "assets/daily.sql": "SELECT custmer, amount FROM orders\n", "assets/next.sql": "SELECT amount FROM daily\n" });
    const r = await check(p);
    expect(found(r, "daily")).toEqual([["UNKNOWN_COLUMN", "warning"]]);
    const w = r.problems.find((x) => x.asset === "daily")!;
    expect(w.fix).toBeUndefined();
    expect(w.message).toContain("declared columns of orders");
    expect(w.hint).toContain('did you mean "customer"');
    expect(w.hint).toContain("assets/orders.ts");
    // What daily gives is unknown, so its reader waits, as before.
    const waits = r.problems.find((x) => x.asset === "next")!;
    expect([waits.code, waits.severity]).toEqual(["INPUT_NOT_BUILT", "info"]);
    expect(waits.message).toContain("orders");
  });

  test("a column that resembles no declared one is one the source may well send: info, as before", async () => {
    const p = project({ "assets/a.sql": "SELECT coupon_code FROM orders\n", "assets/b.sql": "SELECT meta.name AS n FROM orders\n" });
    const r = await check(p);
    expect(found(r, "a")).toEqual([]);
    expect(found(r, "b")).toEqual([]);
    const note = r.problems.find((x) => x.asset === "a")!;
    expect([note.code, note.severity]).toEqual(["INPUT_NOT_BUILT", "info"]);
    expect(note.message).toContain('"coupon_code" is not among the declared columns of orders');
  });

  test("SQL that passes its input's columns on stays open: what reads it gets warnings, not errors", async () => {
    const p = project({
      "assets/everything.sql": "SELECT * FROM orders\n",
      "assets/whole.sql": "SELECT to_json(o) AS j, o AS s FROM orders o\n",
      "assets/picked.sql": "SELECT COLUMNS('am.*') FROM orders\n",
      "assets/reads_all.sql": "SELECT amout FROM all_orders\n",
    });
    writeFiles(p.root, { "assets/all_orders.sql": "SELECT * EXCLUDE (customer) FROM orders\n" });
    const r = await check(p);
    expect(found(r, "reads_all")).toEqual([["UNKNOWN_COLUMN", "warning"]]);
    expect([outputs(r, "everything"), outputs(r, "picked"), outputs(r, "all_orders")]).toEqual([null, null, null]);
    // A whole row as one value: the names are certain, whatever its type holds.
    expect(outputs(r, "whole")).toEqual(["j", "s"]);
  });

  test("a key the ingest does not declare is there, and its guessed type makes no error", async () => {
    const p = project({ "assets/ids.sql": "SELECT id FROM orders\n", "assets/next.sql": "SELECT id + 1 AS n FROM ids\n" });
    const r = await check(p);
    expect(r.problems.filter((x) => x.severity === "error")).toEqual([]);
    expect(outputs(r, "ids")).toEqual(["id"]);
  });

  test("a type that does not fit is a warning at any depth over a never-built input, in a check too", async () => {
    // `id` is not in columns, so VARCHAR is a guess from its name: the run finds numbers and sums them.
    const p = project({
      "assets/ids.sql": "SELECT id FROM orders\n",
      "assets/mid.sql": "-- check: sum(code) > 0\nSELECT id AS code FROM ids\n",
      "assets/last.sql": "SELECT sum(code) AS total FROM mid\n",
    });
    const r = await check(p);
    expect(r.problems.filter((x) => x.severity === "error")).toEqual([]);
    expect(r.problems.find((x) => x.asset === "last")).toMatchObject({ severity: "warning" });
    expect(r.problems.find((x) => x.asset === "mid")).toMatchObject({ severity: "warning" });
  });

  test("a star of any form passes on what the source may send, so its reader is not told a column is missing", async () => {
    const p = project({
      "assets/times.sql": "SELECT * LIKE '%_at' FROM orders\n",
      "assets/seen.sql": "SELECT shipped_at FROM times\n",
      "assets/bare.sql": "FROM orders\n",
      "assets/seen_bare.sql": "SELECT coupon FROM bare\n",
    });
    const r = await check(p);
    expect(found(r, "seen")).toEqual([]);
    expect(found(r, "seen_bare")).toEqual([]);
    expect([outputs(r, "times"), outputs(r, "bare")]).toEqual([null, null]);
  });

  test("a column an alias stands in for, until the source sends it, makes no error downstream", async () => {
    // The source sends `day`, so `day + 1` is that column; with nothing built it reads as the alias, a timestamp.
    const p = project({
      "assets/days.sql": "SELECT placed_at AS day, day + INTERVAL 1 DAY AS nxt FROM orders\n",
      "assets/sum.sql": "SELECT sum(nxt) AS n FROM days\n",
    });
    const r = await check(p);
    expect(r.problems.filter((x) => x.severity === "error")).toEqual([]);
    expect(found(r, "sum")).toEqual([["QUERY_FAILED", "warning"]]);
  });

  test("a type error over declared columns is a warning, and an error no column could fix stays one", async () => {
    const p = project({ "assets/sum.sql": "SELECT sum(customer) AS n FROM orders\n", "assets/syntax.sql": "SELECT amount FROM FROM orders\n" });
    const r = await check(p);
    expect(found(r, "sum")).toEqual([["QUERY_FAILED", "warning"]]);
    expect(found(r, "syntax")).toEqual([["SQL_SYNTAX", "error"]]);
  });

  test("two columns of one name from a star are a warning: a declared column the source never sends is not there", async () => {
    const p = project({
      "assets/regions.ts": REGIONS_TS,
      "assets/joined.sql": "SELECT o.*, r.* FROM orders o, regions r\n",
      "assets/added.sql": "SELECT *, NULL::DATE AS shipped_on, NULL::VARCHAR AS customer FROM orders\n",
      "assets/named.sql": "SELECT amount AS x, customer AS x FROM orders\n",
    });
    const r = await check(p);
    // `id` and `customer`, once from each.
    expect(found(r, "joined")).toEqual([["DUPLICATE_OUTPUT_COLUMN", "warning"], ["DUPLICATE_OUTPUT_COLUMN", "warning"]]);
    expect(found(r, "added")).toEqual([["DUPLICATE_OUTPUT_COLUMN", "warning"]]);
    expect(r.problems.find((x) => x.asset === "added")!.message).toContain("declared columns of orders");
    expect(found(r, "named")).toEqual([["DUPLICATE_OUTPUT_COLUMN", "error"]]);
  });

  test("columns expanded from a whole row are what the source sends, as a star's are", async () => {
    const p = project({
      "assets/spread.sql": "SELECT unnest(orders) FROM orders\n",
      "assets/seen_spread.sql": "SELECT coupon FROM spread\n",
      "assets/held.sql": "SELECT o AS r FROM orders o\n",
      "assets/opened.sql": "SELECT r.* FROM held\n",
      "assets/seen_opened.sql": "SELECT coupon FROM opened\n",
      "assets/unnested.sql": "SELECT unnest(r) FROM held\n",
      "assets/seen_unnested.sql": "SELECT coupon FROM unnested\n",
    });
    const r = await check(p);
    expect(r.problems.filter((x) => x.severity === "error")).toEqual([]);
    expect([outputs(r, "spread"), outputs(r, "opened"), outputs(r, "unnested")]).toEqual([null, null, null]);
    expect(outputs(r, "held")).toEqual(["r"]);
  });

  test("an ingest that declares no columns is as unknown as before", async () => {
    const p = makeProject({ files: { "assets/charges.ts": CHARGES_TS, "assets/x.sql": "SELECT anything FROM charges\n" } });
    const r = await check(p);
    expect(codes(r.problems)).toEqual(["INPUT_NOT_BUILT"]);
  });
});
