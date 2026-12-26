// The source records through a lake (project/source-hash.ts, D218): a run writes them into _croft.meta, and a machine
// with no history of its own goes by the lake's code hash where its Bun prints another. "Another Bun" as in
// source-hash.test.ts: the lake is given a code hash this one does not print, with the same source and another engine.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { cleanup, cli, writeFiles } from "../cli/commands/inspect-testkit.ts";
import { lakeProject } from "../cli/commands/lake-project-testkit.ts";
import { bookkeepingOf } from "../db/bookkeeping.ts";
import { extensionsReady } from "../db/extension-dir-testkit.ts";
import { lakeOption } from "../db/lake.ts";
import { closeAllWarehouses, DuckWarehouse } from "../db/warehouse.ts";
import { ProjectEnv } from "./env.ts";
import { loadProject } from "./root.ts";
import { SOURCE_KEY, sourceHash } from "./source-hash.ts";

const ready = extensionsReady(["ducklake", "sqlite"]);
if (!ready.ready) console.warn(`[source-hash-lake.test] SKIPPING: ${ready.skipReason}`);

afterAll(async () => {
  await closeAllWarehouses();
  await cleanup();
});

const FEED = `import { ingest } from "@zabaca/croft";
export default ingest({ key: "id", async *rows() { yield [{ id: 1 }, { id: 2 }]; } });
`;
const DOUBLED = `import { transform } from "@zabaca/croft";
import { twice } from "../lib/twice.ts";
export default transform({ key: "id", inputs: ["feed"], async *rows({ rows }) { for await (const r of rows("feed")) yield { id: r.id, two: twice(Number(r.id)) }; } });
`;
const OTHER = "printed-by-another-bun";
/** A file written this long ago is not one that may have changed during the build (source-hash.ts). */
const settle = () => Bun.sleep(30);

describe.skipIf(!ready.ready)("a lake project", () => {
  test("a comment edited twice on two Buns does not set them rebuilding by turns [slow]", async () => {
    const counting = `import { appendFileSync } from "node:fs";
${DOUBLED.replace("async *rows({ rows }) {", 'async *rows({ rows }) { appendFileSync("ran.log", "x");')}`;
    const twice = (comment: string) => `export const twice = (n: number) => n * 2; // ${comment}\n`;
    const l = await lakeProject("local", { extensionDir: ready.dir, build: [], files: { "assets/feed.ts": FEED, "assets/doubled.ts": counting, "lib/twice.ts": twice("first") } });
    const croft = async (...args: string[]) => {
      const r = await cli([...args, "--json"], { cwd: l.p.root, env: l.env });
      expect(r.exit, r.stdout).toBe(0);
      await closeAllWarehouses();
      return JSON.parse(r.stdout) as { data: any };
    };
    const runs = () => (existsSync(join(l.p.root, "ran.log")) ? readFileSync(join(l.p.root, "ran.log"), "utf8").length : 0);
    const cwd = process.cwd();
    process.chdir(l.p.root);
    try {
      const project = loadProject({ root: l.p.root });
      const source = async () => {
        await settle();
        return (await sourceHash(join(l.p.root, "assets/doubled.ts"), project, Date.now()))!;
      };
      // The other machine, on another Bun, built the table from these files: the lake has the hash its Bun prints, with
      // every source it has printed it from.
      const seen: [string, string][] = [];
      const otherBuilt = async () => {
        seen.push([await source(), "bun 0.0.1"]);
        const warehouse = new DuckWarehouse({
          path: join(project.paths.stateDir, "as-another-bun"), mode: "read_write", timezone: project.timezone, root: project.root,
          stateDir: project.paths.stateDir, ...lakeOption(project, ProjectEnv.load(project.root, l.env)), isTTY: false, register: false,
        });
        try {
          await warehouse.write("test: as another Bun", async (tx) => {
            const bk = await bookkeepingOf(tx);
            await bk.update("assets", { code_hash: "$1" }, "name = $2", [OTHER, "doubled"]);
            await bk.upsert("meta", { key: "$1", value: "$2" }, [`${SOURCE_KEY}${OTHER}`, JSON.stringify(seen)]);
          });
        } finally {
          await warehouse.close();
        }
      };
      await settle();
      await croft("run", "--foreground");
      expect(runs()).toBe(1);
      for (const comment of ["first", "second", "third"]) {
        writeFiles(l.p.root, { "lib/twice.ts": twice(comment) });
        await otherBuilt();
        for (let tick = 0; tick < 3; tick++) await croft("run", "--foreground");
        expect(runs(), comment).toBe(1);
        const status = await croft("status");
        expect(status.data.assets.find((a: { asset: string }) => a.asset === "doubled"), comment).toMatchObject({ edited: false });
      }
    } finally {
      process.chdir(cwd);
    }
  }, 120_000);

  test("shares its source records, and another machine goes by the lake's code hash", async () => {
    const l = await lakeProject("local", {
      extensionDir: ready.dir, build: [],
      files: { "assets/feed.ts": FEED, "assets/doubled.ts": DOUBLED, "lib/twice.ts": "export const twice = (n: number) => n * 2;\n" },
    });
    const at = { cwd: l.p.root, env: l.env };
    const croft = async (...args: string[]) => {
      const r = await cli([...args, "--json"], at);
      expect(r.exit, r.stdout).toBe(0);
      await closeAllWarehouses();
      return JSON.parse(r.stdout) as { data: any; problems?: { code: string }[] };
    };
    // Each asset's code hash and the record the lake has for it (a query cuts a long string, so the source in halves).
    const inLake = async () => (await croft("query", `select a.name, a.code_hash as hash, json_extract_string(m.value, '$[0][1]') as engine,
      left(json_extract_string(m.value, '$[0][0]'), 32) as head, right(json_extract_string(m.value, '$[0][0]'), 32) as tail
      from _croft.assets a left join _croft.meta m on m.key = '${SOURCE_KEY}' || a.code_hash order by a.name`)).data.rows as
      { name: string; hash: string; engine: string | null; head: string | null; tail: string | null }[];

    await settle();
    await croft("run", "feed", "doubled", "--foreground");
    const built = await inLake();
    expect(built.map((r) => r.name)).toEqual(["doubled", "feed"]);
    for (const r of built) expect([r.engine, `${r.head}${r.tail}`.length]).toEqual([`bun ${Bun.version}`, 64]);

    // The lake as a machine on another Bun would have left it, and this machine with no history.
    const project = loadProject({ root: l.p.root });
    const warehouse = new DuckWarehouse({
      path: join(project.paths.stateDir, "as-another-bun"), mode: "read_write", timezone: project.timezone, root: project.root,
      stateDir: project.paths.stateDir, ...lakeOption(project, ProjectEnv.load(project.root, l.env)), isTTY: false, register: false,
    });
    try {
      await warehouse.write("test: as another Bun", async (tx) => {
        const bk = await bookkeepingOf(tx);
        await bk.update("assets", { code_hash: "$1" }, "name = $2", [OTHER, "doubled"]);
        const source = `${built[0]!.head}${built[0]!.tail}`;
        await bk.upsert("meta", { key: "$1", value: "$2" }, [`${SOURCE_KEY}${OTHER}`, JSON.stringify([[source, "bun 0.0.1"]])]);
      });
    } finally {
      await warehouse.close();
    }
    rmSync(join(l.p.root, ".croft"), { recursive: true, force: true });

    const status = await croft("status");
    const doubled = () => status.data.assets.find((a: { asset: string }) => a.asset === "doubled");
    expect(doubled()).toMatchObject({ edited: false });
    expect((status.problems ?? []).map((p) => p.code)).not.toContain("EDITED_SINCE_LAST_RUN");
    const ran = await croft("run", "--foreground");
    expect(ran.data.steps.find((s: { asset: string }) => s.asset === "doubled")?.status).not.toBe("ok");
    expect((await inLake()).find((r) => r.name === "doubled")!.hash).toBe(OTHER);

    writeFiles(l.p.root, { "lib/twice.ts": "export const twice = (n: number) => n + n + 0;\n" });
    await settle();
    const edited = await croft("status");
    expect(edited.data.assets.find((a: { asset: string }) => a.asset === "doubled")).toMatchObject({ edited: true });
  });
});
