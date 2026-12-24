// The source hash (project/source-hash.ts, DESIGN.md D218): a code hash that differs only because Bun does is the
// stored one, and an edit anywhere the build reads is still an edit. One test run has one Bun, so "another Bun" is a
// stored hash this one does not print, recorded with the same source and another engine: what its build looks like
// from here.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Sql } from "../core/types.ts";
import { type CatalogAsset, putCatalog } from "../history/catalog.ts";
import { RunsDb } from "../history/runs-db.ts";
import { adoptLakeSources, bunEngine, SOURCE_KEY, sourceHash } from "./source-hash.ts";
import { tsFingerprint } from "./ts-asset.ts";

const PKG = resolve(import.meta.dir, "../..");
const base = realpathSync(mkdtempSync(join(tmpdir(), "croft-source-hash-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const TZ = "UTC";
const OTHER = { hash: "printed-by-another-bun", engine: "bun 0.0.1" };
/** A file written this long ago is not one that may have changed during the build. */
const settle = () => Bun.sleep(30);

let n = 0;
/** A project in a folder of its own inside another, so that a test can put code beside the project. */
function project(files: Record<string, string>): { root: string; beside: string } {
  const beside = join(base, `p${n++}`);
  const root = join(beside, "app");
  mkdirSync(join(root, "node_modules", "@zabaca"), { recursive: true });
  symlinkSync(PKG, join(root, "node_modules", "@zabaca", "croft"));
  write(root, { "croft.json": `{"timezone":"${TZ}"}`, ...files });
  return { root, beside };
}

function write(root: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
}

const asset = (imports: string, expr: string) =>
  `import { ingest } from "@zabaca/croft";\n${imports}\nexport default ingest({ async *rows() { yield [{ v: ${expr} }]; } });\n`;

function history<T>(root: string, fn: (db: RunsDb) => T): T {
  mkdirSync(join(root, ".croft"), { recursive: true });
  const db = RunsDb.open(join(root, ".croft"));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** The project as if another Bun had built the asset from the files as they are now, and a person approved it. */
async function builtByAnotherBun(root: string, name = "a"): Promise<string> {
  const entry = join(root, "assets", `${name}.ts`);
  await settle();
  const printed = await tsFingerprint(entry, { root, timezone: TZ });
  const source = await sourceHash(entry, { root, timezone: TZ }, Date.now());
  expect(source).not.toBeNull();
  history(root, (db) => {
    db.approveCode(name, OTHER.hash);
    db.noteCodeSource(OTHER.hash, source!, OTHER.engine);
  });
  return printed;
}

const hashNow = (root: string, name = "a", timezone = TZ) => tsFingerprint(join(root, "assets", `${name}.ts`), { root, timezone });

interface Kind {
  files: (beside: string) => Record<string, string>;
  /** Outside the project: paths from the folder around it. */
  outside?: Record<string, string>;
  link?: [from: string, to: string];
  edit: Record<string, string>;
  /** This Bun prints the same after the edit: only the source hash sees it (a setting, or a file the bundle leaves
   *  out, as it does a #subpath import). */
  samePrint?: true;
}

const SHARED_PATHS = { "tsconfig.json": `{ "compilerOptions": { "paths": { "@shared/*": ["../shared/*"] } } }` };

/** Every way code reaches an asset: the edit is to the file the name says. */
const KINDS: Record<string, Kind> = {
  "the asset file": {
    files: () => ({ "assets/a.ts": asset("", "1") }),
    edit: { "assets/a.ts": asset("", "2") },
  },
  "a lib/ module": {
    files: () => ({ "assets/a.ts": asset(`import { x } from "../lib/x.ts";`, "x"), "lib/x.ts": "export const x = 1;" }),
    edit: { "lib/x.ts": "export const x = 2;" },
  },
  "a module imported whole": {
    files: () => ({ "assets/a.ts": asset(`import * as m from "../lib/x.ts";`, "Object.keys(m)"), "lib/x.ts": "export const x = 1;" }),
    edit: { "lib/x.ts": "export const x = 1; export const y = 2;" },
  },
  "a re-export": {
    files: () => ({ "assets/a.ts": asset(`import { x } from "../lib/all.ts";`, "x"), "lib/all.ts": `export * from "./x.ts";`, "lib/x.ts": "export const x = 1;" }),
    edit: { "lib/x.ts": "export const x = 2;" },
  },
  "a dynamic import": {
    files: () => ({ "assets/a.ts": asset("", `(await import("../lib/x.ts")).x`), "lib/x.ts": "export const x = 1;" }),
    edit: { "lib/x.ts": "export const x = 2;" },
  },
  "a required .cjs file": {
    files: () => ({ "assets/a.ts": asset(`const c = require("../lib/x.cjs");`, "c"), "lib/x.cjs": "module.exports = 1;" }),
    edit: { "lib/x.cjs": "module.exports = 2;" },
  },
  "a JSON import": {
    files: () => ({ "assets/a.ts": asset(`import d from "../lib/d.json";`, "d.a"), "lib/d.json": `{"a":1}` }),
    edit: { "lib/d.json": `{"a":2}` },
  },
  "a text import": {
    files: () => ({ "assets/a.ts": asset(`import q from "../lib/q.sql" with { type: "text" };`, "q"), "lib/q.sql": "select 1" }),
    edit: { "lib/q.sql": "select 2" },
  },
  "a TOML import": {
    files: () => ({ "assets/a.ts": asset(`import c from "../lib/c.toml";`, "c.a"), "lib/c.toml": "a = 1" }),
    edit: { "lib/c.toml": "a = 2" },
  },
  "a tsconfig path": {
    files: () => ({ "tsconfig.json": `{ "compilerOptions": { "paths": { "@lib/*": ["./lib/*"] } } }`, "assets/a.ts": asset(`import { x } from "@lib/x";`, "x"), "lib/x.ts": "export const x = 1;" }),
    edit: { "lib/x.ts": "export const x = 2;" },
  },
  "a tsconfig path to outside the project": {
    files: () => ({ ...SHARED_PATHS, "assets/a.ts": asset(`import { x } from "@shared/x";`, "x") }),
    outside: { "shared/x.ts": `export { y as x } from "./y.ts";`, "shared/y.ts": "export const y = 1;" },
    edit: { "../shared/y.ts": "export const y = 2;" },
  },
  "tsconfig.json itself": {
    files: () => ({ "tsconfig.json": `{ "compilerOptions": { "paths": { "@x": ["./lib/one.ts"] } } }`, "assets/a.ts": asset(`import { x } from "@x";`, "x"), "lib/one.ts": "export const x = 1;", "lib/two.ts": "export const x = 2;" }),
    edit: { "tsconfig.json": `{ "compilerOptions": { "paths": { "@x": ["./lib/two.ts"] } } }` },
    // Bun keeps a tsconfig it has read for the life of the process.
    samePrint: true,
  },
  "a tsconfig it extends": {
    files: () => ({ "tsconfig.json": `{ "extends": "./base.json" } // comment`, "base.json": `{ "compilerOptions": { "strict": true, }, }`, "assets/a.ts": asset("", "1") }),
    edit: { "base.json": `{ "compilerOptions": { "strict": false } }` },
    samePrint: true,
  },
  "a #subpath import": {
    files: () => ({ "package.json": `{"imports":{"#x":"./lib/x.ts"}}`, "assets/a.ts": asset(`import { x } from "#x";`, "x"), "lib/x.ts": "export const x = 1;" }),
    edit: { "lib/x.ts": "export const x = 2;" },
    samePrint: true,
  },
  "a linked local package": {
    files: () => ({ "assets/a.ts": asset(`import { x } from "mine";`, "x") }),
    outside: { "mine/package.json": `{"name":"mine","version":"1.0.0","main":"index.ts"}`, "mine/index.ts": `export { y as x } from "./y.ts";`, "mine/y.ts": "export const y = 1;" },
    link: ["mine", "node_modules/mine"],
    edit: { "../mine/y.ts": "export const y = 2;" },
  },
  "a package's version": {
    files: () => ({ "assets/a.ts": asset(`import dep from "dep";`, "dep"), "node_modules/dep/package.json": `{"name":"dep","version":"1.0.0"}`, "node_modules/dep/index.js": "module.exports = 1;" }),
    edit: { "node_modules/dep/package.json": `{"name":"dep","version":"1.0.1"}` },
  },
};

describe("a hash printed by another Bun", () => {
  for (const [kind, k] of Object.entries(KINDS)) {
    test(`is the asset's while the source is the same, and not after an edit to ${kind}`, async () => {
      const beside = join(base, `p${n}`);
      const { root } = project(k.files(beside));
      if (k.outside) write(beside, k.outside);
      if (k.link) symlinkSync(join(beside, k.link[0]), join(root, k.link[1]));
      const printed = await builtByAnotherBun(root);
      expect(await hashNow(root)).toBe(OTHER.hash);
      write(root, k.edit);
      await settle();
      const after = await hashNow(root);
      expect(after).not.toBe(OTHER.hash);
      if (!k.samePrint) expect(after).not.toBe(printed);
    });
  }

  test("is not the asset's after the project's time zone changed", async () => {
    const { root } = project({ "assets/a.ts": asset("", "1") });
    await builtByAnotherBun(root);
    expect(await hashNow(root, "a", "Europe/Madrid")).not.toBe(OTHER.hash);
  });

  test("is still the asset's after package.json changed in what no import reads", async () => {
    const { root } = project({ "package.json": `{"dependencies":{"@zabaca/croft":"0.6.0"}}`, "assets/a.ts": asset("", "1") });
    await builtByAnotherBun(root);
    write(root, { "package.json": `{"dependencies":{"@zabaca/croft":"0.7.0"},"scripts":{"x":"y"}}` });
    await settle();
    expect(await hashNow(root)).toBe(OTHER.hash);
  });

  test("is found for a renamed asset", async () => {
    const { root } = project({ "assets/a.ts": asset("", "1") });
    await builtByAnotherBun(root);
    history(root, (db) => putCatalog(db, { asset: "a", codeHash: OTHER.hash, columns: [] } as unknown as CatalogAsset));
    write(root, { "assets/renamed.ts": asset("", "1") });
    await settle();
    expect(await hashNow(root, "renamed")).toBe(OTHER.hash);
  });

  test("is not taken from a record of this same Bun: the same Bun printing otherwise is an edit, as before", async () => {
    const { root } = project({ "assets/a.ts": asset("", "1") });
    const printed = await builtByAnotherBun(root);
    history(root, (db) => db.noteCodeSource(OTHER.hash, db.codeSource(OTHER.hash)!.sourceHash, bunEngine()));
    expect(await hashNow(root)).toBe(printed);
  });
});

describe("what the source hash cannot see is never the same", () => {
  test("a macro, which runs code while the bundle is built", async () => {
    const { root } = project({ "assets/a.ts": asset(`import { x } from "../lib/x.ts" with { type: "macro" };`, "x()"), "lib/x.ts": "export function x() { return 1; }" });
    await settle();
    expect(await sourceHash(join(root, "assets/a.ts"), { root, timezone: TZ }, Date.now())).toBeNull();
  });

  for (const [what, expr] of [["import()", "await import(name)"], ["require()", "require(`../lib/${name}`)"]]) {
    test(`a computed ${what}, which loads a file the build never read`, async () => {
      const { root } = project({ "assets/a.ts": asset(`const name = "x";`, expr!), "lib/x.ts": "export const x = 1;" });
      await settle();
      expect(await sourceHash(join(root, "assets/a.ts"), { root, timezone: TZ }, Date.now())).toBeNull();
    });
  }

  test("an import of a literal, and a column or a method with those names, are all seen", async () => {
    const { root } = project({
      "assets/a.ts": asset(`const z = { require: (n: number) => n };`, `[z.require(1), "macro", (await import( '../lib/x.ts' )).x, await import(\`../lib/x.ts\`)]`),
      "lib/x.ts": "export const x = 1;",
    });
    await settle();
    expect(await sourceHash(join(root, "assets/a.ts"), { root, timezone: TZ }, Date.now())).not.toBeNull();
  });

  test("a file written after the moment the code hash was built", async () => {
    const { root } = project({ "assets/a.ts": asset("", "1") });
    await settle();
    const since = Date.now();
    await settle();
    write(root, { "assets/a.ts": asset("", "2") });
    expect(await sourceHash(join(root, "assets/a.ts"), { root, timezone: TZ }, since)).toBeNull();
  });

  test("a project with no run history is left with none", async () => {
    const { root } = project({ "assets/a.ts": asset("", "1") });
    await settle();
    await hashNow(root);
    expect(await Bun.file(join(root, ".croft", "runs.sqlite")).exists()).toBe(false);
  });
});

test("an approval follows the lake's hash only when it is the approved source built by another Bun", async () => {
  const { root } = project({});
  const rows = [
    { key: `${SOURCE_KEY}theirs`, value: JSON.stringify({ sourceHash: "s1", engine: "bun 0.0.2" }) },
    { key: `${SOURCE_KEY}edited`, value: JSON.stringify({ sourceHash: "s9", engine: "bun 0.0.2" }) },
    { key: `${SOURCE_KEY}broken`, value: "not JSON" },
  ];
  history(root, (db) => {
    for (const [name, hash] of [["same", "mine-1"], ["other", "mine-2"]] as const) {
      db.approveCode(name, hash);
      db.noteCodeSource(hash, "s1", "bun 0.0.1");
    }
  });
  const sql = { all: async () => rows } as unknown as Sql;
  await adoptLakeSources(sql, join(root, ".croft"), [{ asset: "same", codeHash: "theirs" }, { asset: "other", codeHash: "edited" }]);
  history(root, (db) => {
    expect(db.approvedCode("same")).toBe("theirs");
    expect(db.approvedCode("other")).toBe("mine-2");
    expect(db.codeSource("broken")).toBeNull();
  });
});
