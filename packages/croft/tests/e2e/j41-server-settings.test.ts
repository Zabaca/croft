// Journey 41: one project, two machines (D214). croft.server.json lies over croft.json when CROFT_ENV=server; the real CLI
// throughout, off a TTY, so each run detaches and its child has to get CROFT_ENV too.
//   a. a file project: each environment builds into its own warehouse and state folder, and status and doctor say which
//      settings they run with;
//   b. what is refused under CROFT_ENV: a missing file, move-to-lake, and a scheduler job that would not pass it on;
//   c. a lake project: each environment reaches its own lake (its own catalog database and bucket folder);
//   d. another catalog database over the same bucket folder makes no lake there, so neither side's orphan cleanup can
//      delete the other's files; a creation that failed is tried again; a move refuses a used folder before it starts; a lake
//      without its marker gets it from a maintenance pass; a key that may not list is told so.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lakeRigReady } from "../../src/db/lake-testkit.ts";
import { cleanupAll, fileOnly, initProject, LAKE, lakeRig, type Project, show, tempDir } from "./harness.ts";

afterAll(cleanupAll);

const SERVER = { env: { CROFT_ENV: "server" } };

const WHERE = `import { ingest } from "@zabaca/croft";
export default ingest({
  description: "which machine built this",
  key: "id",
  write: "replace",
  async *rows() {
    yield [{ id: 1, built_on: process.env.CROFT_ENV ?? "laptop" }];
  },
});
`;

const builtOn = async (p: Project, o: { env?: Record<string, string> } = {}) => {
  const r = await p.json(["query", "SELECT built_on FROM built"], o);
  if (r.code !== 0) throw new Error(show(r));
  return r.json.data.rows.map((x: { built_on: string }) => x.built_on);
};

const run = async (p: Project, o: { env?: Record<string, string> } = {}) => {
  const r = await p.json(["run"], o);
  if (r.code !== 0) throw new Error(show(r));
};

async function builtProject(): Promise<Project> {
  const { project } = await initProject();
  project.write("assets/built.ts", WHERE);
  return project;
}

describe("journey 41: settings per machine", () => {
  fileOnly("each environment has its own warehouse file")("a file project runs on its own settings in each environment", async () => {
    const p = await builtProject();
    await run(p);
    const config = JSON.parse(p.read("croft.json"));
    p.write("croft.server.json", JSON.stringify({ database: "server.duckdb", stateDir: ".croft-server", concurrency: 1 }));

    const before = await p.json(["status"], SERVER);
    expect(before.json.data.assets[0]).toMatchObject({ asset: "built", status: "never_run" });
    await run(p, SERVER);

    expect(await builtOn(p)).toEqual(["laptop"]);
    expect(await builtOn(p, SERVER)).toEqual(["server"]);
    expect(p.exists("server.duckdb")).toBe(true);
    expect(JSON.parse(p.read("croft.json"))).toEqual(config);

    const laptop = await p.json(["status"]);
    expect(laptop.json.data.settings).toBeUndefined();
    const server = await p.json(["status"], SERVER);
    expect(server.json.data.settings).toEqual({ env: "server", file: "croft.server.json" });
    expect((await p.croft(["status"], SERVER)).stdout).toContain("Settings: croft.json with croft.server.json over it (CROFT_ENV=server)");

    const doctor = await p.json(["doctor"], SERVER);
    const line = doctor.json.data.checks.find((c: { id: string }) => c.id === "config");
    expect(line.text).toContain("croft.json with croft.server.json over it (CROFT_ENV=server)");
    expect(line.details).toEqual({ settings: { env: "server", file: "croft.server.json" } });
  }, 120_000);

  // A croft.json that 0.5.2 accepted goes on running, warned; moving the folder and then the line keeps its history.
  test("a state folder croft uses itself is warned about, and can be moved without losing the history", async () => {
    const p = await builtProject();
    const config = JSON.parse(p.read("croft.json"));
    p.write("croft.json", JSON.stringify({ ...config, stateDir: ".croft/logs" }));
    const codes = (r: Awaited<ReturnType<Project["json"]>>) => ((r.json as { problems?: { code: string }[] }).problems ?? []).map((x) => x.code);

    const ran = await p.json(["run"]);
    expect(ran.code).toBe(0);
    expect(codes(ran)).toContain("STATE_DIR_RESERVED");
    expect(codes(await p.json(["status"]))).toContain("STATE_DIR_RESERVED");
    const doctor = await p.json(["doctor"]);
    expect(doctor.json.data.checks.find((c: { id: string }) => c.id === "config.stateDir")).toMatchObject({ status: "warn" });

    mkdirSync(join(p.root, ".croft/env"), { recursive: true });
    renameSync(join(p.root, ".croft/logs"), join(p.root, ".croft/env/default"));
    p.write("croft.json", JSON.stringify({ ...config, stateDir: ".croft/env/default" }));
    const moved = await p.json(["status"]);
    expect(codes(moved)).not.toContain("STATE_DIR_RESERVED");
    expect(moved.json.data.assets.find((a: { asset: string }) => a.asset === "built").status).not.toBe("never_run");
  }, 120_000);

  test("what is refused under CROFT_ENV", async () => {
    const p = await builtProject();

    const missing = await p.json(["status"], SERVER);
    expect(missing.code).not.toBe(0);
    expect(missing.json.problems[0]).toMatchObject({ code: "CONFIG_INVALID", file: "croft.server.json" });
    expect(missing.json.problems[0].message).toContain("there is no croft.server.json");
    const doctor = await p.json(["doctor"], SERVER);
    expect(doctor.json.data.checks.find((c: { id: string }) => c.id === "config").text).toStartWith("croft.server.json: CROFT_ENV is \"server\"");

    p.write("croft.server.json", "{}");
    const move = await p.json(["move-to-lake"], SERVER);
    expect(move.json.problems[0]).toMatchObject({ code: "USAGE_ERROR" });
    expect(move.json.problems[0].message).toContain("CROFT_ENV");

    const home = tempDir();
    const schedule = await p.json(["schedule", "on"], { env: { CROFT_ENV: "server", HOME: home, CROFT_HOME: join(home, ".croft") } });
    expect(schedule.json.problems[0]).toMatchObject({ code: "USAGE_ERROR" });
    expect(schedule.json.problems[0].message).toContain("does not pass CROFT_ENV");
  }, 60_000);

  const ready = lakeRigReady();
  const lakes = !LAKE && ready.ready ? test : test.skip;
  lakes("a lake project reaches its own lake in each environment [slow]", async () => {
    const rig = await lakeRig();
    const [laptop, server] = [await rig.lake(), await rig.lake()];
    const p = await builtProject();
    p.write("croft.json", JSON.stringify({ timezone: "America/Los_Angeles", lake: laptop.block }));
    p.write(".env", Object.entries(laptop.env).map(([k, v]) => `${k}=${v}\n`).join(""));
    const { catalog, bucket } = server.block as { catalog: { database: string }; bucket: { folder: string } };
    p.write("croft.server.json", JSON.stringify({ stateDir: ".croft-server", lake: { catalog: { database: catalog.database }, bucket: { folder: bucket.folder } } }));

    // Outside a lake run the harness passes no extension folder on (j36 does the same).
    const extensions = { CROFT_EXTENSION_DIR: ready.ready ? ready.dir : "" };
    const here = { env: extensions }, there = { env: { ...extensions, ...SERVER.env } };
    await run(p, here);
    await run(p, there);
    expect(await builtOn(p, here)).toEqual(["laptop"]);
    expect(await builtOn(p, there)).toEqual(["server"]);
    expect((await p.json(["status"], here)).json.database).toContain(laptop.folder);
    expect((await p.json(["status"], there)).json.database).toContain(server.folder);
  }, 180_000);
});

/** `rows` rows: past DuckLake's inlining limit of 10 they are a file in the bucket, up to it they stay in the catalog. */
const counting = (rows: number) => `import { ingest } from "@zabaca/croft";
export default ingest({ key: "id", write: "replace", async *rows() { yield Array.from({ length: ${rows} }, (_, i) => ({ id: i })); } });
`;

describe("journey 41: one bucket folder, one lake", () => {
  const ready = lakeRigReady();
  const lakes = !LAKE && ready.ready ? test : test.skip;
  const extensions = { CROFT_EXTENSION_DIR: ready.ready ? ready.dir : "" };
  const here = { env: extensions }, there = { env: { ...extensions, ...SERVER.env } };
  const files = (dir: string) => (existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".parquet")).sort() : []);

  /** A lake project of `rows` rows, run once, and a second catalog database nobody has used. */
  async function laptopLake(rows: number) {
    const rig = await lakeRig();
    const [laptop, other] = [await rig.lake(), await rig.lake()];
    const { project: p } = await initProject();
    p.remove("assets/example_sales.ts");                 // its rows would be a file of their own
    p.write("assets/counted.ts", counting(rows));
    p.write("croft.json", JSON.stringify({ timezone: "America/Los_Angeles", lake: laptop.block }));
    p.write(".env", Object.entries(laptop.env).map(([k, v]) => `${k}=${v}\n`).join(""));
    const count = async () => {
      const r = await p.json(["query", "SELECT count(*)::INTEGER AS n FROM counted"], here);
      if (r.code !== 0) throw new Error(show(r));
      return r.json.data.rows[0].n as number;
    };
    const database = (other.block as { catalog: { database: string } }).catalog.database;
    return { rig, p, laptop, other, database, count };
  }

  /** `croft maintain --orphans`, three days on, and the confirmation when it asks for one. */
  async function cleanOrphans(p: Project, o: { env: Record<string, string> }) {
    const env = { ...o.env, CROFT_NOW: new Date(Date.now() + 3 * 86_400_000).toISOString() };
    const asked = await p.json(["maintain", "--orphans"], { env });
    if (asked.json.confirmation) await p.json(["confirm", asked.json.confirmation.token], { env });
    return asked;
  }

  lakes("a server file that names only another catalog database makes no lake in the folder, and no data is lost", async () => {
    const { p, laptop, database, count } = await laptopLake(50);
    await run(p, here);
    const stored = files(laptop.files);
    expect(stored.length).toBeGreaterThan(0);
    p.write("croft.server.json", JSON.stringify({ stateDir: ".croft/env/server", lake: { catalog: { database } } }));

    const server = await p.json(["run"], there);
    await cleanOrphans(p, there);
    expect(files(laptop.files)).toEqual(stored);
    expect(await count()).toBe(50);
    expect((await cleanOrphans(p, here)).json.data.orphans.files).toEqual([]);

    expect(server.code).not.toBe(0);
    expect(JSON.stringify(server.json)).toContain("LAKE_CATALOG_MISMATCH");
    expect(JSON.stringify(server.json)).toContain("already holds files");
    const doctor = await p.json(["doctor"], there);
    expect(doctor.json.data.checks.find((c: { id: string }) => c.id === "warehouse")).toMatchObject({ status: "error" });
  }, 240_000);

  lakes("nor over a lake whose rows are all still in its catalog", async () => {
    const { p, laptop, database } = await laptopLake(1);
    await run(p, here);
    expect(files(laptop.files)).toEqual([]);
    p.write("croft.server.json", JSON.stringify({ stateDir: ".croft/env/server", lake: { catalog: { database } } }));
    const server = await p.json(["run"], there);
    expect(server.code).not.toBe(0);
    expect(JSON.stringify(server.json)).toContain("LAKE_CATALOG_MISMATCH");
    await run(p, here);
    expect((await cleanOrphans(p, here)).json.data.orphans.files).toEqual([]);
  }, 240_000);

  // As a lake made before croft wrote the marker is, or one whose creation stopped between the catalog and the marker.
  lakes("a lake without its marker gets it from a maintenance pass, and from nothing else", async () => {
    const { p, laptop, database } = await laptopLake(1);
    await run(p, here);
    const marker = join(laptop.files, "croft-lake.txt");
    rmSync(marker);
    await run(p, here);
    expect(existsSync(marker)).toBe(false);

    const maintained = await p.json(["maintain"], here);
    if (maintained.code !== 0) throw new Error(show(maintained));
    expect(existsSync(marker)).toBe(true);
    p.write("croft.server.json", JSON.stringify({ stateDir: ".croft/env/server", lake: { catalog: { database } } }));
    const server = await p.json(["run"], there);
    expect(JSON.stringify(server.json)).toContain("already holds files");
  }, 240_000);

  lakes("a local lake without its marker gets it with its next write", async () => {
    const { project: p } = await initProject();
    p.write("assets/counted.ts", counting(1));
    const config = JSON.parse(p.read("croft.json"));
    p.write("croft.json", JSON.stringify({ ...config, lake: { catalog: { kind: "sqlite", path: "lake/catalog.sqlite" }, dataPath: "lake/data" } }));
    await run(p, here);
    rmSync(join(p.root, "lake/data/croft-lake.txt"));
    await run(p, here);
    expect(p.exists("lake/data/croft-lake.txt")).toBe(true);
  }, 240_000);

  lakes("a key that may write and not list is told which right it is missing", async () => {
    const { p, laptop, count } = await laptopLake(1);
    const endpoint = (laptop.block as { bucket: { endpoint: string } }).bucket.endpoint;
    const lists = (denied: 0 | 1) => fetch(`http://${endpoint}/__control?denyLists=${denied}`, { method: "POST" });
    await lists(1);
    try {
      const r = await p.json(["run"], here);
      expect(r.code).not.toBe(0);
      const said = JSON.stringify(r.json);
      expect(said).toContain("could not list the lake's folder");
      expect(said).toContain("s3:ListBucket");
    } finally {
      await lists(0);
    }
    await run(p, here);
    expect(await count()).toBe(1);
  }, 240_000);

  lakes("a creation that failed is tried again, over a console's folder placeholder or nothing", async () => {
    const { rig, p, laptop, count } = await laptopLake(50);
    const user = "lakew";
    await rig.pg.sql(`ALTER ROLE ${user} SET default_transaction_read_only = on`);
    try {
      expect((await p.json(["run"], here)).code).not.toBe(0);
    } finally {
      await rig.pg.sql(`ALTER ROLE ${user} RESET default_transaction_read_only`);
    }
    await run(p, here);
    expect(await count()).toBe(50);
    expect(files(laptop.files).length).toBeGreaterThan(0);
    // The lake there is is attached as ever, whatever else the folder holds.
    writeFileSync(join(laptop.files, "note.txt"), "x");
    await run(p, here);
  }, 240_000);

  lakes("move-to-lake refuses a folder that holds files before it changes anything", async () => {
    const rig = await lakeRig();
    const target = await rig.lake();
    const { project: p } = await initProject();
    p.write("assets/counted.ts", counting(50));
    await run(p, here);
    p.write("croft.json", JSON.stringify({ ...JSON.parse(p.read("croft.json")), lake: { ...target.block, enabled: false } }));
    p.write(".env", Object.entries(target.env).map(([k, v]) => `${k}=${v}\n`).join(""));
    mkdirSync(target.files, { recursive: true });
    writeFileSync(join(target.files, "somebody-else.parquet"), "x");

    const r = await p.json(["move-to-lake"], here);
    expect(r.json.problems[0]).toMatchObject({ code: "MOVE_LAKE_NOT_EMPTY" });
    expect(r.json.confirmation).toBeUndefined();
    expect(p.exists(".croft/backups")).toBe(false);
  }, 240_000);
});
