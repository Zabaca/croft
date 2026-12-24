// The source hash (project/source-hash.ts, DESIGN.md D218): a code hash that differs only because Bun does is the
// stored one, and an edit anywhere the build reads is still an edit. One test run has one Bun, so "another Bun" is a
// stored hash this one does not print, recorded with the same source and another engine: what its build looks like
// from here. Each hash is made in a process of its own, as each croft command is: Bun keeps what it has read of a
// project's settings for as long as its process lives.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Sql } from "../core/types.ts";
import { type CatalogAsset, putCatalog } from "../history/catalog.ts";
import { RunsDb } from "../history/runs-db.ts";
import { adoptLakeSources, bunEngine, factsOf, SOURCE_KEY, sourceHash } from "./source-hash.ts";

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

/** What one process makes of an asset: the hash croft goes by (`hash`), and its source hash. With `edit`, the files
 *  are written once it has hashed, and it hashes again: the answer is the second one, and `before` the first. */
const HASH = join(base, "hash.ts");
writeFileSync(HASH, `
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sourceHash } from ${JSON.stringify(join(import.meta.dir, "source-hash.ts"))};
import { tsFingerprint } from ${JSON.stringify(join(import.meta.dir, "ts-asset.ts"))};
const [entry, root, timezone, edit] = process.argv.slice(2);
const project = { root, timezone };
const make = async () => ({ hash: await tsFingerprint(entry, project), source: await sourceHash(entry, project, Date.now()) });
let before = null;
if (edit) {
  before = await make();
  for (const [rel, text] of Object.entries(JSON.parse(edit))) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  await Bun.sleep(30);
}
console.log(JSON.stringify({ ...(await make()), before }));
`);

interface Made { hash: string; source: string | null }

async function inAProcess(root: string, o: { name?: string; timezone?: string; edit?: Record<string, string>; env?: Record<string, string> } = {}): Promise<Made & { before: Made | null }> {
  await settle();
  const p = Bun.spawn([process.execPath, HASH, join(root, "assets", `${o.name ?? "a"}.ts`), root, o.timezone ?? TZ, ...(o.edit ? [JSON.stringify(o.edit)] : [])],
    { cwd: root, stdout: "pipe", stderr: "pipe", env: { ...process.env, ...o.env } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(err || out);
  return JSON.parse(out.trim().split("\n").at(-1)!) as Made & { before: Made | null };
}

const hashNow = async (root: string, name = "a", timezone = TZ) => (await inAProcess(root, { name, timezone })).hash;
const sourceOf = async (root: string, o: { env?: Record<string, string> } = {}) => (await inAProcess(root, o)).source;

/** A person approved what another Bun printed from `source`. */
function approvedElsewhere(root: string, source: string, name = "a"): void {
  history(root, (db) => {
    db.approveCode(name, OTHER.hash);
    db.noteCodeSource(OTHER.hash, source, OTHER.engine);
  });
}

/** The project as if another Bun had built the asset from the files as they are now, and a person approved it. */
async function builtByAnotherBun(root: string, name = "a"): Promise<string> {
  const { hash, source } = await inAProcess(root, { name });
  expect(source).not.toBeNull();
  approvedElsewhere(root, source!, name);
  return hash;
}

interface Kind {
  files: (beside: string) => Record<string, string>;
  /** Outside the project: paths from the folder around it. */
  outside?: Record<string, string>;
  link?: [from: string, to: string];
  /** Links inside the project: the file at the key is one to the path, which is written from that file's folder. */
  links?: Record<string, string>;
  /** After the edit: links made again, to these. */
  relink?: Record<string, string>;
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
  "a swap of two symlinked modules": {
    files: () => ({ "assets/a.ts": asset(`import { x } from "../lib/prod.ts";\nimport { x as y } from "../lib/test.ts";`, "[x, y]"), "conf/one.ts": "export const x = 1;", "conf/two.ts": "export const x = 2;" }),
    links: { "lib/prod.ts": "../conf/one.ts", "lib/test.ts": "../conf/two.ts" },
    relink: { "lib/prod.ts": "../conf/two.ts", "lib/test.ts": "../conf/one.ts" },
    edit: {},
  },
  "a symlink pointed at another file the asset already reads": {
    files: () => ({ "assets/a.ts": asset(`import { x } from "../lib/use.ts";\nimport { x as a } from "../conf/one.ts";\nimport { x as b } from "../conf/two.ts";`, "[x, a, b]"), "conf/one.ts": "export const x = 1;", "conf/two.ts": "export const x = 2;" }),
    links: { "lib/use.ts": "../conf/one.ts" },
    relink: { "lib/use.ts": "../conf/two.ts" },
    edit: {},
  },
  "a linked package's exports, its files under a manifest of their own": {
    files: () => ({ "assets/a.ts": asset(`import { x } from "mine/a";\nimport { x as y } from "mine/b";`, "[x, y]") }),
    outside: {
      "mine/package.json": `{"name":"mine","version":"1.0.0","exports":{"./a":"./dist/one.ts","./b":"./dist/two.ts"}}`,
      "mine/dist/package.json": `{"type":"module"}`, "mine/dist/one.ts": "export const x = 1;", "mine/dist/two.ts": "export const x = 2;",
    },
    link: ["mine", "node_modules/mine"],
    edit: { "../mine/package.json": `{"name":"mine","version":"1.0.0","exports":{"./a":"./dist/two.ts","./b":"./dist/one.ts"}}` },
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
      const link = (links: Record<string, string>) => {
        for (const [at, to] of Object.entries(links)) {
          mkdirSync(dirname(join(root, at)), { recursive: true });
          rmSync(join(root, at), { force: true });
          symlinkSync(to, join(root, at));
        }
      };
      link(k.links ?? {});
      const printed = await builtByAnotherBun(root);
      expect(await hashNow(root)).toBe(OTHER.hash);
      write(root, k.edit);
      link(k.relink ?? {});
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

  test("takes a person's approval with it: of what this Bun prints, to the name the lake has", async () => {
    const { root } = project({ "assets/a.ts": asset("", "1") });
    const { hash, source } = await inAProcess(root);
    history(root, (db) => {
      putCatalog(db, { asset: "a", codeHash: OTHER.hash, columns: [] } as unknown as CatalogAsset);
      db.noteCodeSource(OTHER.hash, source!, OTHER.engine);
      db.approveCode("a", hash);
    });
    expect(await hashNow(root)).toBe(OTHER.hash);
    expect(history(root, (db) => db.approvedCode("a"))).toBe(OTHER.hash);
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

test("two machines with the project in different folders make the same source hash", async () => {
  const made = [];
  for (let i = 0; i < 2; i++) {
    const beside = join(base, `p${n}`);
    const { root } = project({ "tsconfig.json": `{ "compilerOptions": { "paths": { "@lib/*": ["./lib/*"] } } }`, "assets/a.ts": asset(`import { x } from "@lib/x";\nimport { y } from "mine";`, "[x, y]"), "lib/x.ts": "export const x = 1;" });
    write(beside, { "mine/package.json": `{"name":"mine","version":"1.0.0","main":"index.ts"}`, "mine/index.ts": "export const y = 1;" });
    symlinkSync(join(beside, "mine"), join(root, "node_modules", "mine"));
    made.push(await sourceOf(root));
  }
  expect(made[0]).not.toBeNull();
  expect(made[1]).toBe(made[0]!);
});

test("NODE_ENV, which Bun puts into the code it builds, is part of the source", async () => {
  const { root } = project({ "assets/a.ts": asset("", "process.env.NODE_ENV") });
  const one = await sourceOf(root, { env: { NODE_ENV: "production" } });
  expect(one).not.toBeNull();
  expect(await sourceOf(root, { env: { NODE_ENV: "development" } })).not.toBe(one!);
});

describe("what the source hash cannot see is never the same", () => {
  const MACRO = { "lib/x.ts": "export function x() { return 1; }" };
  for (const [how, line] of [
    ["", `import { x } from "../lib/x.ts" with { type: "macro" };`],
    [", its key quoted", `import { x } from "../lib/x.ts" with { "type": "macro" };`],
    [", with comments inside", `import { x } from "../lib/x.ts" with { type /* a */ : /* b */ "macro" };`],
    [", spelled with escapes", `import { x } from "../lib/x.ts" with { ty\\u0070e: "mac\\x72o" };`],
    [", by its prefix", `import { x } from "macro:../lib/x.ts";`],
  ]) {
    test(`a macro, which runs code while the bundle is built${how}`, async () => {
      const { root } = project({ "assets/a.ts": asset(line!, "x()"), ...MACRO });
      expect(await sourceOf(root)).toBeNull();
    });
  }

  test("a package used as a macro", async () => {
    const { root } = project({
      "assets/a.ts": asset(`import { x } from "dep" with { "type": "macro" };`, "x()"),
      "node_modules/dep/package.json": `{"name":"dep","version":"1.0.0","main":"index.js"}`, "node_modules/dep/index.js": "export function x() { return 1; }",
    });
    expect(await sourceOf(root)).toBeNull();
  });

  test("an import attribute that does not only say how to read a file", async () => {
    const { root } = project({ "assets/a.ts": asset(`import d from "../lib/d.db" with { type: "sqlite" };`, "String(d)"), "lib/d.db": "" });
    expect(await sourceOf(root)).toBeNull();
  });

  test("an import nothing uses, which the build leaves out as it does a macro; `import type` says it is a type", async () => {
    const files = { "lib/types.ts": "export interface Row { v: number }" };
    const unused = project({ ...files, "assets/a.ts": asset(`import { Row } from "../lib/types.ts";`, "1 as Row['v']") });
    expect(await sourceOf(unused.root)).toBeNull();
    const typed = project({ ...files, "assets/a.ts": asset(`import type { Row } from "../lib/types.ts";`, "1 as Row['v']") });
    expect(await sourceOf(typed.root)).not.toBeNull();
  });

  for (const [what, expr] of [["import()", "await import(name)"], ["require()", "require(`../lib/${name}`)"]]) {
    test(`a computed ${what}, which loads a file the build never read`, async () => {
      const { root } = project({ "assets/a.ts": asset(`const name = "x";`, expr!), "lib/x.ts": "export const x = 1;" });
      expect(await sourceOf(root)).toBeNull();
    });
  }

  test("an import of a literal, and a column or a method with those names, are all seen", async () => {
    const { root } = project({
      "assets/a.ts": asset(`const z = { require: (n: number) => n };`, `[z.require(1), "macro", (await import( '../lib/x.ts' )).x, await import(\`../lib/x.ts\`)]`),
      "lib/x.ts": "export const x = 1;",
    });
    expect(await sourceOf(root)).not.toBeNull();
  });

  test("a file written after the moment the code hash was built", async () => {
    const { root } = project({ "assets/a.ts": asset("", "1") });
    await settle();
    const since = Date.now();
    await settle();
    write(root, { "assets/a.ts": asset("", "2") });
    expect(await sourceHash(join(root, "assets/a.ts"), { root, timezone: TZ }, since)).toBeNull();
  });

  const PATHS = (to: string) => ({ "tsconfig.json": `{ "compilerOptions": { "paths": { "@x": ["./lib/${to}.ts"] } } }` });
  const TWO = { "assets/a.ts": asset(`import { x } from "@x";`, "x"), "lib/one.ts": "export const x = 1;", "lib/two.ts": "export const x = 2;" };

  test("settings changed while a process lives, which Bun may still be going by", async () => {
    const { root } = project({ ...PATHS("one"), ...TWO });
    const made = await inAProcess(root, { edit: PATHS("two") });
    expect(made.before!.source).not.toBeNull();
    expect(made.source).toBeNull();
  });

  test("an edit made while a run goes is an edit to the next Bun: what the run recorded is what it had read", async () => {
    // Both targets are read whatever the alias says: only what "@x" loaded differs.
    const both = asset(`import { x } from "@x";\nimport { x as a } from "../lib/one.ts";\nimport { x as b } from "../lib/two.ts";`, "[x, a, b]");
    const { root } = project({ ...PATHS("one"), ...TWO, "assets/a.ts": both });
    history(root, () => {});
    const run = await inAProcess(root, { edit: PATHS("two") });
    // What the run's Bun left recorded for the hash it went by, as another Bun's approval of it.
    approvedElsewhere(root, history(root, (db) => db.codeSource(run.hash)!.sourceHash));
    expect(await hashNow(root)).not.toBe(OTHER.hash);
  });

  test("a project with no run history is left with none", async () => {
    const { root } = project({ "assets/a.ts": asset("", "1") });
    await hashNow(root);
    expect(await Bun.file(join(root, ".croft", "runs.sqlite")).exists()).toBe(false);
  });
});

test("an approval follows the lake's hash only when it is the approved source built by another Bun", async () => {
  const { root } = project({});
  const rows = [
    { key: `${SOURCE_KEY}theirs`, value: JSON.stringify([["s1", "bun 0.0.2"]]) },
    { key: `${SOURCE_KEY}edited`, value: JSON.stringify([["s9", "bun 0.0.2"]]) },
    { key: `${SOURCE_KEY}broken`, value: "not JSON" },
  ];
  history(root, (db) => {
    for (const [name, hash] of [["same", "mine-1"], ["other", "mine-2"]] as const) {
      db.approveCode(name, hash);
      // What this Bun printed and a person approved.
      db.noteCodeSource(hash, "s1", bunEngine());
    }
  });
  const asked: unknown[][] = [];
  const sql = { all: async (_text: string, params: unknown[]) => (asked.push(params), rows) } as unknown as Sql;
  const entries = [["same", "theirs"], ["other", "edited"], ["sql", "a-query"]].map(([asset, codeHash]) => ({ asset: asset!, kind: asset === "sql" ? "sql" : "ts", codeHash: codeHash! }));
  await adoptLakeSources(sql, join(root, ".croft"), entries);
  history(root, (db) => {
    expect(db.approvedCode("same")).toBe("theirs");
    expect(db.approvedCode("other")).toBe("mine-2");
    expect(db.codeSource("broken")).toBeNull();
  });
  // Only about TypeScript hashes this machine's Bun did not print, and again at the next read: the other machine may
  // have printed one from another source since.
  rows[0] = { key: `${SOURCE_KEY}theirs`, value: JSON.stringify([["s2", "bun 0.0.2"]]) };
  await adoptLakeSources(sql, join(root, ".croft"), entries);
  // "mine-2", still approved for "other", was printed here: it is not asked about, and neither is the SQL asset's.
  expect(asked.at(-1)).toEqual([`${SOURCE_KEY}theirs`, `${SOURCE_KEY}edited`]);
  history(root, (db) => expect(factsOf(db, "theirs")).toEqual([["s1", "bun 0.0.2"], ["s2", "bun 0.0.2"]]));
});

test("a hash this Bun printed is not asked about: what it prints now is all there is to compare", async () => {
  const { root } = project({});
  history(root, (db) => db.noteCodeSource("printed-here", "s1", bunEngine()));
  const asked: unknown[][] = [];
  const sql = { all: async (_text: string, params: unknown[]) => (asked.push(params), []) } as unknown as Sql;
  await adoptLakeSources(sql, join(root, ".croft"), [{ asset: "a", kind: "ts", codeHash: "printed-here" }]);
  expect(asked).toEqual([]);
});
