// `croft backup` of a lake (db/lake-backup.ts; DESIGN.md D151; option 07, slice 3): a project whose warehouse is a lake, backed up by the real
// command in this process, and put back by the steps `croft docs backup` gives, into a fresh catalog and a fresh bucket folder (or a fresh SQLite
// catalog and folder), where the same tables, rows and bookkeeping read back. A Postgres and an S3-compatible store are children of this test.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { cleanup, cli, makeProject } from "../cli/commands/inspect-testkit.ts";
import { lakeProject, type LakeProject, ORDERS_SQL } from "../cli/commands/lake-project-testkit.ts";
import { IN_CI } from "./extension-dir-testkit.ts";
import { lakeRigReady, type LakeRig, READER_LOGIN, startLakeRig, WRITER_LOGIN } from "./lake-testkit.ts";
import { findPgDump } from "./lake-backup.ts";
import { putLakeWait } from "./lake-maintenance.ts";
import { ProjectEnv } from "../project/env.ts";
import { backupRunning, lakeOption, markBackupRunning } from "./lake.ts";
import { closeAllWarehouses, openWarehouse } from "./warehouse.ts";

const ready = lakeRigReady();
if (!ready.ready) console.warn(`[lake-backup.test] SKIPPING: ${ready.skipReason}`);
const maybe = ready.ready ? test : test.skip;
// A Postgres lake's backup needs pg_dump and pg_restore: locally their absence skips with a reason; in CI it fails (scripts/check-mode-tools.ts).
const pgDump = findPgDump(process.env);
const havePgTools = pgDump !== null && existsSync(join(dirname(pgDump), "pg_restore"));
if (ready.ready && !havePgTools) {
  const why = "pg_dump and pg_restore are not installed (the Postgres client tools)";
  if (IN_CI) throw new Error(`CI must have the Postgres client tools for the lake backup tests: ${why}`);
  console.warn(`[lake-backup.test] SKIPPING the Postgres lake's backup: ${why}`);
}
const maybePg = ready.ready && havePgTools ? test : test.skip;

let rig: LakeRig;
beforeAll(async () => {
  if (ready.ready) rig = await startLakeRig();
}, 120_000);
afterAll(async () => {
  await closeAllWarehouses();
  await rig?.stop();
  await cleanup();
});

const run = async (l: LakeProject, args: string[], env: Record<string, string> = {}) => {
  const r = await cli([...args, "--json"], { cwd: l.p.root, env: { ...l.env, ...env } });
  await closeAllWarehouses();
  return r;
};

/** Everything a lake holds that a person can read: the tables of main and croft's own bookkeeping, as rows. */
async function snapshotOf(l: LakeProject): Promise<Record<string, unknown>> {
  const names = (await run(l, ["query", "select table_schema || '.' || table_name as t from information_schema.tables where table_schema in ('main', '_croft') order by 1"])).json.data.rows.map((r: { t: string }) => r.t) as string[];
  const out: Record<string, unknown> = {};
  for (const t of names) {
    const rows = (await run(l, ["query", `select * from ${t}`, "--limit", "10000", "--full-values"])).json.data.rows as Record<string, unknown>[];
    // Row order is not part of what a table holds; the bookkeeping's own order number is, and it is in the rows.
    out[t] = rows.map((r) => JSON.stringify(r)).sort();
  }
  return out;
}

/** The files under a folder, relative, with sizes. */
function tree(dir: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of readdirSync(dir, { recursive: true }).map(String).sort()) if (statSync(join(dir, f)).isFile()) out[f] = statSync(join(dir, f)).size;
  return out;
}

/** `croft docs backup`'s steps into a fresh database and a fresh bucket folder of the rig: the project pointed at them, as a project of its own. */
async function restoreBackup(l: LakeProject, backup: string): Promise<LakeProject> {
  const fresh = await rig.lake();
  const pgRestore = join(dirname(pgDump!), "pg_restore");
  const restored = Bun.spawnSync([pgRestore, "--no-owner", "--host", rig.pg.host, "--port", String(rig.pg.port), "--username", WRITER_LOGIN.user, "--dbname", fresh.db, join(backup, "catalog.dump")],
    { env: { PATH: "/usr/bin:/bin", PGPASSWORD: WRITER_LOGIN.password }, stdout: "pipe", stderr: "pipe" });
  expect(restored.exitCode, restored.stderr.toString()).toBe(0);
  cpSync(join(backup, "lake-data"), join(rig.s3.root, fresh.bucket, fresh.folder), { recursive: true });
  await rig.pg.sql(`UPDATE ducklake_metadata SET value = 's3://${fresh.bucket}/${fresh.folder}/' WHERE key = 'data_path'`, fresh.db);
  const root2 = join(dirname(l.p.root), `${basename(l.p.root)}-restored-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(join(root2, ".croft"), { recursive: true });
  cpSync(join(l.p.root, "assets"), join(root2, "assets"), { recursive: true });
  mkdirSync(join(root2, "node_modules", "@zabaca"), { recursive: true });
  cpSync(join(l.p.root, "node_modules", "@zabaca"), join(root2, "node_modules", "@zabaca"), { recursive: true, verbatimSymlinks: true });
  cpSync(join(backup, "runs.sqlite"), join(root2, ".croft", "runs.sqlite"));
  const config = JSON.parse(readFileSync(join(l.p.root, "croft.json"), "utf8"));
  writeFileSync(join(root2, "croft.json"), JSON.stringify({ ...config, lake: fresh.block }));
  writeFileSync(join(root2, ".env"), Object.entries(fresh.env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  return { ...l, p: { ...l.p, root: root2 }, env: { CROFT_EXTENSION_DIR: ready.dir }, shared: fresh };
}

describe("croft backup of a lake", () => {
  maybe("a local lake: the catalog, the folder, run history and the trash are copied as one moment, and put back into a fresh lake they read back equal [slow]", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir });
    const before = await snapshotOf(l);
    const made = await run(l, ["backup"]);
    expect(made.exit, made.stdout + made.stderr).toBe(0);
    const b = made.json.data;
    expect(b.lake).toMatchObject({ kind: "local", catalog: { file: "catalog.sqlite", tool: "sqlite VACUUM INTO" }, data: { dir: "lake-data", reused: 0 } });
    expect(b.lake.data.files).toBeGreaterThan(0);
    expect(b.lake.snapshot).toBeGreaterThan(0);
    expect(Object.keys(tree(b.path)).sort()).toEqual(expect.arrayContaining(["backup.json", "catalog.sqlite", "runs.sqlite"]));
    const manifest = JSON.parse(readFileSync(join(b.path, "backup.json"), "utf8"));
    expect(manifest.lake).toMatchObject({ kind: "local", snapshot: b.lake.snapshot });
    // The manifest names the lake, not the warehouse.duckdb that croft.json says and a lake does not have (D164).
    expect(manifest.project.database).toBe(l.project.databaseLabel);
    expect(manifest.project.database).not.toContain("warehouse.duckdb");
    expect(JSON.stringify(manifest)).not.toMatch(/password|secret/i);
    // Put back (croft docs backup): the catalog and the folder to a new place, the stored folder path changed, and the project pointed at them.
    const root2 = join(dirname(l.p.root), `${basename(l.p.root)}-restored`);
    mkdirSync(join(root2, "lake"), { recursive: true });
    cpSync(join(b.path, "catalog.sqlite"), join(root2, "lake", "catalog.sqlite"));
    cpSync(join(b.path, "lake-data"), join(root2, "lake", "data"), { recursive: true });
    const { Database } = await import("bun:sqlite");
    const db = new Database(join(root2, "lake", "catalog.sqlite"));
    db.run("UPDATE ducklake_metadata SET value = ? WHERE key = 'data_path'", [`${join(root2, "lake", "data")}/`]);
    db.close();
    cpSync(join(l.p.root, "croft.json"), join(root2, "croft.json"));
    cpSync(join(l.p.root, "assets"), join(root2, "assets"), { recursive: true });
    mkdirSync(join(root2, "node_modules", "@zabaca"), { recursive: true });
    cpSync(join(l.p.root, "node_modules", "@zabaca"), join(root2, "node_modules", "@zabaca"), { recursive: true, verbatimSymlinks: true });
    mkdirSync(join(root2, ".croft"), { recursive: true });
    cpSync(join(b.path, "runs.sqlite"), join(root2, ".croft", "runs.sqlite"));
    const l2: LakeProject = { ...l, p: { ...l.p, root: root2 } };
    expect(await snapshotOf(l2)).toEqual(before);
    const status = await run(l2, ["status"]);
    expect(status.exit).toBe(0);
    expect(status.json.data.assets[0]).toMatchObject({ asset: "orders", status: "ok" });
  }, 240_000);

  maybe("a file the catalog names that was not copied whole fails the backup, and nothing is kept", async () => {
    // Large enough to be a file of the lake: DuckLake keeps a small table's rows in the catalog.
    const l = await lakeProject("local", { extensionDir: ready.dir, files: { "assets/big.sql": "-- description: b\nselect range as i from range(100000)\n" }, build: ["big"] });
    const { backupLake } = await import("./lake-backup.ts");
    const { ProjectEnv } = await import("../project/env.ts");
    const { loadProject } = await import("../project/root.ts");
    const data = join(l.p.root, "lake", "data");
    const file = () => join(data, readdirSync(data, { recursive: true }).map(String).find((f) => f.endsWith(".parquet"))!);
    const whole = readFileSync(file());
    const path = file();
    // As another machine's maintenance, or the store, can while the copy runs.
    for (const lose of [() => rmSync(path), () => writeFileSync(path, "cut short")]) {
      // The catalog still names it: the lake has lost it, which the person is told with the file, the table and what to do.
      await expect(backupLake(loadProject({ root: l.p.root }), ProjectEnv.load(l.p.root, l.env), { afterDump: lose }))
        .rejects.toMatchObject({ code: "LAKE_BACKUP_FAILED", problem: {
          effect: "nothing was written: no partial backup is left", retryable: false,
          message: expect.stringContaining(`${relative(data, path)} of main.big`), hint: expect.stringContaining("lake-data/ of an earlier backup"),
          details: { lost: true, tables: ["main.big"], missing: [relative(data, path)] },
        } });
      await closeAllWarehouses();
      expect(readdirSync(join(l.p.stateDir, "backups"))).toEqual([]);
      writeFileSync(path, whole);
    }
    // Rows deleted from a file are a file of their own, and are found whole like the rest.
    const project = loadProject({ root: l.p.root });
    const w = openWarehouse({
      path: project.paths.database, mode: "read_write", timezone: project.timezone, root: project.root, stateDir: project.paths.stateDir,
      ...lakeOption(project, ProjectEnv.load(l.p.root, l.env)), isTTY: false, register: false,
    });
    await w.write("delete", (tx) => tx.exec("DELETE FROM main.big WHERE i % 2 = 0"), { runId: "r_delete" });
    await w.close();
    await closeAllWarehouses();
    const made = await run(l, ["backup"]);
    expect(made.exit, made.stdout).toBe(0);
    expect(Object.keys(tree(join(made.json.data.path, "lake-data"))).some((f) => f.includes("delete"))).toBe(true);
    // And what maintenance rewrites.
    expect((await run(l, ["maintain"])).exit).toBe(0);
    const after = await run(l, ["backup"]);
    expect(after.exit, after.stdout).toBe(0);
  }, 240_000);

  // One lost file must not leave everything else without a backup; asked for by name, and never taken for a whole one.
  maybe("asked for by name, a backup of a lake that has lost a file is kept, marked incomplete everywhere it is read", async () => {
    const files = { "assets/big.sql": "-- description: b\nselect range as i from range(100000)\n", "assets/other.sql": "-- description: o\nselect range as i from range(100000)\n" };
    const l = await lakeProject("local", { extensionDir: ready.dir, files, build: ["big", "other"] });
    const data = join(l.p.root, "lake", "data");
    const file = join(data, readdirSync(data, { recursive: true }).map(String).find((f) => f.startsWith("main/big/") && f.endsWith(".parquet"))!);
    const held = readFileSync(file);
    rmSync(file);
    const refused = await run(l, ["backup"]);
    expect(refused.json.problems[0], refused.stdout).toMatchObject({ code: "LAKE_BACKUP_FAILED", hint: expect.stringContaining("croft backup --allow-missing") });
    expect(readdirSync(join(l.p.stateDir, "backups"))).toEqual([]);

    const made = await run(l, ["backup", "--allow-missing"]);
    expect(made.exit, made.stdout).toBe(0);
    const missing = [{ file: relative(data, file), table: "main.big", bytes: held.length }];
    expect(made.json.data.lake.incomplete).toEqual({ missing });
    expect(made.json.problems).toMatchObject([{ code: "LAKE_BACKUP_INCOMPLETE", severity: "warning", details: { missing } }]);
    const path = made.json.data.path as string;
    expect(path).toEndWith("-incomplete");
    const manifest = JSON.parse(readFileSync(join(path, "backup.json"), "utf8"));
    expect(manifest).toMatchObject({ croftBackup: 2, restore: expect.stringContaining("INCOMPLETE"), lake: { incomplete: { missing } } });
    expect(readFileSync(join(path, "INCOMPLETE.txt"), "utf8")).toContain(`${basename(file)}  main.big`);
    const human = await cli(["backup", "--allow-missing"], { cwd: l.p.root, env: l.env });
    await closeAllWarehouses();
    expect(human.stdout).toContain("INCOMPLETE");
    expect(human.stdout).toContain(`${basename(file)} of main.big`);

    // Doctor counts them apart, and the newest backup it names is a whole one.
    const only = (await run(l, ["doctor"])).json.data.checks.find((c: { id: string }) => c.id === "backups");
    expect(only.text).toContain("no whole backup");
    expect(only.text).toContain("2 incomplete");
    writeFileSync(file, held);
    const whole = await run(l, ["backup", "--allow-missing"]);
    expect([whole.exit, whole.json.problems], whole.stdout).toEqual([0, []]);
    expect(whole.json.data.path).not.toEndWith("-incomplete");
    expect(whole.json.data.lake.incomplete).toBeUndefined();
    expect(JSON.parse(readFileSync(join(whole.json.data.path, "backup.json"), "utf8")).croftBackup).toBe(1);
    const both = (await run(l, ["doctor"])).json.data.checks.find((c: { id: string }) => c.id === "backups");
    expect(both.text).toMatch(/1 by croft backup, .*newest .* · 2 incomplete/);
  }, 240_000);

  // Every command that needs the file says which one, rather than calling it a fault of croft's.
  maybe("a command that needs a file the lake has lost names it", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir, files: { "assets/big.sql": "-- description: b\nselect range as i from range(100000)\n" }, build: ["big"] });
    const data = join(l.p.root, "lake", "data");
    const file = readdirSync(data, { recursive: true }).map(String).find((f) => f.endsWith(".parquet"))!;
    const asked = await run(l, ["delete", "big"]);
    rmSync(join(data, file));
    const commands = [["query", "select sum(i) from big"], ["run", "big", "--foreground"], ["run", "big", "--rebuild", "--foreground"],
      ["delete", "big", "--where", "i < 3"]];
    for (const argv of commands) {
      const r = await run(l, argv);
      const p = r.json.problems.find((x: { severity: string }) => x.severity === "error");
      expect([p?.code, p?.retryable ?? false], `${argv.join(" ")}: ${r.stdout.slice(0, 600)}`).toEqual(["LAKE_FILE_MISSING", false]);
      expect(p.message).toContain(file);
      expect(p.docs).toBe("croft docs LAKE_FILE_MISSING");
    }
    // Dropping the whole table reads no file, so it goes (D222); the version it keeps holds the hole the table had.
    expect((await run(l, ["confirm", asked.json.confirmation.token])).exit).toBe(0);
    const back = await run(l, ["restore", "big"]);
    const confirmed = back.exit === 5 ? await run(l, ["confirm", back.json.confirmation.token]) : back;
    expect(confirmed.json.problems.find((x: { severity: string }) => x.severity === "error")?.code, confirmed.stdout.slice(0, 600)).toBe("LAKE_FILE_MISSING");
  }, 240_000);

  // A file that is there and not whole, and a store that says no, are not faults of the statement that met them either.
  maybe("a command over a shared lake says when a file is cut short, and when the store refuses it [slow]", async () => {
    const files = { "assets/big.sql": "-- description: b\nselect range as i from range(100000)\n", "assets/sum.sql": "-- description: s\nselect sum(i) as s from big\n" };
    const l = await lakeProject("postgres", { rig, extensionDir: ready.dir, files, build: ["big", "sum"] });
    const folder = join(rig.s3.root, l.shared!.bucket, l.shared!.folder);
    const file = join(folder, readdirSync(folder, { recursive: true }).map(String).find((f) => f.includes("big") && f.endsWith(".parquet"))!);
    const whole = readFileSync(file);
    const commands = [["query", "select sum(i) from big"], ["run", "sum", "--rebuild", "--foreground"], ["preview", "sum"], ["describe", "big"], ["delete", "big", "--where", "i < 3"]];
    const says = async (code: string, words: string) => {
      for (const argv of commands) {
        const r = await run(l, argv);
        const p = r.json.problems.find((x: { severity: string }) => x.severity === "error");
        expect([p?.code, p?.retryable ?? false], `${argv.join(" ")}: ${r.stdout.slice(0, 600)}`).toEqual([code, false]);
        expect(p.message, argv.join(" ")).toContain(words);
      }
    };

    // Cut in half, a range of its end starts past what is there; a few bytes short, the store sends less than asked.
    writeFileSync(file, whole.subarray(0, whole.length >> 1));
    await says("LAKE_FILE_MISSING", "back");
    const doctor = await run(l, ["doctor"]);
    expect(doctor.json.data.checks.find((c: { id: string }) => c.id === "lake.store")).toMatchObject({ status: "error", code: "LAKE_FILE_MISSING", text: expect.stringContaining(basename(file)) });
    writeFileSync(file, whole.subarray(0, whole.length - 4));
    await says("LAKE_FILE_MISSING", "back");
    writeFileSync(file, whole);

    const deny = (what: "denyReads" | "denyLists" | "expired", on: 0 | 1) => fetch(`http://${rig.s3.endpoint}/__control?${what}=${on}`, { method: "POST" });
    await deny("denyReads", 1);
    try {
      await says("LAKE_STORE_REFUSED", "(HTTP 403)");
    } finally {
      await deny("denyReads", 0);
    }
    await deny("expired", 1);
    try {
      await says("LAKE_STORE_REFUSED", "the session token has expired");
      // Doctor's own look at the bucket counts it as the key's refusal, not as a mistaken address to try again.
      const looked = (await run(l, ["doctor"])).json.problems.find((x: { code: string; message: string }) => x.message.includes("could not read the lake's bucket"));
      expect(looked, JSON.stringify(looked)).toMatchObject({ code: "LAKE_ATTACH_FAILED", retryable: false, hint: expect.stringContaining("refused the read-only bucket key") });
    } finally {
      await deny("expired", 0);
    }
    await deny("denyLists", 1);
    try {
      const r = await run(l, ["maintain", "--orphans"]);
      expect(r.json.problems[0], r.stdout).toMatchObject({ code: "LAKE_STORE_REFUSED" });
    } finally {
      await deny("denyLists", 0);
    }
  }, 240_000);

  // DuckDB quotes a value it cannot convert, so a table's own words are in its messages.
  maybe("a value that holds the words of a lake's failure is a failed cast like any other, with a lake and without [slow]", async () => {
    const lake = await lakeProject("postgres", { rig, extensionDir: ready.dir });
    const file = makeProject({ files: { "files/x.csv": "a,b\n1,2\n" } });
    const uuid = "01a2ab6f-2826-747b-97da-888813ee5e51";
    // A file's warehouse is opened one way for a process's whole life, so the project without a lake runs the command as its own.
    const alone = async (args: string[]) => {
      const c = Bun.spawn([process.execPath, join(import.meta.dir, "..", "..", "bin", "croft.mjs"), ...args, "--json"], { cwd: file.root, stdout: "pipe", stderr: "ignore" });
      const out = await new Response(c.stdout).text();
      return { exit: await c.exited, stdout: out, json: JSON.parse(out) };
    };
    const cases = [[lake.p.root, (args: string[]) => run(lake, args)], [file.root, alone]] as const;
    for (const [root, croft] of cases) {
      // Without a lake too, the words name a folder a lake of this process has.
      const folder = lake.bucket;
      const words = [
        "Content-Length from server mismatches requested range",
        `HTTP Error: HTTP GET error reading '${folder}main/t/ducklake-${uuid}.parquet' (HTTP 403 Forbidden)`,
        `IO Error: Cannot open file "${folder}main/t/ducklake-${uuid}.parquet": No such file or directory`,
        "Request returned HTTP 403 for HTTP GET to 'https://api.example.com/x?X-Amz-Signature=SIG&sig=1'",
      ];
      const q = (v: string) => `'${v.replaceAll("'", "''")}'`;
      writeFileSync(join(root, "assets", "logs.sql"), `-- description: l\nselect * from (values ${words.map((w, i) => `(${i}, ${q(w)})`).join(", ")}) t(id, msg)\n`);
      expect((await croft(["run", "logs", "--foreground"])).exit).toBe(0);
      for (const i of words.keys()) {
        writeFileSync(join(root, "assets", "casted.sql"), `-- description: c\nselect msg::int as n from logs where id = ${i}\n`);
        for (const argv of [["query", `select msg::int from logs where id = ${i}`], ["run", "casted", "--foreground"], ["delete", "logs", "--where", `id = ${i} and msg::int = 1`]]) {
          const r = await croft(argv);
          const errors = r.json.problems.filter((x: { severity: string }) => x.severity === "error");
          expect(errors.length, `${argv.join(" ")}: ${r.stdout.slice(0, 600)}`).toBeGreaterThan(0);
          for (const x of errors) expect(x.code, `${argv.join(" ")}: ${x.message}`).not.toStartWith("LAKE_");
          expect(JSON.stringify(errors), argv.join(" ")).toContain("Could not convert");
        }
      }
    }
  }, 240_000);

  maybe("a maintenance pass that meets a file the lake has lost says so, and not that nothing was lost", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir, files: { "assets/big.sql": "-- description: b\nselect range as i from range(100000)\n" }, build: ["big"] });
    // So many rows deleted that the pass rewrites the file.
    const asked = await run(l, ["delete", "big", "--where", "i < 99000"]);
    expect((await run(l, ["confirm", asked.json.confirmation.token])).exit).toBe(0);
    const data = join(l.p.root, "lake", "data");
    const file = readdirSync(data, { recursive: true }).map(String).find((f) => f.startsWith("main/big/") && f.endsWith(".parquet") && !f.includes("delete"))!;
    rmSync(join(data, file));
    const later = { CROFT_NOW: new Date(Date.now() + 40 * 86_400_000).toISOString() };
    const passed = await run(l, ["maintain"], later);
    const said = [passed.json.problems[0], (await run(l, ["status"], later)).json.problems.find((x: { code: string }) => x.code.startsWith("LAKE_"))];
    for (const p of said) {
      expect(p, passed.stdout.slice(0, 900)).toMatchObject({ code: "LAKE_FILE_MISSING", severity: "warning", message: expect.stringContaining(basename(file)) });
      expect(p.hint).toContain("croft backup names every file");
      expect(p.hint).not.toContain("nothing was lost");
    }
  }, 240_000);

  maybe("files that an older croft's maintenance removes between the dump and the copy fail the backup", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir, files: { "assets/big.sql": "-- description: b\nselect range as i from range(100000)\n" }, build: ["big"] });
    const { backupLake } = await import("./lake-backup.ts");
    const { ProjectEnv } = await import("../project/env.ts");
    const { loadProject } = await import("../project/root.ts");
    const data = join(l.p.root, "lake", "data");
    const file = readdirSync(data, { recursive: true }).map(String).find((f) => f.endsWith(".parquet"))!;
    // As 0.6.0 does, which takes no turns with a backup: the catalog stops naming the file and the file goes.
    const afterCatalog = async () => {
      const { Database } = await import("bun:sqlite");
      const db = new Database(join(l.p.root, "lake", "catalog.sqlite"));
      db.run("DELETE FROM ducklake_data_file WHERE path LIKE ?", [`%${basename(file)}`]);
      db.close();
      rmSync(join(data, file));
    };
    // Asked to keep one without lost files too: these are not lost, and running it again gets them.
    await expect(backupLake(loadProject({ root: l.p.root }), ProjectEnv.load(l.p.root, l.env), { afterCatalog, allowMissing: true }))
      .rejects.toMatchObject({ code: "LAKE_BACKUP_FAILED", problem: {
        retryable: true, message: expect.stringContaining(`${basename(file)} of main.big`), hint: expect.stringContaining("run croft backup again"),
        details: { tables: ["main.big"], missing: [file] },
      } });
    await closeAllWarehouses();
    expect(readdirSync(join(l.p.stateDir, "backups"))).toEqual([]);
  }, 240_000);

  // An answer that is wrong or missing is an outage, not a loss: nothing may be kept as "incomplete" on its word.
  maybePg("a store that cannot be believed gives no backup, whole or incomplete; only a file it says it has not got is lost [slow]", async () => {
    const big = (n: number) => `-- description: b${n}\nselect range + ${n} as i from range(100000)\n`;
    const l = await lakeProject("postgres", { extensionDir: ready.dir, rig, files: { "assets/big.sql": big(0), "assets/other.sql": big(1) }, build: ["big", "other"] });
    const folder = join(rig.s3.root, l.shared!.bucket, l.shared!.folder);
    const parquet = Object.keys(tree(folder)).filter((f) => f.endsWith(".parquet")).sort();
    const lost = parquet.find((f) => f.startsWith("main/big/"))!;
    /** What the store in front answers: the true store's answer unless a case says otherwise. */
    let listing: (xml: string) => string = (x) => x;
    let file: (key: string) => Response | null | Promise<Response | null> = () => null;
    const front = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, async fetch(req) {
      const url = new URL(req.url);
      const listed = url.searchParams.has("list-type");
      const given = listed ? null : await file(decodeURIComponent(url.pathname).slice(1));
      if (given) return given;
      const real = await fetch(`http://${rig.s3.endpoint}${url.pathname}${url.search}`, { headers: req.headers });
      return listed ? new Response(listing(await real.text()), { status: real.status }) : new Response(real.body, { status: real.status });
    } });
    const config = join(l.p.root, "croft.json");
    const json = JSON.parse(readFileSync(config, "utf8"));
    json.lake.bucket.endpoint = `127.0.0.1:${front.port}`;
    writeFileSync(config, JSON.stringify(json));
    const backups = () => (existsSync(join(l.p.stateDir, "backups")) ? readdirSync(join(l.p.stateDir, "backups")) : []);
    const backup = async (...args: string[]) => run(l, ["backup", ...args], { CROFT_PG_DUMP: pgDump! });
    const refused = async (why: string, ...args: string[]) => {
      const r = await backup(...args);
      expect([r.exit, r.json.problems[0]?.code, backups()], `${why}: ${r.stdout.slice(0, 600)}`).toEqual([1, "LAKE_BACKUP_FAILED", []]);
      return r.json.problems[0];
    };
    const without = (key: string) => (xml: string) => xml.replace(/<Contents>[\s\S]*?<\/Contents>/g, (c) => (c.includes(key) ? "" : c));
    const xmlError = (code: string, status: number) => new Response(`<Error><Code>${code}</Code></Error>`, { status });
    try {
      listing = () => "<html>sorry</html>";
      await refused("a page in place of the listing", "--allow-missing");
      // Another store with a bucket of that name: a whole listing with nothing in it, and no file under any key.
      listing = (x) => x.replace(/<Contents>[\s\S]*?<\/Contents>/g, "");
      file = () => xmlError("NoSuchKey", 404);
      expect((await refused("an empty bucket", "--allow-missing")).message).toContain("none of the");
      listing = without(lost);
      file = () => null;
      await refused("the listing leaves out a file the store has", "--allow-missing");
      const held = readFileSync(join(folder, lost));
      rmSync(join(folder, lost));
      listing = (x) => x;
      file = (key) => (key.endsWith(lost) ? xmlError("NoSuchBucket", 404) : null);
      await refused("the bucket is not there when the file is asked for", "--allow-missing");
      file = (key) => (key.endsWith(lost) ? new Response("not found", { status: 404 }) : null);
      await refused("a 404 that says nothing of the file", "--allow-missing");
      writeFileSync(join(folder, lost), held);
      // One download fails while the others are still going: nothing of the folder may come back after it was removed.
      file = async (key) => {
        if (key.endsWith(lost)) return xmlError("InternalError", 500);
        await Bun.sleep(700); // timing-gap: the other downloads must still be under way when the first fails
        return null;
      };
      await refused("a download fails");
      await Bun.sleep(1500); // timing-gap: time for a download left running to write its file
      expect(backups()).toEqual([]);
      // Really lost: kept, when asked for, and said by its whole path.
      file = () => null;
      rmSync(join(folder, lost));
      expect((await refused("a lost file, not asked for")).message).toContain(lost);
      const read = await run(l, ["query", "select sum(i) from big"]);
      expect([read.json.problems[0].code, read.json.problems[0].message], read.stdout.slice(0, 600)).toEqual(["LAKE_FILE_MISSING", expect.stringContaining(lost)]);
      const made = await backup("--allow-missing");
      expect(made.exit, made.stdout.slice(0, 600)).toBe(0);
      expect(made.json.data.lake.incomplete.missing).toMatchObject([{ file: lost, table: "main.big" }]);
      expect(readFileSync(join(made.json.data.path, "INCOMPLETE.txt"), "utf8")).toContain(lost);
    } finally {
      await front.stop(true);
    }
  }, 300_000);

  // The names alone say nothing: a file in the wrong folder is not where the catalog will look for it.
  maybe("a file of a local lake that is not at its own path is not there, and a folder that is gone is no lake to back up", async () => {
    const l = await lakeProject("local", { extensionDir: ready.dir, files: { "assets/big.sql": "-- description: b\nselect range as i from range(100000)\n" }, build: ["big"] });
    const data = join(l.p.root, "lake", "data");
    const rel = readdirSync(data, { recursive: true }).map(String).find((f) => f.endsWith(".parquet"))!;
    renameSync(join(data, rel), join(data, basename(rel)));
    for (const args of [["backup"], ["backup", "--allow-missing"]]) {
      const r = await run(l, args);
      expect([r.exit, r.json.problems[0]?.code], r.stdout).toEqual([1, "LAKE_BACKUP_FAILED"]);
    }
    rmSync(data, { recursive: true });
    const gone = await run(l, ["backup", "--allow-missing"]);
    expect([gone.exit, gone.json.problems[0]?.code, gone.json.problems[0]?.message], gone.stdout).toEqual([1, "LAKE_BACKUP_FAILED", expect.stringContaining("none of the")]);
    expect(readdirSync(join(l.p.stateDir, "backups"))).toEqual([]);
  }, 240_000);

  maybePg("a Postgres lake: pg_dump of the catalog and a mirror of the bucket folder; a second backup reuses the files the first holds; it restores to a fresh catalog and a fresh bucket (acceptance 7) [slow]", async () => {
    const l = await lakeProject("postgres", { extensionDir: ready.dir, rig });
    const before = await snapshotOf(l);
    const first = await run(l, ["backup"], { CROFT_PG_DUMP: pgDump! });
    expect(first.exit, first.stdout + first.stderr).toBe(0);
    const a = first.json.data;
    expect(a.lake).toMatchObject({ kind: "postgres", catalog: { file: "catalog.dump" }, data: { dir: "lake-data", reused: 0 } });
    expect(a.lake.catalog.tool).toMatch(/pg_dump/);
    // The mirror is the store's folder, file for file.
    const stored = tree(join(rig.s3.root, l.shared!.bucket, l.shared!.folder));
    expect(Object.keys(stored).length).toBeGreaterThan(0);
    expect(tree(join(a.path, "lake-data"))).toEqual(stored);
    expect(a.lake.data.files).toBe(Object.keys(stored).length);
    expect(existsSync(join(a.path, "catalog.dump"))).toBe(true);
    // No credential in the manifest, the output, or the dump's tool line.
    for (const secret of [WRITER_LOGIN.password, READER_LOGIN.password]) expect(first.stdout + readFileSync(join(a.path, "backup.json"), "utf8")).not.toContain(secret);
    // A file the bucket has lost, which the catalog still names: said as that, with the file and the table.
    const lost = join(rig.s3.root, l.shared!.bucket, l.shared!.folder, Object.keys(stored).find((f) => f.endsWith(".parquet"))!);
    const held = readFileSync(lost);
    rmSync(lost);
    const failed = await run(l, ["backup"], { CROFT_PG_DUMP: pgDump! });
    expect(failed.json.problems[0], failed.stdout.slice(0, 1500)).toMatchObject({ code: "LAKE_BACKUP_FAILED", retryable: false, details: { lost: true, missing: [relative(join(rig.s3.root, l.shared!.bucket, l.shared!.folder), lost)] } });
    expect(failed.json.problems[0].message).toMatch(new RegExp(`${basename(lost)} of (main|_croft)\\.\\w+`));
    writeFileSync(lost, held);
    // A change, then a second backup: the files that were there are linked, not downloaded again.
    writeFileSync(join(l.p.root, "assets", "orders.sql"), ORDERS_SQL.replace("range % 7", "range % 5"));
    expect((await run(l, ["run", "orders", "--foreground"])).exit).toBe(0);
    const after = await snapshotOf(l);
    expect(after).not.toEqual(before);
    const second = await run(l, ["backup"], { CROFT_PG_DUMP: pgDump! });
    expect(second.exit, second.stdout + second.stderr).toBe(0);
    expect(second.json.data.path).not.toBe(a.path);
    expect(second.json.data.lake.data.reused).toBeGreaterThanOrEqual(Object.keys(stored).length);
    expect(second.json.data.lake.snapshot).toBeGreaterThan(a.lake.snapshot);
    // Put back, as `croft docs backup` says: a fresh database and a fresh folder, the dump restored as the writer, the files copied, the stored
    // folder changed, and a project pointed at them.
    const l2 = await restoreBackup(l, second.json.data.path);
    expect(await snapshotOf(l2)).toEqual(after);
    // The stored folder was changed with one UPDATE, and nothing in the restored lake looks like a file the lake does not own: two days on
    // (every file is then old enough to be listed), the lake lists none.
    const twoDays = { CROFT_NOW: new Date(Date.now() + 2 * 86_400_000).toISOString() };
    const clean = await run(l2, ["maintain", "--orphans", "--dry-run"], twoDays);
    expect(clean.exit, clean.stdout + clean.stderr).toBe(0);
    expect(clean.json.data.orphans.files).toEqual([]);
    // The restored lake is a lake like any: a run changes nothing, and writes go to the fresh bucket only.
    const again = await run(l2, ["run", "orders", "--foreground"]);
    expect(again.exit, again.stdout + again.stderr).toBe(0);
    expect(again.json.data.steps[0]).toMatchObject({ asset: "orders", rows: { added: 0, updated: 0, deleted: 0, unchanged: 20 } });
    rmSync(l2.p.root, { recursive: true, force: true });
  }, 420_000);

  maybePg("a lake restored from an old backup waits again before it removes anything its trash keeps", async () => {
    const l = await lakeProject("postgres", { extensionDir: ready.dir, rig });
    const asked = await run(l, ["delete", "orders"]);
    expect((await run(l, ["confirm", asked.json.confirmation.token])).exit).toBe(0);
    // As a backup made long ago: the version is past its 30 days, and the lake's one wait is over.
    const w = openWarehouse({
      path: l.project.paths.database, mode: "read_write", timezone: l.project.timezone, root: l.p.root, stateDir: l.p.stateDir,
      ...lakeOption(l.project, ProjectEnv.load(l.p.root, l.env)), isTTY: false, register: false,
    });
    await w.write("test", async (sql) => {
      await sql.exec("UPDATE _croft.trash SET added_at = '2026-01-01T00:00:00.000Z', trashed_at = '2026-01-01T00:00:00.000Z'");
      await putLakeWait(sql, { from: "2026-01-02T00:00:00.000Z", history: false, folder: l.bucket });
    }, { runId: "test" });
    await w.close();
    const made = await run(l, ["backup"], { CROFT_PG_DUMP: pgDump! });
    expect(made.exit, made.stdout).toBe(0);
    const l2 = await restoreBackup(l, made.json.data.path);
    // The backup's own mark came with the dump, and runs out by itself.
    await rig.pg.sql("DELETE FROM croft_lease WHERE name LIKE 'backup%'", l2.shared!.db);
    const passed = await run(l2, ["maintain"]);
    expect(passed.exit, passed.stdout).toBe(0);
    expect((await run(l2, ["query", "SELECT count(*) AS n FROM _croft.trash"])).json.data.rows, passed.stdout).toEqual([{ n: 1 }]);
    expect((await run(l2, ["status"])).json.problems.map((p: { code: string }) => p.code)).toContain("TRASH_RETENTION_CHANGE");
    rmSync(l2.p.root, { recursive: true, force: true });
  }, 420_000);

  maybePg("files written after the dump are in the mirror and, restored, are the only files the lake does not own", async () => {
    const l = await lakeProject("postgres", { extensionDir: ready.dir, rig });
    const { backupLake } = await import("./lake-backup.ts");
    const { ProjectEnv } = await import("../project/env.ts");
    const { loadProject } = await import("../project/root.ts");
    const folder = join(rig.s3.root, l.shared!.bucket, l.shared!.folder);
    let atDump: string[] = [];
    // A run lands between the dump and the copy of the folder (the lock is free then; a backup lets writes go on).
    const made = await backupLake(loadProject({ root: l.p.root }), ProjectEnv.load(l.p.root, l.env), {
      processEnv: { ...process.env, CROFT_PG_DUMP: pgDump! },
      afterDump: async () => {
        atDump = Object.keys(tree(folder));
        writeFileSync(join(l.p.root, "assets", "orders.sql"), ORDERS_SQL.replace("range % 7", "range % 4"));
        expect((await run(l, ["run", "orders", "--foreground"])).exit).toBe(0);
      },
    });
    await closeAllWarehouses();
    const mirrored = Object.keys(tree(join(made.path, "lake-data")));
    const written = mirrored.filter((f) => !atDump.includes(f));
    expect(written.length).toBeGreaterThan(0);
    const l2 = await restoreBackup(l, made.path);
    const twoDays = { CROFT_NOW: new Date(Date.now() + 2 * 86_400_000).toISOString() };
    const listed = await run(l2, ["maintain", "--orphans", "--dry-run"], twoDays);
    expect(listed.exit, listed.stdout + listed.stderr).toBe(0);
    const names = (listed.json.data.orphans.files as string[]).map((f) => f.slice(f.indexOf(l2.shared!.folder) + l2.shared!.folder.length + 1)).sort();
    expect(names).toEqual([...written].sort());
    rmSync(l2.p.root, { recursive: true, force: true });
  }, 420_000);

  maybePg("a machine with the reader's secrets alone is told that a backup is the writer's job, and nothing is written", async () => {
    const l = await lakeProject("postgres", { extensionDir: ready.dir, rig });
    expect((await run(l, ["run"])).exit).toBe(0);
    const envFile = join(l.p.root, ".env");
    writeFileSync(envFile, readFileSync(envFile, "utf8").split("\n").filter((line) => !line.startsWith("LAKE_WRITER_")).join("\n"));
    const env = Object.fromEntries(Object.entries(l.env).filter(([k]) => !k.startsWith("LAKE_WRITER_")));
    const r = await run({ ...l, env }, ["backup"]);
    expect(r.exit).toBe(2);
    expect(r.json.problems[0]).toMatchObject({ code: "SECRET_MISSING", effect: "nothing was written" });
    expect(r.json.problems[0].message).toContain("a backup of a lake is taken by a machine that writes it");
    const backups = join(l.p.stateDir, "backups");
    expect(existsSync(backups) ? readdirSync(backups) : []).toEqual([]);
  }, 240_000);

  maybePg("a project with no pg_dump is told before anything is written; a lake nobody has written has nothing to back up; a backup copying keeps passes away", async () => {
    const l = await lakeProject("postgres", { extensionDir: ready.dir, rig });
    const none = await run(l, ["backup"], { CROFT_PG_DUMP: "/nowhere/pg_dump" });
    expect(none.exit).toBe(2);
    expect(none.json.problems[0]).toMatchObject({ code: "LAKE_BACKUP_TOOL_MISSING", effect: "nothing was written" });
    expect(existsSync(join(l.p.stateDir, "backups"))).toBe(false);
    // A marker of a running backup is seen by this machine's maintenance, and gone when the backup is.
    const done = markBackupRunning(l.p.stateDir);
    expect(backupRunning(l.p.stateDir)).not.toBeNull();
    done();
    expect(backupRunning(l.p.stateDir)).toBeNull();
  }, 240_000);
});
