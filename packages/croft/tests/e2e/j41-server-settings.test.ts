// Journey 41: one project, two machines (D214). croft.server.json lies over croft.json when CROFT_ENV=server; the real CLI
// throughout, off a TTY, so each run detaches and its child has to get CROFT_ENV too.
//   a. a file project: each environment builds into its own warehouse and state folder, and status and doctor say which
//      settings they run with;
//   b. what is refused under CROFT_ENV: a missing file, move-to-lake, and a scheduler job that would not pass it on;
//   c. a lake project: each environment reaches its own lake (its own catalog database and bucket folder).
import { afterAll, describe, expect, test } from "bun:test";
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
  lakes("a lake project reaches its own lake in each environment", async () => {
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
