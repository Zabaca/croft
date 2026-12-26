// The trash of a lake (D222), through the commands a person runs.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lakeProject, type LakeProject, ORDERS_SQL } from "../cli/commands/lake-project-testkit.ts";
import { cli, makeProject } from "../cli/commands/inspect-testkit.ts";
import { lakeOption } from "../db/lake.ts";
import { DuckDBInstance } from "@duckdb/node-api";
import { cli as spawnCli, cliEnv } from "../run/testkit.ts";
import { extensionPath, hostPlatform } from "../db/extension-files.ts";
import { METADATA_ALIAS } from "../db/lake-alias.ts";
import { type LakeRig, lakeRigReady, sqliteLakeClock, startLakeRig, READER_LOGIN, WRITER_KEY, WRITER_LOGIN, TESTED_KINDS } from "../db/lake-testkit.ts";
import { putLakeWait } from "../db/lake-maintenance.ts";
import { deleteTable } from "./delete.ts";
import { expiredRows, pruneLakeTrash, readLakeTrash } from "./lake-trash.ts";
import type { LakeTrashRow } from "./lake-trash-mirror.ts";
import { closeAllWarehouses, openWarehouse } from "../db/warehouse.ts";
import { ProjectEnv } from "../project/env.ts";
import type { Sql } from "../core/types.ts";

const ready = lakeRigReady();
const maybe = test.skipIf(!ready.ready);
const DAY = 86_400_000;

let rig: LakeRig;
beforeAll(async () => {
  if (ready.ready) rig = await startLakeRig();
});
afterAll(async () => {
  await closeAllWarehouses();
  await rig?.stop();
});

async function exec(l: LakeProject, args: string[]) {
  const r = await cli([...args, "--json"], { cwd: l.p.root, env: l.env });
  await closeAllWarehouses();
  return r;
}

/** A command that asks for a confirmation, confirmed. */
async function agreed(l: LakeProject, args: string[]) {
  const asked = await exec(l, args);
  expect(asked.exit, asked.stdout).toBe(5);
  const done = await exec(l, ["confirm", asked.json.confirmation.token]);
  expect(done.exit, done.stdout).toBe(0);
  return done;
}

/** Look or write in the project's lake as croft's writer. */
async function lake<T>(l: LakeProject, fn: (sql: Sql) => Promise<T>): Promise<T> {
  const w = openWarehouse({
    path: l.project.paths.database, mode: "read_write", timezone: l.project.timezone, root: l.p.root, stateDir: l.p.stateDir,
    ...lakeOption(l.project, ProjectEnv.load(l.p.root, l.env)), isTTY: false, register: false,
  });
  try {
    return await w.write("test", fn, { runId: "test" });
  } finally {
    await w.close();
  }
}

const rows = (l: LakeProject, query = "SELECT id, k, note FROM main.orders ORDER BY id") =>
  lake(l, async (sql) => (await sql.all<Record<string, unknown>>(query)).map((r) => Object.values(r).map(String).join("|")));

/** As a lake whose one wait is long over: a pass removes by the 30 days at once. */
const waited = (l: LakeProject) => lake(l, (sql) => putLakeWait(sql, { from: "2026-01-01T00:00:00.000Z", history: false }));

/** Forty days pass, with newer writes than the trash's versions and a maintenance pass after them: only what is pinned stays. */
async function aged(l: LakeProject, writes: (sql: Sql, n: number) => Promise<void>): Promise<void> {
  const clock = sqliteLakeClock(join(l.p.root, "lake", "catalog.sqlite"));
  // The lake's one wait (D224) is long over.
  await waited(l);
  for (let n = 0; n < 7; n++) await lake(l, (sql) => writes(sql, n));
  await clock.mark(new Date(Date.now() - 40 * DAY));
  await lake(l, (sql) => sql.exec("CREATE OR REPLACE TABLE main.later AS SELECT 1 AS x"));
  const pass = await exec(l, ["maintain"]);
  expect(pass.exit, pass.stdout).toBe(0);
  expect(pass.json.data.report.plan.expired).toBeGreaterThan(0);
}

/** The tables of the lake croft made for its trash: those set aside in main, and those of _croft_trash. */
const trashTables = (l: LakeProject) => rows(l, `SELECT schema_name, table_name FROM duckdb_tables() WHERE database_name = current_database()
  AND (schema_name = '_croft_trash' OR (schema_name = 'main' AND starts_with(table_name, '_croft'))) ORDER BY ALL`);

const count = async (l: LakeProject, table: string) => Number((await rows(l, `SELECT count(*) FROM ${table}`))[0]);

/** A DuckLake client with the writer's login and no lease of croft's: what 0.6.0 is to a lake, and any client by hand. */
async function unleased(l: LakeProject): Promise<{ run: (sql: string) => Promise<unknown>; close: () => void }> {
  const lake = l.shared!;
  const inst = await DuckDBInstance.create(":memory:", { autoinstall_known_extensions: "false", autoload_known_extensions: "false" });
  const c = await inst.connect();
  for (const name of ["httpfs", "postgres", "ducklake"] as const) await c.run(`LOAD '${extensionPath(ready.dir, name, hostPlatform()!)}'`);
  await c.run(`CREATE SECRET pg (TYPE postgres, HOST '${rig.pg.host}', PORT ${rig.pg.port}, DATABASE '${lake.db}', USER '${WRITER_LOGIN.user}', PASSWORD '${WRITER_LOGIN.password}', SSLMODE 'disable')`);
  await c.run(`CREATE SECRET s3 (TYPE s3, KEY_ID '${WRITER_KEY.id}', SECRET '${WRITER_KEY.secret}', ENDPOINT '${rig.s3.endpoint}', URL_STYLE 'path', USE_SSL false)`);
  await c.run(`ATTACH 'ducklake:postgres:' AS other (META_SECRET pg, DATA_PATH 's3://${lake.bucket}/${lake.folder}/')`);
  return { run: (sql) => c.run(sql), close: () => inst.closeSync() };
}

const localFiles = (l: LakeProject) => {
  const dir = join(l.p.stateDir, "trash", "orders");
  return existsSync(dir) ? readdirSync(dir) : [];
};

describe("the trash of a lake", () => {
  maybe("a deleted table has no file on the machine, stays restorable past a maintenance pass, and comes back whole [kept]", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir });
    const before = await rows(l);
    const state = await rows(l, "SELECT name, row_count, key_columns FROM _croft.assets");
    await agreed(l, ["delete", "orders"]);
    expect(localFiles(l)).toEqual([]);
    // Set aside, not copied; croft's rows of it in small tables of their own.
    expect((await trashTables(l)).filter((t) => t.startsWith("main|"))).toEqual(["main|_croft_trash__orders__1"]);
    expect(await count(l, "main._croft_trash__orders__1")).toBe(20);
    const listed = (await exec(l, ["restore"])).json.data.versions;
    expect(listed).toEqual([expect.objectContaining({ asset: "orders", rows: 20, kind: "table" })]);
    await aged(l, (sql, n) => sql.exec(`CREATE OR REPLACE TABLE main.other AS SELECT ${n} AS x`));
    await agreed(l, ["restore", "orders"]);
    expect(await rows(l)).toEqual(before);
    expect(await rows(l, "SELECT name, row_count, key_columns FROM _croft.assets")).toEqual(state);
    // The version restored from stays, and restores again.
    await lake(l, (sql) => sql.exec("DELETE FROM main.orders WHERE id > 1"));
    await agreed(l, ["restore", "orders", "--at", listed[0].trashedAt]);
    expect(await rows(l)).toEqual(before);
  }, 240_000);

  maybe("the rows of a delete --where come back, and only they, after later writes and a pass [kept]", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir });
    const before = await rows(l);
    await agreed(l, ["delete", "orders", "--where", "k = 3"]);
    expect((await rows(l)).length).toBe(before.length - 3);
    // Only the removed rows are copied.
    const [copy] = (await trashTables(l)).filter((t) => !t.includes("__")).map((t) => t.replace("|", "."));
    expect(await rows(l, `SELECT DISTINCT k FROM ${copy}`)).toEqual(["3"]);
    expect(await count(l, copy!)).toBe(3);
    await aged(l, (sql, n) => sql.exec(`INSERT INTO main.orders (id, k, note) VALUES (${100 + n}, 0, 'late')`));
    await agreed(l, ["restore", "orders"]);
    const now = await rows(l);
    expect(now.filter((r) => !r.endsWith("|late"))).toEqual(before);
    expect(now.length).toBe(before.length + 7);
  }, 240_000);

  maybe("the lake's format is not stamped: an older croft goes on using the lake", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir });
    const stamp = () => rows(l, "SELECT comment FROM duckdb_tables() WHERE database_name = current_database() AND schema_name = '_croft' AND table_name = 'meta'");
    await agreed(l, ["delete", "orders"]);
    expect(await stamp()).toEqual(["croft format 4"]);
  }, 240_000);

  maybe("a writer without the lease that began before the change and commits after it is refused: nothing goes quietly into the table set aside [slow]", async () => {
    for (const theirs of ["INSERT INTO other.main.orders (id, k, note) VALUES (100, 0, 'late')", "DELETE FROM other.main.orders WHERE id < 3"]) {
      const l = await lakeProject("postgres", { extensionDir: ready.dir, rig, lake: await rig.lake() });
      const other = await unleased(l);
      try {
        await other.run("BEGIN");
        await other.run(theirs);
        await agreed(l, ["delete", "orders"]);
        const committed = await other.run("COMMIT").then(() => "committed", (e: unknown) => String(e));
        expect(committed, theirs).toMatch(/conflict/i);
      } finally {
        other.close();
      }
      expect(await count(l, "main._croft_trash__orders__1"), theirs).toBe(20);
    }
  }, 240_000);

  maybe("an age-based expiry set by another tool does not stop a delete: what the undo holds is live in the lake", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir });
    await sqliteLakeClock(join(l.p.root, "lake", "catalog.sqlite")).setOption("expire_older_than", "2 days");
    await agreed(l, ["delete", "orders"]);
    expect(await count(l, "main._croft_trash__orders__1")).toBe(20);
  }, 240_000);

  maybe("a whole-table delete leaves a reader without default privileges able to be backed up (D221)", async () => {
    const lake = await rig.lake();
    await rig.pg.sql(`ALTER DEFAULT PRIVILEGES FOR ROLE "${WRITER_LOGIN.user}" IN SCHEMA public REVOKE SELECT ON TABLES FROM "${READER_LOGIN.user}"`, lake.db);
    const l = await lakeProject("postgres", { extensionDir: ready.dir, rig, lake });
    await agreed(l, ["delete", "orders"]);
    const backup = await exec(l, ["backup"]);
    expect(backup.exit, backup.stdout).toBe(0);
  }, 240_000);

  maybe("a version retention lets go takes its tables with it, at the next pass", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir });
    await agreed(l, ["delete", "orders"]);
    expect((await trashTables(l)).length).toBeGreaterThan(1);
    await waited(l);
    // As if it were 40 days old: it goes, though it is the only version of its table.
    await lake(l, (sql) => sql.exec("UPDATE _croft.trash SET added_at = '2026-01-01T00:00:00.000Z', trashed_at = '2026-01-01T00:00:00.000Z'"));
    const pass = await exec(l, ["maintain"]);
    expect(pass.exit, pass.stdout).toBe(0);
    expect(await trashTables(l)).toEqual([]);
    expect(await count(l, "_croft.trash")).toBe(0);
  }, 240_000);

  maybe("the first pass that would remove something waits 7 days, and says what goes (D224)", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir });
    await agreed(l, ["delete", "orders"]);
    const clock = sqliteLakeClock(join(l.p.root, "lake", "catalog.sqlite"));
    await clock.mark(new Date(Date.now() - 40 * DAY));
    await lake(l, (sql) => sql.exec("CREATE OR REPLACE TABLE main.later AS SELECT 1 AS x"));
    await lake(l, (sql) => sql.exec("UPDATE _croft.trash SET added_at = '2026-01-01T00:00:00.000Z', trashed_at = '2026-01-01T00:00:00.000Z'"));

    const planned = await exec(l, ["maintain", "--dry-run"]);
    expect(planned.json.data.plan).toMatchObject({ expire: 0, waitingUntil: expect.any(String) });
    const first = await exec(l, ["maintain"]);
    expect(first.exit, first.stdout).toBe(0);
    expect(first.json.data.report.plan.expired).toBe(0);
    const warned = first.json.problems.find((p: { code: string }) => p.code === "TRASH_RETENTION_CHANGE");
    expect(warned?.details).toMatchObject({ versions: { orders: 1 }, history: true });
    expect(await count(l, "_croft.trash")).toBe(1);
    const from = Date.parse(warned.details.from);
    expect(from - Date.now()).toBeGreaterThan(6.9 * DAY);
    expect((await exec(l, ["restore"])).json.problems.map((p: { code: string }) => p.code)).toContain("TRASH_RETENTION_CHANGE");
    expect((await exec(l, ["status"])).json.problems.map((p: { code: string }) => p.code)).toContain("TRASH_RETENTION_CHANGE");

    const after = await exec({ ...l, env: { ...l.env, CROFT_NOW: new Date(from + 60_000).toISOString() } }, ["maintain"]);
    expect(after.exit, after.stdout).toBe(0);
    expect(after.json.data.report.plan.expired).toBeGreaterThan(0);
    expect(await count(l, "_croft.trash")).toBe(0);
    expect(after.json.problems.map((p: { code: string }) => p.code)).not.toContain("TRASH_RETENTION_CHANGE");
  }, 240_000);

  maybe("a confirmed shrink and a rebuild keep the table they replaced, and a restore keeps the one it replaces [slow]", async () => {
    const big = (n: number) => `id,v\n${Array.from({ length: n }, (_, i) => `${i},${i}`).join("\n")}\n`;
    const labels = (v: string) => `import { transform } from "@zabaca/croft";
export default transform({
  inputs: ["orders"], key: "id", incremental: true,
  async *rows({ newRows }) {
    for await (const o of newRows<{ id: number }>("orders")) yield { id: o.id, label: "${v}" };
  },
});
`;
    const l = await lakeProject("postgres", {
      extensionDir: ready.dir, rig, lake: await rig.lake(), build: ["orders", "big", "labels"],
      files: { "files/big.csv": big(100), "assets/big.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ file: "files/big.csv", key: "id" });\n`, "assets/labels.ts": labels("v1") },
    });
    writeFileSync(join(l.p.root, "files/big.csv"), big(3));
    await agreed(l, ["run", "big", "--allow-shrink", "--foreground"]);
    expect(await rows(l, "SELECT count(*) FROM main.big")).toEqual(["3"]);
    await agreed(l, ["restore", "big"]);
    expect(await rows(l, "SELECT count(*) FROM main.big")).toEqual(["100"]);
    // The file holds 100 rows again, so the refetch passes the shrink guard.
    writeFileSync(join(l.p.root, "files/big.csv"), big(100));
    await agreed(l, ["run", "big", "--rebuild", "--foreground"]);
    const listed = (await exec(l, ["restore"])).json.data.versions as { asset: string; rows: number }[];
    // The shrink kept the 100, the restore the 3 it replaced, the rebuild the 100 it started over from.
    expect(listed.map((v) => `${v.asset} ${v.rows}`).sort()).toEqual(["big 100", "big 100", "big 3"]);
    // A TypeScript transform's rebuild goes another way (nothing is fetched first): its table is kept too, and comes back.
    writeFileSync(join(l.p.root, "assets/labels.ts"), labels("v2"));
    await agreed(l, ["run", "labels", "--rebuild", "--foreground"]);
    expect(await rows(l, "SELECT DISTINCT label FROM main.labels")).toEqual(["v2"]);
    expect((await exec(l, ["restore"])).json.data.versions).toContainEqual(expect.objectContaining({ asset: "labels", rows: 20 }));
    await agreed(l, ["restore", "labels"]);
    expect(await rows(l, "SELECT DISTINCT label FROM main.labels")).toEqual(["v1"]);
    expect(localFiles(l)).toEqual([]);
  }, 240_000);

  maybe("a delete that does not go ahead leaves no version: the record and the delete are one transaction", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir });
    const w = openWarehouse({
      path: l.project.paths.database, mode: "read_write", timezone: l.project.timezone, root: l.p.root, stateDir: l.p.stateDir,
      ...lakeOption(l.project, ProjectEnv.load(l.p.root, l.env)), isTTY: false, register: false,
    });
    try {
      expect((await deleteTable(w, "orders", { expectRows: 5 }).catch((e) => e)).code).toBe("CONFIRMATION_STALE");
    } finally {
      await w.close();
    }
    expect((await rows(l)).length).toBe(20);
    expect(await rows(l, "SELECT count(*) FROM duckdb_tables() WHERE database_name = current_database() AND schema_name = '_croft' AND table_name = 'trash'")).toEqual(["0"]);
  }, 240_000);

  maybe("what one machine deleted, another lists and restores [slow]", async () => {
    const shared = await rig.lake();
    const a = await lakeProject("postgres", { extensionDir: ready.dir, rig, lake: shared });
    const b = await lakeProject("postgres", { extensionDir: ready.dir, rig, lake: shared, build: [] });
    const before = await rows(a);
    await agreed(a, ["delete", "orders", "--where", "id < 4"]);
    const listed = (await exec(b, ["restore"])).json.data.versions;
    expect(listed).toEqual([expect.objectContaining({ asset: "orders", rows: 4, kind: "rows" })]);
    await agreed(b, ["restore", "orders"]);
    expect(await rows(a)).toEqual(before);
  }, 240_000);

  test("retention: a version goes at 30 days, however few there are; an imported version's days count from the import", () => {
    const now = new Date("2026-12-24T00:00:00Z");
    const row = (id: string, asset: string, daysAgo: number, addedDaysAgo = daysAgo): LakeTrashRow => ({
      id, asset, source: asset, trashed_at: new Date(now.getTime() - daysAgo * DAY).toISOString(), added_at: new Date(now.getTime() - addedDaysAgo * DAY).toISOString(),
      reason: "delete", run_id: null, kind: "table", where_sql: null, rows: 1, kept: "kept_x", applied: true, croft_version: "0.7.0", host: "h", note: null,
    });
    expect(expiredRows([row("d1", "a", 1), row("d29", "a", 29), row("d31", "a", 31), row("only", "b", 90)], now).map((r) => r.id).sort()).toEqual(["d31", "only"]);
    expect(expiredRows([row("old-import", "a", 90, 2)], now)).toEqual([]);
  });

  maybe("a pin that changes stored values keeps the table as it was, types and all [slow]", async () => {
    const asset = (pin: string, yielded: string) => `import { ingest } from "@zabaca/croft";
export default ingest({ key: "id", incremental: "id",${pin} async *rows() { yield [${yielded}]; } });
`;
    const first = `{ id: 1, v: "007" }, { id: 2, v: "010" }`;
    const l = await lakeProject("postgres", { extensionDir: ready.dir, rig, lake: await rig.lake(), build: ["n"], files: { "assets/n.ts": asset("", first) } });
    writeFileSync(join(l.p.root, "assets/n.ts"), asset(` columns: { v: "BIGINT" },`, `{ id: 3, v: "3" }`));
    // In a process of its own: this one has the old code of the asset imported.
    await agreed(l, ["run", "n"]);
    const typeOf = "SELECT data_type FROM duckdb_columns() WHERE database_name = current_database() AND table_name = 'n' AND column_name = 'v'";
    expect(await rows(l, typeOf)).toEqual(["BIGINT"]);
    await agreed(l, ["restore", "n"]);
    expect(await rows(l, typeOf)).toEqual(["VARCHAR"]);
    expect(await rows(l, "SELECT id, v FROM main.n ORDER BY id")).toEqual(["1|007", "2|010"]);
  }, 240_000);

  maybe("a machine's old trash files go into the lake with the next pass, once, and are removed only when the lake has them [slow]", async () => {
    // A trash file as a file warehouse writes it.
    const file = makeProject({ files: { "assets/orders.sql": ORDERS_SQL } });
    const inFile = { p: file, env: {} } as unknown as LakeProject;
    expect((await exec(inFile, ["run", "orders", "--foreground"])).exit).toBe(0);
    await agreed(inFile, ["delete", "orders"]);
    const l = await lakeProject("local", { extensionDir: ready.dir });
    const before = await rows(l, "SELECT id, k, note FROM main.orders ORDER BY id");
    const dir = join(l.p.stateDir, "trash", "orders");
    const copy = () => cpSync(join(file.stateDir, "trash", "orders"), dir, { recursive: true });
    mkdirSync(dir, { recursive: true });
    copy();
    writeFileSync(join(dir, "20260101T000000.000Z.duckdb"), "not a database");
    await lake(l, (sql) => sql.exec("DELETE FROM main.orders WHERE id > 1"));
    const pass = async () => {
      const r = await exec(l, ["maintain"]);
      expect(r.exit, r.stdout).toBe(0);
    };
    await pass();
    expect(localFiles(l)).toEqual(["20260101T000000.000Z.duckdb"]);
    // As if the pass had been cut off after the lake took the version and before the file was removed.
    copy();
    await pass();
    expect(localFiles(l)).toEqual(["20260101T000000.000Z.duckdb"]);
    expect(await rows(l, "SELECT count(*) FROM _croft.trash")).toEqual(["1"]);
    // Tables of its own, and no stamp.
    expect(await rows(l, "SELECT comment FROM duckdb_tables() WHERE database_name = current_database() AND schema_name = '_croft' AND table_name = 'meta'")).toEqual(["croft format 4"]);
    const listed = (await exec(l, ["restore"])).json.data.versions as { path: string; rows: number }[];
    expect(listed.filter((v) => v.path.startsWith("lake:"))).toEqual([expect.objectContaining({ rows: 20 })]);
    const imported = listed.find((v) => v.path.startsWith("lake:"))! as unknown as { trashedAt: string };
    await agreed(l, ["restore", "orders", "--at", imported.trashedAt]);
    expect(await rows(l)).toEqual(before);
  }, 240_000);

  maybe("a renamed table's versions follow it: the rows deleted under its old name go back into it", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir });
    const before = await rows(l);
    await agreed(l, ["delete", "orders", "--where", "k = 3"]);
    const renamed = await exec(l, ["rename", "orders", "sales"]);
    expect(renamed.exit, renamed.stdout).toBe(0);
    const listed = (await exec(l, ["restore"])).json.data.versions as { asset: string }[];
    expect(listed.map((v) => v.asset)).toEqual(["sales"]);
    await agreed(l, ["restore", "sales"]);
    expect(await rows(l, "SELECT id, k, note FROM main.sales ORDER BY id")).toEqual(before);
  }, 240_000);

  maybe("a deleted asset, renamed: its versions follow it, and the table comes back under the new name", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir });
    const before = await rows(l);
    await agreed(l, ["delete", "orders"]);
    const renamed = await exec(l, ["rename", "orders", "sales"]);
    expect(renamed.exit, renamed.stdout).toBe(0);
    expect(renamed.json.data.trash.versions).toBe(1);
    const listed = (await exec(l, ["restore"])).json.data.versions as { asset: string }[];
    expect(listed.map((v) => v.asset)).toEqual(["sales"]);
    await agreed(l, ["restore", "sales"]);
    expect(await rows(l, "SELECT id, k, note FROM main.sales ORDER BY id")).toEqual(before);
    expect(await rows(l, "SELECT name FROM _croft.assets")).toEqual(["sales"]);
  }, 240_000);

  maybe("a deleted asset's rename, killed after its commit and run again, leaves the versions under the new name [slow]", async () => {
    const l = await lakeProject("postgres", { extensionDir: ready.dir, rig });
    await agreed(l, ["delete", "orders"]);
    const killed = await spawnCli(l.p.root, ["rename", "orders", "sales", "--json"], cliEnv({ ...l.env, CROFT_FAULT: "rename_after_commit" }));
    // The launcher hands over to the project's croft, so its death is an exit code here.
    expect(killed.signal === "SIGKILL" || killed.code === 137, killed.stdout).toBe(true);
    const again = await exec(l, ["rename", "orders", "sales"]);
    expect(again.exit, again.stdout).toBe(0);
    expect(again.json.data.mode).toBe("resume");
    const listed = (await exec(l, ["restore"])).json.data.versions as { asset: string }[];
    expect(listed.map((v) => v.asset)).toEqual(["sales"]);
  }, 240_000);

  maybe("a deleted table's versions are kept apart from those of a table renamed onto its name [slow]", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir, build: ["orders", "old"], files: { "assets/old.sql": "-- description: old\n-- key: id\nSELECT 1 AS id\n" } });
    await agreed(l, ["delete", "old"]);
    rmSync(join(l.p.root, "assets/old.sql"));
    expect((await exec(l, ["rename", "orders", "old"])).exit).toBe(0);
    const listed = (await exec(l, ["restore"])).json.data.versions as { asset: string; rows: number }[];
    expect(listed.map((v) => `${v.asset} ${v.rows}`)).toEqual(["old_earlier 1"]);
    await agreed(l, ["restore", "old_earlier"]);
    expect(await rows(l, "SELECT id FROM main.old_earlier")).toEqual(["1"]);
    expect((await rows(l, "SELECT count(*) FROM main.old"))).toEqual(["20"]);
    expect(await rows(l, "SELECT name FROM _croft.assets ORDER BY name")).toEqual(["old", "old_earlier"]);
  }, 240_000);
});

describe("croft delete --no-undo on a lake", () => {
  const listed = async (l: LakeProject) => (await exec(l, ["restore"])).json.data.versions as { asset: string }[];

  maybe("keeps no copy of the table, removes the versions kept of it, and leaves other assets' versions [slow]", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir, files: { "assets/tally.sql": "-- description: tally\nSELECT 1 AS n\n" }, build: ["orders", "tally"] });
    await agreed(l, ["delete", "orders", "--where", "k = 3"]);
    await agreed(l, ["delete", "tally"]);
    expect((await listed(l)).map((v) => v.asset).sort()).toEqual(["orders", "tally"]);
    const done = await agreed(l, ["delete", "orders", "--no-undo"]);
    expect(done.json.data.result).toMatchObject({ rows: 17, trashed: null, keptNoCopy: { versions: 1 } });
    expect((await listed(l)).map((v) => v.asset)).toEqual(["tally"]);
    // Nothing set aside, and no copy, of orders: only what the other asset's version keeps.
    expect((await trashTables(l)).filter((t) => t.includes("orders"))).toEqual([]);
    expect((await trashTables(l)).length).toBeGreaterThan(0);
    expect(await rows(l, "SELECT table_name FROM duckdb_tables() WHERE database_name = current_database() AND schema_name = 'main' AND table_name = 'orders'")).toEqual([]);
    expect((await exec(l, ["restore", "orders"])).exit).not.toBe(0);
  }, 240_000);

  maybe("with --where: the rows go with no copy, and so do the versions kept of the table", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir });
    await agreed(l, ["delete", "orders", "--where", "k = 3"]);
    const done = await agreed(l, ["delete", "orders", "--where", "k = 4", "--no-undo"]);
    expect(done.json.data.result).toMatchObject({ rows: 3, rowsAfter: 14, trashed: null, keptNoCopy: { versions: 1 } });
    expect(await count(l, "main.orders")).toBe(14);
    // Another machine's trash files are not removed, so the question does not say the rows cannot come back.
    const asked = await cli(["delete", "orders", "--where", "k = 5", "--no-undo"], { cwd: l.p.root, env: l.env });
    await closeAllWarehouses();
    expect(asked.stdout).not.toContain("cannot bring the rows back");
    expect(asked.stdout).toContain("another machine");
    expect(await trashTables(l)).toEqual([]);
    expect(await listed(l)).toEqual([]);
  }, 240_000);
});

describe("what a lake's trash holds", () => {
  maybe("maintain says how many versions there are, their rows and the files they hold [slow]", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir });
    // Enough rows to be written to files rather than into the catalog.
    await lake(l, (sql) => sql.exec("CREATE OR REPLACE TABLE main.orders AS SELECT range AS id, range % 7 AS k, 'o' || range AS note FROM range(5000)"));
    expect((await exec(l, ["maintain", "--dry-run"])).json.data.plan.trash).toEqual({ versions: 0, rows: 0, bytes: 0 });
    await agreed(l, ["delete", "orders", "--where", "k = 3"]);
    await agreed(l, ["delete", "orders"]);
    const planned = (await exec(l, ["maintain", "--dry-run"])).json.data.plan.trash;
    expect(planned).toMatchObject({ versions: 2, rows: 5000 });
    // The copy of the rows and the table set aside, both in files.
    expect(planned.bytes).toBeGreaterThan(10_000);
    const pass = await exec(l, ["maintain"]);
    expect(pass.json.data.report.trash).toMatchObject({ versions: 2, rows: 5000 });
    const said = await cli(["maintain"], { cwd: l.p.root, env: l.env });
    expect(said.stdout).toMatch(/the trash holds 2 versions: 5,000 rows, [\d.]+ [KM]B in files/);
  }, 240_000);
});

describe("an undo copy of a few rows", () => {
  /** What the catalog itself holds of the trash's copies: the rows DuckLake kept inside it, and the files it names. */
  const held = (l: LakeProject) => lake(l, async (sql) => {
    const M = METADATA_ALIAS;
    const tables = await sql.all<{ id: unknown }>(`SELECT t.table_id AS id FROM ${M}.ducklake_table t JOIN ${M}.ducklake_schema s ON s.schema_id = t.schema_id WHERE s.schema_name = '_croft_trash'`);
    const ids = tables.map((t) => Number(t.id));
    let inline = 0;
    for (const n of await sql.all<{ id: unknown; name: string }>(`SELECT table_id AS id, table_name AS name FROM ${M}.ducklake_inlined_data_tables`)) {
      if (ids.includes(Number(n.id))) inline += Number((await sql.all<{ n: unknown }>(`SELECT count(*) AS n FROM ${M}."${n.name}"`))[0]!.n);
    }
    const [files] = await sql.all<{ n: unknown }>(`SELECT count(*) AS n FROM ${M}.ducklake_data_file WHERE table_id IN (${ids.join(", ") || "-1"})`);
    return { inline, files: Number(files!.n) };
  });

  for (const kind of TESTED_KINDS) maybe(`is in the catalog until a maintenance pass moves it to a file, and restores the same from there (${kind} lake) ${kind === "local" ? "[kept]" : "[slow]"}`, async () => {
    const l = await lakeProject(kind, { extensionDir: ready.dir, ...(kind === "postgres" ? { rig } : {}) });
    const before = await rows(l);
    await agreed(l, ["delete", "orders", "--where", "k = 3"]);
    const kept = await held(l);
    expect(kept.files).toBe(0);
    // The three rows, and croft's records of the version.
    expect(kept.inline).toBeGreaterThan(3);
    const pass = await exec(l, ["maintain"]);
    expect(pass.exit, pass.stdout).toBe(0);
    const after = await held(l);
    expect(after.inline).toBe(0);
    expect(after.files).toBeGreaterThan(0);
    await agreed(l, ["restore", "orders"]);
    expect(await rows(l)).toEqual(before);
  }, 240_000);
});

/** A write as maintenance makes it: no transaction of croft's around it. */
async function asPass<T>(l: LakeProject, fn: (sql: Sql) => Promise<T>): Promise<T> {
  const w = openWarehouse({
    path: l.project.paths.database, mode: "read_write", timezone: l.project.timezone, root: l.p.root, stateDir: l.p.stateDir,
    ...lakeOption(l.project, ProjectEnv.load(l.p.root, l.env)), isTTY: false, register: false,
  });
  try {
    return await w.write("test", fn, { runId: "maintenance", transaction: false, touchesLake: false });
  } finally {
    await w.close();
  }
}

/** `sql`, on a connection that is lost at its first DROP TABLE. */
const cutAtDrop = (sql: Sql): Sql => new Proxy(sql, {
  get(target, key) {
    const v = Reflect.get(target, key, target);
    if (typeof v !== "function") return v;
    if (key !== "exec") return v.bind(target);
    return (query: string, params?: unknown[]) => (query.startsWith("DROP TABLE") ? Promise.reject(new Error("cut off here")) : v.call(target, query, params));
  },
});

const codes = (r: { json: { problems: { code: string }[] } }) => r.json.problems.map((p) => p.code);
const retention = (r: { json: { problems: { code: string; message: string; details: Record<string, unknown> }[] } }) => r.json.problems.find((p) => p.code === "TRASH_RETENTION_CHANGE");
const TALLY = { "assets/tally.sql": "-- description: tally\nSELECT 1 AS n\n" };
const longAgo = (l: LakeProject) => lake(l, (sql) => sql.exec("UPDATE _croft.trash SET added_at = '2026-01-01T00:00:00.000Z', trashed_at = '2026-01-01T00:00:00.000Z'"));

describe("a pass that was cut off", () => {
  maybe("leaves a version whole or gone: its row and its tables go in one commit", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir });
    await agreed(l, ["delete", "orders"]);
    await longAgo(l);
    const before = await trashTables(l);
    await expect(asPass(l, (sql) => pruneLakeTrash(cutAtDrop(sql), new Date()))).rejects.toThrow("cut off here");
    expect(await count(l, "_croft.trash")).toBe(1);
    expect(await trashTables(l)).toEqual(before);
    await agreed(l, ["restore", "orders"]);
    expect(await count(l, "main.orders")).toBe(20);
  }, 240_000);

  maybe("a pass that slept between two of its commits drops no copy made meanwhile under a name it listed", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir, files: TALLY, build: ["orders", "tally"] });
    await agreed(l, ["delete", "tally"]);
    await agreed(l, ["delete", "orders"]);
    await longAgo(l);
    let name = "";
    const pruned = await asPass(l, async (sql) => {
      // The one the pass comes to second: the older.
      const [, second] = await readLakeTrash(sql);
      let begins = 0;
      const meanwhile = async () => {
        // Another machine's pass let that one go, and a delete since took the free name.
        name = second!.kept;
        const table = `main."${name}"`;
        await sql.exec(`DELETE FROM _croft.trash WHERE id = $1`, [second!.id]);
        await sql.exec(`DROP TABLE ${table}`);
        await sql.exec(`CREATE TABLE ${table} AS SELECT 1 AS n`);
        await sql.exec(`INSERT INTO _croft.trash SELECT 'a-new-one', $1, $1, now()::VARCHAR, 'delete', NULL, 'table', NULL, 1, $2, true, now()::VARCHAR, 'x', 'x', NULL`, [second!.asset, second!.kept]);
      };
      return await pruneLakeTrash(new Proxy(sql, {
        get(target, key) {
          const v = Reflect.get(target, key, target);
          if (typeof v !== "function") return v;
          if (key !== "exec") return v.bind(target);
          return async (query: string, params?: unknown[]) => {
            if (query.startsWith("BEGIN") && ++begins === 2) await meanwhile();
            return await v.call(target, query, params);
          };
        },
      }), new Date());
    });
    expect(pruned).toBe(1);
    expect(await rows(l, "SELECT id FROM _croft.trash")).toEqual(["a-new-one"]);
    expect(await count(l, `main."${name}"`)).toBe(1);
  }, 240_000);

  maybe("tables left with no version do not stop a delete, a restore or a rebuild of their asset", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir });
    // What a drop cut off after the row and the rows' table left.
    await lake(l, async (sql) => {
      await sql.exec("CREATE SCHEMA IF NOT EXISTS _croft_trash");
      await sql.exec("CREATE TABLE _croft_trash._croft_trash__orders__1__assets AS SELECT * FROM _croft.assets");
    });
    await agreed(l, ["delete", "orders"]);
    await agreed(l, ["restore", "orders"]);
    expect(await count(l, "main.orders")).toBe(20);
    // Set aside under the next number; the version stays after the restore.
    expect((await trashTables(l)).filter((t) => t.startsWith("main|"))).toEqual(["main|_croft_trash__orders__2"]);
  }, 240_000);

  maybe("a pass drops the tables no version names, and no other table", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir });
    await agreed(l, ["delete", "orders", "--where", "k = 3"]);
    const named = await trashTables(l);
    await lake(l, async (sql) => {
      for (const t of ["main._croft_trash__orders__7", "_croft_trash._croft_trash__orders__7__assets", "_croft_trash.kept_20260101T000000_000Z_0a1b2c3d",
        "_croft_trash.kept_20260101T000000_000Z_0a1b2c3d__assets", "_croft_trash.mine", "_croft_trash.kept_by_hand"]) await sql.exec(`CREATE TABLE ${t} AS SELECT 1 AS x`);
    });
    await waited(l);
    const pass = await exec(l, ["maintain"]);
    expect(pass.exit, pass.stdout).toBe(0);
    expect(await trashTables(l)).toEqual([...named, "_croft_trash|kept_by_hand", "_croft_trash|mine"].sort());
  }, 240_000);

  maybe("one asset's version goes without the tables of an asset whose name starts with its table's [slow]", async () => {
    const l = await lakeProject("local", {
      extensionDir: ready.dir, files: { "assets/t.sql": "-- description: t\nSELECT 1 AS n\n", "assets/t__1__x.sql": "-- description: x\nSELECT 2 AS n\n" }, build: ["t", "t__1__x"],
    });
    await agreed(l, ["delete", "t"]);
    await agreed(l, ["delete", "t__1__x"]);
    await waited(l);
    await lake(l, (sql) => sql.exec("UPDATE _croft.trash SET added_at = '2026-01-01T00:00:00.000Z', trashed_at = '2026-01-01T00:00:00.000Z' WHERE asset = 't'"));
    expect((await exec(l, ["maintain"])).exit).toBe(0);
    await agreed(l, ["restore", "t__1__x"]);
    expect(await rows(l, "SELECT name FROM _croft.assets WHERE name = 't__1__x'")).toEqual(["t__1__x"]);
  }, 240_000);
});

describe("the word before the first removal (D224)", () => {
  maybe("another machine of the lake says it in status, run and doctor [slow]", async () => {
    const shared = await rig.lake();
    const a = await lakeProject("postgres", { extensionDir: ready.dir, rig, lake: shared, files: TALLY, build: ["orders", "tally"] });
    const b = await lakeProject("postgres", { extensionDir: ready.dir, rig, lake: shared, files: TALLY, build: [] });
    await agreed(a, ["delete", "orders"]);
    await lake(a, (sql) => putLakeWait(sql, { from: new Date(Date.now() + 5 * DAY).toISOString(), history: false }));
    await longAgo(a);
    for (const args of [["status"], ["run", "tally", "--foreground"], ["doctor"]]) {
      const said = await exec(b, args);
      expect(retention(said)?.details, `${args.join(" ")}: ${said.stdout}`).toMatchObject({ versions: { orders: 1 } });
    }
  }, 240_000);

  for (const kind of ["file", "lake"] as const) maybe(`a plain croft run says it, with --json and without (${kind}) [slow]`, async () => {
    let p: { root: string; stateDir: string };
    let env: Record<string, string> = {};
    if (kind === "lake") {
      const l = await lakeProject("local", { extensionDir: ready.dir, files: TALLY, build: ["orders", "tally"] });
      await agreed(l, ["delete", "orders"]);
      await lake(l, (sql) => putLakeWait(sql, { from: new Date(Date.now() + 5 * DAY).toISOString(), history: false }));
      await longAgo(l);
      p = l.p;
      // A process of its own, which takes a lake in a folder only from a test.
      env = { ...l.env, CROFT_TEST_HARNESS: "1" };
    } else {
      p = makeProject({ files: { "assets/orders.sql": ORDERS_SQL, ...TALLY } });
      const here = { p, env } as unknown as LakeProject;
      expect((await exec(here, ["run", "orders", "tally", "--foreground"])).exit).toBe(0);
      await agreed(here, ["delete", "orders"]);
      const dir = join(p.stateDir, "trash", "orders");
      const sidecar = join(dir, readdirSync(dir).find((f) => f.endsWith(".json"))!);
      writeFileSync(sidecar, JSON.stringify({ ...JSON.parse(readFileSync(sidecar, "utf8")), trashedAt: new Date(Date.now() - 40 * DAY).toISOString() }));
    }
    const human = await spawnCli(p.root, ["run", "tally"], cliEnv(env));
    expect(human.code, human.stdout + human.stderr).toBe(0);
    expect(human.stdout + human.stderr).toContain("TRASH_RETENTION_CHANGE");
    for (const flags of [[], ["--foreground"], ["--unattended"]]) {
      const json = await spawnCli(p.root, ["run", "tally", ...flags, "--json"], cliEnv(env));
      const said = (JSON.parse(json.stdout) as { problems: { code: string }[] }).problems.filter((x) => x.code === "TRASH_RETENTION_CHANGE");
      expect(said.length, `${flags.join(" ")}: ${json.stdout}`).toBe(1);
    }
  }, 240_000);

  maybe("trash files of a machine that comes late are told of, and kept at least 7 days: however old, and after the wait", async () => {
    const file = makeProject({ files: { "assets/orders.sql": ORDERS_SQL } });
    const inFile = { p: file, env: {} } as unknown as LakeProject;
    expect((await exec(inFile, ["run", "orders", "--foreground"])).exit).toBe(0);
    await agreed(inFile, ["delete", "orders"]);
    const l = await lakeProject("local", { extensionDir: ready.dir });
    await waited(l);
    const dir = join(l.p.stateDir, "trash", "orders");
    cpSync(join(file.stateDir, "trash", "orders"), dir, { recursive: true });
    const sidecar = join(dir, readdirSync(dir).find((f) => f.endsWith(".json"))!);
    writeFileSync(sidecar, JSON.stringify({ ...JSON.parse(readFileSync(sidecar, "utf8")), trashedAt: new Date(Date.now() - 90 * DAY).toISOString() }));
    // This machine's own wait for its files, long over too.
    writeFileSync(join(l.p.stateDir, "trash", "30-days.json"), JSON.stringify({ files: "2026-01-01T00:00:00.000Z" }));
    const pass = await exec(l, ["maintain"]);
    expect(pass.exit, pass.stdout).toBe(0);
    expect(await count(l, "_croft.trash")).toBe(1);
    for (const said of [pass, await exec(l, ["status"]), await exec(l, ["restore"])]) {
      const details = retention(said)?.details as { imported?: { from: string; versions: Record<string, number> } } | undefined;
      expect(details?.imported?.versions, said.stdout).toEqual({ orders: 1 });
      expect(Date.parse(details!.imported!.from) - Date.now()).toBeGreaterThan(7 * DAY);
    }
    expect(retention(pass)!.message).toContain("1 version of orders");
  }, 240_000);
});

describe("a lake restored into another folder", () => {
  maybe("waits again before it removes anything: the wait it holds was of the folder it was backed up from", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir });
    await agreed(l, ["delete", "orders"]);
    await longAgo(l);
    await lake(l, (sql) => putLakeWait(sql, { from: "2026-01-01T00:00:00.000Z", history: false, folder: "s3://before/the-restore/" }));
    const first = await exec(l, ["maintain"]);
    expect(first.exit, first.stdout).toBe(0);
    expect(await count(l, "_croft.trash")).toBe(1);
    expect(retention(await exec(l, ["status"]))).toBeDefined();
  }, 240_000);
});

describe("a damaged retention.from row", () => {
  maybe("starts a new wait: nothing is removed, and no command fails [slow]", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir });
    await agreed(l, ["delete", "orders"]);
    await longAgo(l);
    for (const value of ["garbage", '"x"', "null", "{}", '{"from":"soon","history":true}', '{"from":null}', '{"from":"2026-07-11T12:00:00.000Z"', '{"from":5}']) {
      await lake(l, (sql) => sql.exec(`DELETE FROM _croft.meta WHERE key = 'retention.from'`));
      await lake(l, (sql) => sql.exec(`INSERT INTO _croft.meta (key, value) VALUES ('retention.from', '${value}')`));
      const pass = await exec(l, ["maintain"]);
      expect(pass.exit, `${value}: ${pass.stdout}`).toBe(0);
      expect(codes(pass), value).toEqual(["TRASH_RETENTION_CHANGE"]);
      expect(Date.parse(pass.json.data.report.waitingUntil) - Date.now(), value).toBeGreaterThan(6.9 * DAY);
      expect(await count(l, "_croft.trash"), value).toBe(1);
      expect((await exec(l, ["status"])).exit, value).toBe(0);
    }
  }, 240_000);
});
