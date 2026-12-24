// What a person agreed to is what is taken away (DESIGN.md D215): a table that another program writes between the count
// and the change is left as it is. Each command is stopped where the trash is about to be written ("trash") or has just
// been ("trashed"), and a row is added there. No lake and no lease: the check in the command is all that protects.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { main } from "../cli/main.ts";
import { bookkeepingOf } from "../db/bookkeeping.ts";
import { pauseHooks } from "../db/test-pause.ts";
import { closeAllWarehouses, type DuckWarehouse, openWarehouse } from "../db/warehouse.ts";
import { loadProject } from "../project/root.ts";
import { cleanupProjects, makeProject, mockApi, simpleGet } from "../run/testkit.ts";

let api: ReturnType<typeof mockApi>;
beforeAll(() => { api = mockApi(); });
afterAll(async () => {
  await closeAllWarehouses();
  api.stop();
  cleanupProjects();
});
afterEach(() => pauseHooks.clear());

const POINTS = ["trash", "trashed"] as const;

async function croft(root: string, ...argv: string[]) {
  const out: string[] = [];
  const exit = await main([...argv, "--json"], {
    cwd: root, env: {}, stdinTTY: true, stdoutTTY: true, stderrTTY: false, stdout: (t) => out.push(t), stderr: () => {},
  });
  return { exit, json: JSON.parse(out.join("")) };
}

/** Every problem of a result, a step's too. */
const codes = (r: { json: { problems: { code: string }[]; data?: { steps?: { error?: { code: string } }[] } } }) =>
  [...r.json.problems, ...(r.json.data?.steps ?? []).flatMap((s) => (s.error ? [s.error] : []))].map((p) => p.code);

/** A project whose `zones` holds 4 rows. */
async function built(): Promise<string> {
  api.state.zones = [1, 2, 3, 4].map((zone) => ({ zone }));
  const root = makeProject({ "assets/zones.ts": simpleGet(api.url, "/zones") });
  expect((await croft(root, "run", "zones", "--foreground")).exit).toBe(0);
  return root;
}

const addRow = (w: DuckWarehouse) => w.write("meanwhile", (tx) => tx.exec("INSERT INTO zones SELECT * FROM zones LIMIT 1"), { runId: "" });

/** As a load by another machine leaves it: other rows, as many, and croft's record of the write. */
const reload = (w: DuckWarehouse) => w.write("meanwhile", async (tx) => {
  await tx.exec("UPDATE zones SET zone = zone + 100");
  await (await bookkeepingOf(tx)).update("assets", { last_loaded_at: "current_timestamp" }, "name = $1", ["zones"]);
}, { runId: "" });

async function count(root: string): Promise<number> {
  const project = loadProject({ root });
  const w = openWarehouse({ path: project.paths.database, mode: "read_write", timezone: project.timezone, root, stateDir: project.paths.stateDir, register: false, isTTY: false });
  return Number((await w.read((db) => db.all<{ n: number | bigint }>("SELECT count(*) AS n FROM zones"), { purpose: "test" }))[0]!.n);
}

/** Ask, then confirm with a row added at `point`. `argv`: the command that asks. */
async function confirmed(root: string, argv: string[], point: string, meanwhile: (w: DuckWarehouse) => Promise<unknown> = addRow) {
  const asked = await croft(root, ...argv);
  const token = asked.json.confirmation?.token as string | undefined;
  expect(token, JSON.stringify(asked.json)).toBeString();
  let ran = false;
  pauseHooks.set(point, async (w) => {
    await meanwhile(w);
    ran = true;
  });
  const done = await croft(root, "confirm", token!);
  expect(ran, `the command never came to "${point}": ${JSON.stringify(done.json)}`).toBe(true);
  return done;
}

for (const point of POINTS) {
  describe(`a row added at "${point}"`, () => {
    test("croft delete removes nothing", async () => {
      const root = await built();
      const r = await confirmed(root, ["delete", "zones"], point);
      expect(codes(r)).toContain("CONFIRMATION_STALE");
      expect(await count(root)).toBe(5);
    }, 30_000);

    test("croft restore replaces nothing", async () => {
      const root = await built();
      const token = (await croft(root, "delete", "zones")).json.confirmation.token as string;
      expect((await croft(root, "confirm", token)).exit).toBe(0);
      api.state.zones = [5, 6, 7, 8, 9, 10].map((zone) => ({ zone }));
      expect((await croft(root, "run", "zones", "--foreground")).exit).toBe(0);
      const r = await confirmed(root, ["restore", "zones"], point);
      expect(codes(r)).toContain("CONFIRMATION_STALE");
      expect(await count(root)).toBe(7);
    }, 30_000);

    test("croft run --rebuild drops nothing", async () => {
      const root = await built();
      const r = await confirmed(root, ["run", "zones", "--rebuild", "--foreground"], point);
      expect(codes(r)).toContain("CONFIRMATION_STALE");
      expect(await count(root)).toBe(5);
    }, 30_000);

    test("croft run --allow-shrink replaces nothing", async () => {
      const root = await built();
      api.state.zones = [{ zone: 1 }];
      const r = await confirmed(root, ["run", "zones", "--allow-shrink", "--foreground"], point);
      expect(codes(r)).toContain("CONFIRMATION_STALE");
      expect(await count(root)).toBe(5);
    }, 30_000);
  });
}

// The count agrees here, so only when the table was last written can tell.
for (const point of POINTS) {
  describe(`the table reloaded with as many rows at "${point}"`, () => {
    test("croft delete removes nothing", async () => {
      const root = await built();
      const r = await confirmed(root, ["delete", "zones"], point, reload);
      expect(codes(r)).toContain("CONFIRMATION_STALE");
      expect(await count(root)).toBe(4);
    }, 30_000);

    test("croft restore replaces nothing", async () => {
      const root = await built();
      const token = (await croft(root, "delete", "zones")).json.confirmation.token as string;
      expect((await croft(root, "confirm", token)).exit).toBe(0);
      api.state.zones = [5, 6, 7, 8, 9, 10].map((zone) => ({ zone }));
      expect((await croft(root, "run", "zones", "--foreground")).exit).toBe(0);
      const r = await confirmed(root, ["restore", "zones"], point, reload);
      expect(codes(r)).toContain("CONFIRMATION_STALE");
      expect(await count(root)).toBe(6);
    }, 30_000);

    test("croft run --rebuild drops nothing", async () => {
      const root = await built();
      const r = await confirmed(root, ["run", "zones", "--rebuild", "--foreground"], point, reload);
      expect(codes(r)).toContain("CONFIRMATION_STALE");
      expect(await count(root)).toBe(4);
    }, 30_000);

    test("croft run --allow-shrink replaces nothing", async () => {
      const root = await built();
      api.state.zones = [{ zone: 1 }];
      const r = await confirmed(root, ["run", "zones", "--allow-shrink", "--foreground"], point, reload);
      expect(codes(r)).toContain("CONFIRMATION_STALE");
      expect(await count(root)).toBe(4);
    }, 30_000);
  });
}

// As many rows as were counted, and no write recorded: only the copy in the trash shows the row that came and went.
test("a row that is there for the trash copy and gone before the delete stops it", async () => {
  const root = await built();
  pauseHooks.set("trash", addRow);
  const r = await confirmed(root, ["delete", "zones"], "trashed", (w) => w.write("meanwhile", (tx) => tx.exec("DELETE FROM zones WHERE rowid = (SELECT max(rowid) FROM zones)"), { runId: "" }));
  expect(codes(r)).toContain("CONFIRMATION_STALE");
  expect(await count(root)).toBe(4);
}, 30_000);
