// croft.server.json laid over croft.json when CROFT_ENV=server (D214): the merge, what is refused and where each
// problem is, and every reader of the settings seeing the merged ones.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CroftError } from "../core/errors.ts";
import { ProjectEnv } from "./env.ts";
import { configProblems, type ConfigIssue, hasLake, loadProject, parseConfig, stateDirProblem, type CroftConfig } from "./root.ts";

const made: string[] = [];
afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });

const LAKE = {
  catalog: {
    kind: "postgres", host: "laptop.example.com", port: 5432, database: "croft_lake",
    writer: { user: "croft_writer", passwordSecret: "LAKE_WRITER_PASSWORD" }, reader: { user: "croft_reader", passwordSecret: "LAKE_READER_PASSWORD" },
  },
  bucket: {
    name: "my-bucket", folder: "croft/orders/", endpoint: "store.example.com",
    writer: { keyIdSecret: "LAKE_WRITER_KEY_ID", secretKeySecret: "LAKE_WRITER_KEY" }, reader: { keyIdSecret: "LAKE_READER_KEY_ID", secretKeySecret: "LAKE_READER_KEY" },
  },
};
const BASE = { timezone: "America/Los_Angeles", secretsFrom: { command: ["secrets-tool"] }, concurrency: 4, lake: LAKE };
const SERVER = { CROFT_ENV: "server" };

function project(base: unknown, over?: unknown, file = "croft.server.json"): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "croft-overlay-")));
  made.push(root);
  writeFileSync(join(root, "croft.json"), typeof base === "string" ? base : JSON.stringify(base, null, 2));
  if (over !== undefined) writeFileSync(join(root, file), typeof over === "string" ? over : JSON.stringify(over, null, 2));
  return root;
}

const load = (base: unknown, over: unknown): CroftConfig => loadProject({ root: project(base, over), env: SERVER }).config;

function refused(root: string, env: Record<string, string> = SERVER): { error: CroftError; issues: ConfigIssue[] } {
  try {
    loadProject({ root, env });
  } catch (e) {
    expect(e).toBeInstanceOf(CroftError);
    const error = e as CroftError;
    expect(error.code).toBe("CONFIG_INVALID");
    return { error, issues: error.problem.details!.issues as ConfigIssue[] };
  }
  throw new Error("the settings loaded");
}

describe("croft.server.json over croft.json", () => {
  test("without CROFT_ENV the file is not read, whatever it holds", () => {
    const root = project(BASE, "not json");
    for (const env of [{}, { CROFT_ENV: "" }]) {
      const p = loadProject({ root, env });
      expect(p.config.lake).toMatchObject({ catalog: { host: "laptop.example.com" } });
      expect(p.overlay).toBeUndefined();
    }
  });

  test("objects merge key by key; a value or a list replaces; null removes", () => {
    const config = load({ ...BASE, serve: { sharedTables: ["a", "b"], port: 7000 } }, {
      secretsFrom: null, concurrency: 1, stateDir: "state", serve: { sharedTables: ["c"] },
      lake: { enabled: false, catalog: { host: "db.cluster.local", database: "croft_check", sslMode: "disable" }, bucket: { folder: "check/" } },
    });
    expect(config.secretsFrom).toBeNull();
    expect(config.concurrency).toBe(1);
    expect(config.stateDir).toBe("state");
    expect(config.serve).toMatchObject({ sharedTables: ["c"], port: 7000 });
    expect(config.lake).toBeNull();
    expect(config.idleLake).toMatchObject({
      catalog: { host: "db.cluster.local", database: "croft_check", sslMode: "disable", port: 5432, writer: { user: "croft_writer" } },
      bucket: { folder: "check/", name: "my-bucket" },
    });
  });

  test("a removed key takes its default again, and a whole block can go", () => {
    expect(load(BASE, { concurrency: null }).concurrency).toBe(4);
    expect(load(BASE, { lake: null, stateDir: ".croft/server" }).lake).toBeNull();
    const local = load({ ...BASE, lake: { ...LAKE, catalog: { ...LAKE.catalog, sslRootCert: "ca.pem" } } }, { lake: { catalog: { sslRootCert: null } } });
    expect((local.lake as { catalog: { sslRootCert?: string } }).catalog.sslRootCert).toBeUndefined();
  });

  test("removing a known key from a block croft.json does not have makes no block", () => {
    expect(load({ timezone: "UTC" }, { lake: { catalog: { sslRootCert: null } } }).lake).toBeNull();
  });

  test("the project says which file it runs with, under any name CROFT_ENV gives", () => {
    const root = project(BASE, { concurrency: 2 }, "croft.ci.json");
    const p = loadProject({ root, env: { CROFT_ENV: "ci" } });
    expect(p.overlay).toEqual({ env: "ci", file: "croft.ci.json" });
    expect(p.config.concurrency).toBe(2);
    expect(p.databaseLabel).toContain("laptop.example.com");
  });

  test("{} is a file that changes nothing", () => {
    expect(load(BASE, {})).toEqual(loadProject({ root: project(BASE), env: {} }).config);
  });
});

describe("what is refused", () => {
  test("CROFT_ENV with no such file, never croft.json alone", () => {
    const { error } = refused(project(BASE));
    expect(error.problem.message).toContain('CROFT_ENV is "server", but there is no croft.server.json');
    expect(error.problem.hint).toContain("unset CROFT_ENV");
    expect(error.problem.file).toBe("croft.server.json");
    const typo = refused(project(BASE, {}), { CROFT_ENV: "sever" });
    expect(typo.error.problem.message).toContain("there is no croft.sever.json");
  });

  test("a CROFT_ENV that names no file croft would read", () => {
    for (const name of ["../x", "Server", "server ", "schema", "a/b"]) {
      expect(refused(project(BASE, {}), { CROFT_ENV: name }).error.problem.message).toContain("names no settings file");
    }
  });

  test("CROFT_ENV in .env, which would otherwise be ignored", () => {
    const root = project(BASE, {});
    writeFileSync(join(root, ".env"), "A=1\nexport CROFT_ENV=server\n");
    for (const env of [{}, SERVER]) {
      const e = refused(root, env as Record<string, string>).error;
      expect(e.problem.message).toContain(".env sets CROFT_ENV");
      expect(e.problem.hint).toContain("environment");
    }
    writeFileSync(join(root, ".env"), "# CROFT_ENV=server\nCROFT_ENV=\n");
    expect(loadProject({ root, env: {} }).overlay).toBeUndefined();
  });

  test("timezone, even the same one or null, with the line", () => {
    for (const timezone of ["UTC", "America/Los_Angeles", null]) {
      const { error } = refused(project(BASE, { concurrency: 1, timezone }));
      expect(error.problem.message).toContain('"timezone" cannot be set in croft.server.json');
      expect(error.problem.message).toContain("rebuild");
      expect(error.problem).toMatchObject({ file: "croft.server.json", line: 3 });
    }
  });

  test("an unknown key, set or removed, with a did-you-mean", () => {
    const set = refused(project(BASE, { concurency: 2 })).error.problem;
    expect(set.message).toBe('unknown key "concurency"; did you mean "concurrency"?');
    expect(set).toMatchObject({ file: "croft.server.json", line: 2 });
    expect(set.fix).toMatchObject({ kind: "edit", file: "croft.server.json" });
    const gone = refused(project(BASE, { secretFrom: null })).error.problem;
    expect(gone.message).toBe('unknown key "secretFrom"; did you mean "secretsFrom"?');
    expect(refused(project(BASE, { lake: { catalog: { sslRootCrt: null } } })).error.problem.message).toContain('did you mean "lake.catalog.sslRootCert"?');
  });

  test("removing a request budget croft.json does not have", () => {
    const base = { ...BASE, http: { budgets: { "api.example.com": { perHour: 1 } } } };
    expect(load(base, { http: { budgets: { "api.example.com": null } } }).http.budgets).toEqual({});
    expect(refused(project(base, { http: { budgets: { "api.exmaple.com": null } } })).error.problem.message).toContain("removes an entry croft.json does not have");
  });

  test("a field removed from a request budget", () => {
    const base = { ...BASE, http: { budgets: { "api.example.com": { perHour: 1, perDay: 2 } } } };
    expect(load(base, { http: { budgets: { "api.example.com": { perDay: null } } } }).http.budgets).toEqual({ "api.example.com": { perHour: 1 } });
    // Known and not there: as with any known key, removing it changes nothing.
    expect(load(base, { http: { budgets: { "api.example.com": { perMinute: null } } } }).http.budgets["api.example.com"]).toEqual({ perHour: 1, perDay: 2 });
    expect(refused(project(base, { http: { budgets: { "api.example.com": { perDy: null } } } })).error.problem.message).toContain('did you mean "http.budgets.api.example.com.perDay"?');
    expect(refused(project(base, { http: { budgets: { "api.exmaple.com": { perDay: null } } } })).error.problem.message).toContain("removes an entry croft.json does not have");
  });

  test("a refusal about CROFT_ENV itself is not laid at croft.json's door", () => {
    const root = project(BASE, {});
    writeFileSync(join(root, ".env"), "A=1\nCROFT_ENV=server\n");
    expect(refused(root).error.problem).toMatchObject({ file: ".env", line: 2 });
    const named = refused(project(BASE, {}), { CROFT_ENV: "../x" }).error;
    expect(named.problem.file).toBeUndefined();
    expect(configProblems(named.problem.details!.issues as ConfigIssue[])[0]!.file).toBeUndefined();
  });

  test("a bad value names the file and line it is in, whichever file that is", () => {
    const fromOver = refused(project(BASE, '{\n  "lake": {\n    "catalog": {\n      "port": "5432"\n    }\n  }\n}')).error.problem;
    expect(fromOver).toMatchObject({ file: "croft.server.json", line: 4 });
    expect(fromOver.message).toContain('"lake.catalog.port"');
    const fromBase = refused(project('{\n  "timezone": "UTC",\n  "concurrency": 0\n}', { readCopy: true })).error.problem;
    expect(fromBase).toMatchObject({ file: "croft.json", line: 3 });
  });

  test("several problems name both files", () => {
    const { error, issues } = refused(project({ timezone: "UTC", concurrency: 0 }, { readCopy: "yes" }));
    expect(error.problem.message).toContain("croft.json with croft.server.json over it has 2 problems");
    expect(error.problem.message).toContain("croft.json line 3: ");
    expect(error.problem.message).toContain("croft.server.json line 2: ");
    expect(configProblems(issues).map((p) => p.file)).toEqual(["croft.server.json", "croft.json"]);
  });

  test("a file that is not JSON, or not an object", () => {
    expect(refused(project(BASE, '{\n  "concurrency": 1,\n}')).error.problem).toMatchObject({ file: "croft.server.json", line: 3 });
    expect(refused(project(BASE, "[1]")).error.problem.message).toContain("croft.server.json must hold a JSON object");
  });

  test("a __proto__ key is an unknown key, not a prototype", () => {
    const root = project(BASE, '{ "__proto__": { "concurrency": 9 } }');
    expect(refused(root).error.problem.message).toContain('unknown key "__proto__"');
    expect(({} as { concurrency?: number }).concurrency).toBeUndefined();
  });

  test("parseConfig with no second text is croft.json as ever", () => {
    expect(parseConfig('{"timezone": "UTC"}').ok).toBe(true);
  });
});

describe("another warehouse takes another state folder", () => {
  const shared = (base: unknown, over: unknown): string => {
    const { error } = refused(project(base, over));
    expect(error.problem.message).toContain("names another warehouse than croft.json, and it keeps the same state folder");
    expect(error.problem.hint).toContain('"stateDir": ".croft/env/server"');
    expect(error.problem.file).toBe("croft.server.json");
    return error.problem.message;
  };

  test("a file warehouse: another database", () => {
    expect(shared({ timezone: "UTC" }, { database: "server.duckdb" })).toContain('changes "database"');
    expect(shared({ timezone: "UTC" }, { database: "server.duckdb", stateDir: "./.croft/" })).toContain('"database"');
    expect(load({ timezone: "UTC" }, { database: "./warehouse.duckdb" }).database).toBe("./warehouse.duckdb");
    expect(load({ timezone: "UTC" }, { database: "server.duckdb", stateDir: ".croft/server" }).stateDir).toBe(".croft/server");
  });

  test("lake on or off", () => {
    expect(shared(BASE, { lake: { enabled: false } })).toContain('"lake.enabled"');
    expect(shared(BASE, { lake: null })).toContain('"lake.enabled"');
    expect(shared({ timezone: "UTC", lake: { ...LAKE, enabled: false } }, { lake: { enabled: true } })).toContain('"lake.enabled"');
  });

  test("the catalog's database, the bucket's name or its folder", () => {
    expect(shared(BASE, { lake: { catalog: { database: "other" } } })).toContain('"lake.catalog.database"');
    expect(shared(BASE, { lake: { bucket: { name: "other-bucket" } } })).toContain('"lake.bucket.name"');
    expect(shared(BASE, { lake: { bucket: { folder: "croft/other/" } } })).toContain('"lake.bucket.folder"');
  });

  test("the host alone, or the endpoint alone, is the same lake by another name; both are another", () => {
    const host = { catalog: { host: "postgres.internal", port: 6432, sslMode: "disable" } };
    expect(load(BASE, { lake: host }).lake).toMatchObject({ catalog: { host: "postgres.internal" } });
    expect(load(BASE, { lake: { bucket: { endpoint: "store.internal", folder: "croft/orders" } } }).lake).toBeTruthy();
    expect(shared(BASE, { lake: { ...host, bucket: { endpoint: "store.internal" } } })).toContain('"lake.catalog.host" and "lake.bucket.endpoint"');
  });
});

describe("a state folder is never in a folder croft uses for something else", () => {
  const uses = (root: string, env: Record<string, string>) => {
    const { error } = refused(root, env);
    expect(error.problem.message).toContain("a folder croft uses for something else");
    return error.problem;
  };

  test("the folder suggested to an environment named like one of them is not one", () => {
    const root = project({ timezone: "UTC" }, { database: "other.duckdb" }, "croft.preview.json");
    expect(refused(root, { CROFT_ENV: "preview" }).error.problem.hint).toContain('"stateDir": ".croft/env/preview"');
    writeFileSync(join(root, "croft.preview.json"), JSON.stringify({ database: "other.duckdb", stateDir: ".croft/env/preview" }));
    expect(loadProject({ root, env: { CROFT_ENV: "preview" } }).paths.stateDir).toBe(join(root, ".croft/env/preview"));
  });

  const RESERVED = [".croft/preview", "./.croft/Trash/", ".croft/staging/server", ".croft/logs", ".croft/types"];

  test("in the file over croft.json it is refused, and the hint says to move what is there first", () => {
    for (const stateDir of RESERVED) {
      const problem = uses(project({ timezone: "UTC" }, { stateDir }), SERVER);
      expect(problem.file).toBe("croft.server.json");
      expect(problem.hint).toContain("moves it first");
    }
    expect(load({ timezone: "UTC" }, { stateDir: ".croft/previews" }).stateDir).toBe(".croft/previews");
  });

  // 0.5.2 accepted it, so a job that runs that way today goes on running.
  test("in croft.json alone it loads, with a warning that says to move the folder before changing the line", () => {
    for (const stateDir of RESERVED) {
      const p = loadProject({ root: project({ timezone: "UTC", stateDir }), env: {} });
      expect(p.paths.stateDir).toBe(resolve(p.root, stateDir));
      const warning = stateDirProblem(p)!;
      expect(warning).toMatchObject({ code: "STATE_DIR_RESERVED", severity: "warning", file: "croft.json" });
      expect(warning.hint).toStartWith("move the folder first");
    }
    for (const stateDir of [undefined, ".croft", ".croft/previews", ".croft/env/preview", "state/logs"]) {
      expect(stateDirProblem(loadProject({ root: project({ timezone: "UTC", stateDir }), env: {} }))).toBeNull();
    }
  });

  test("a file over such a croft.json is not refused for it, and is offered a folder outside it", () => {
    const base = { timezone: "UTC", stateDir: ".croft/preview" };
    expect(load(base, { concurrency: 2 }).stateDir).toBe(".croft/preview");
    expect(refused(project(base, { database: "other.duckdb" })).error.problem.hint).toContain('"stateDir": ".croft/env/server"');
  });

  test("nor in one of the folder croft.json moved its state to, whether or not the warehouse differs", () => {
    for (const over of [{ stateDir: "state/preview" }, { database: "other.duckdb", stateDir: "state/preview" }]) {
      const problem = uses(project({ timezone: "UTC", stateDir: "state" }, over), SERVER);
      expect(problem.hint).toContain('"state/env/server"');
    }
    expect(load({ timezone: "UTC", stateDir: "state" }, { stateDir: "state/env/server" }).stateDir).toBe("state/env/server");
  });
});

describe("every reader sees the merged settings", () => {
  test("hasLake", () => {
    const root = project({ timezone: "UTC" }, { lake: LAKE, stateDir: ".croft/server" });
    expect(hasLake(root, {})).toBe(false);
    expect(hasLake(root, SERVER)).toBe(true);
  });

  test("a removed secretsFrom command never runs, even where the shell values are kept out", () => {
    const root = project({ timezone: "UTC" }, { secretsFrom: null });
    mkdirSync(join(root, "bin"));
    const marker = join(root, "ran");
    writeFileSync(join(root, "bin", "secrets"), `#!/bin/sh\ntouch "${marker}"\necho TOKEN=abcdef\n`, { mode: 0o755 });
    writeFileSync(join(root, "croft.json"), JSON.stringify({ timezone: "UTC", secretsFrom: { command: ["./bin/secrets"] } }));
    const server = ProjectEnv.load(root, {}, { settings: SERVER });
    expect(server.secretsFrom).toBeNull();
    expect(server.resolve("TOKEN")).toBeNull();
    expect(existsSync(marker)).toBe(false);
    expect(ProjectEnv.load(root, {}, { settings: {} }).resolve("TOKEN")).toMatchObject({ value: "abcdef" });
    expect(existsSync(marker)).toBe(true);
  });
});
