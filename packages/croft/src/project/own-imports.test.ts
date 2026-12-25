// The code hash covers the project's own code however it is imported (DESIGN.md D219). `packages: "external"`
// leaves every import named like a package to the run, so a "#subpath", a package's import of itself and a tsconfig
// baseUrl path once changed nothing when what they load was edited, and the scheduler ran the edit.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cleanupProjects, cli, makeProject } from "../run/testkit.ts";
import { loadTsAssets } from "./ts-asset.ts";

const around: string[] = [];
let HASH = "";

beforeAll(() => {
  const dir = folder();
  HASH = join(dir, "hash.ts");
  // A process per hash: Bun keeps a package.json it has read for as long as it lives.
  writeFileSync(HASH, `import { sourceHash } from ${JSON.stringify(join(import.meta.dir, "source-hash.ts"))};
import { bundleTs, tsFingerprint } from ${JSON.stringify(join(import.meta.dir, "ts-asset.ts"))};
const [entry, root] = process.argv.slice(2);
const built = await bundleTs(entry);
if (!built.ok) throw new Error(JSON.stringify(built.errors));
const project = { root, timezone: "UTC" };
console.log(JSON.stringify({ hash: await tsFingerprint(entry, project), source: await sourceHash(entry, project, Date.now()), stands: built.stands, reads: built.reads }));
`);
});
afterAll(() => {
  for (const d of around.splice(0)) rmSync(d, { recursive: true, force: true });
  cleanupProjects();
});

function folder(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "croft-own-")));
  around.push(dir);
  return dir;
}

function write(root: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
}

async function built(root: string): Promise<{ hash: string; stands: Record<string, string>; reads: string[] }> {
  const p = Bun.spawn([process.execPath, HASH, join(root, "assets/a.ts"), root], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(err || out);
  return JSON.parse(out.trim().split("\n").at(-1)!);
}
const hash = async (root: string) => (await built(root)).hash;

const asset = (imports: string, value: string) => `${imports}\nexport default ${value};\n`;
const one = (specifier: string) => asset(`import { x } from "${specifier}";`, "x");
const x = (v: number) => `export const x = ${v};`;
const manifest = (imports: Record<string, unknown>, more: Record<string, unknown> = {}) => JSON.stringify({ name: "mine-project", type: "module", ...more, imports });
const dependency = (name: string, version: string) => ({
  [`node_modules/${name}/package.json`]: JSON.stringify({ name, version, main: "index.js" }),
  [`node_modules/${name}/index.js`]: "export const x = 1;",
});

/** Each way an import of the project's own code is named like a package's, and the edit that must show. */
const WAYS: Record<string, { files: Record<string, string>; links?: Record<string, string>; edits: Record<string, Record<string, string>>; not?: Record<string, Record<string, string>> }> = {
  "a #subpath naming a file": {
    files: { "package.json": manifest({ "#x": "./lib/x.ts" }), "lib/x.ts": x(1), "assets/a.ts": one("#x") },
    edits: { "the file": { "lib/x.ts": x(2) } },
  },
  "a #subpath pattern": {
    files: { "package.json": manifest({ "#lib/*": "./lib/*.ts" }), "lib/x.ts": x(1), "lib/other.ts": x(1), "assets/a.ts": one("#lib/x") },
    edits: { "the file": { "lib/x.ts": x(2) } },
    not: { "a file the pattern could name but the asset does not": { "lib/other.ts": x(2) } },
  },
  "a #subpath condition, the one Bun takes": {
    files: { "package.json": manifest({ "#x": { bun: "./lib/bun.ts", default: "./lib/node.ts" } }), "lib/bun.ts": x(1), "lib/node.ts": x(1), "assets/a.ts": one("#x") },
    edits: { "the file Bun loads": { "lib/bun.ts": x(2) } },
    not: { "the file of another condition": { "lib/node.ts": x(2) } },
  },
  "a #subpath loaded with import and with require": {
    files: {
      "package.json": manifest({ "#x": { import: "./lib/imported.ts", require: "./lib/required.ts" } }),
      "lib/imported.ts": x(1), "lib/required.ts": x(1),
      "assets/a.ts": asset(`import { x } from "#x";\nconst y = require("#x").x;`, "[x, y]"),
    },
    edits: { "what import loads": { "lib/imported.ts": x(2) }, "what require loads": { "lib/required.ts": x(2) } },
  },
  "a #subpath list": {
    files: { "package.json": manifest({ "#x": ["./lib/x.ts", "./lib/y.ts"] }), "lib/x.ts": x(1), "assets/a.ts": one("#x") },
    edits: { "the file": { "lib/x.ts": x(2) } },
  },
  "a #subpath naming a text file": {
    files: { "package.json": manifest({ "#q": "./lib/q.sql" }), "lib/q.sql": "select 1", "assets/a.ts": asset(`import q from "#q" with { type: "text" };`, "q") },
    edits: { "the file": { "lib/q.sql": "select 2" } },
  },
  "what a #subpath module imports": {
    files: { "package.json": manifest({ "#x": "./lib/x.ts" }), "lib/x.ts": `export { y as x } from "./y.ts";`, "lib/y.ts": "export const y = 1;", "assets/a.ts": one("#x") },
    edits: { "the module behind it": { "lib/y.ts": "export const y = 2;" } },
  },
  "a package's import of itself": {
    files: { "package.json": manifest({}, { exports: { "./*": "./lib/*.ts" } }), "lib/x.ts": x(1), "assets/a.ts": one("mine-project/x") },
    edits: { "the file": { "lib/x.ts": x(2) } },
  },
  "a tsconfig baseUrl path": {
    files: { "tsconfig.json": `{ "compilerOptions": { "baseUrl": "." } }`, "lib/x.ts": x(1), "assets/a.ts": one("lib/x") },
    edits: { "the file": { "lib/x.ts": x(2) } },
  },
  "a baseUrl path through a symlinked folder": {
    files: { "tsconfig.json": `{ "compilerOptions": { "baseUrl": "." } }`, "real/x.ts": x(1), "assets/a.ts": one("lib/x") },
    links: { lib: "real" },
    edits: { "the file": { "real/x.ts": x(2) } },
  },
  "a baseUrl folder with a main of its own": {
    files: { "tsconfig.json": `{ "compilerOptions": { "baseUrl": "." } }`, "lib/package.json": `{ "main": "start.ts" }`, "lib/start.ts": x(1), "assets/a.ts": one("lib") },
    edits: { "its main": { "lib/start.ts": x(2) } },
  },
  "a baseUrl path with a slash at its end, or \"..\" in it": {
    files: { "tsconfig.json": `{ "compilerOptions": { "baseUrl": "." } }`, "lib/index.ts": x(1), "lib/y.ts": x(1), "assets/a.ts": asset(`import { x } from "lib/";\nimport { x as y } from "lib/../lib/y";`, "[x, y]") },
    edits: { "the folder": { "lib/index.ts": x(2) }, "the other": { "lib/y.ts": x(2) } },
  },
  "a baseUrl that an extended file sets": {
    files: { "tsconfig.json": `{ "extends": "./base/tsconfig.json" }`, "base/tsconfig.json": `{ "compilerOptions": { "baseUrl": ".." } }`, "lib/x.ts": x(1), "assets/a.ts": one("lib/x") },
    edits: { "the file": { "lib/x.ts": x(2) } },
  },
  "a baseUrl in jsconfig.json": {
    files: { "jsconfig.json": `{ "compilerOptions": { "baseUrl": "." } }`, "lib/x.js": x(1), "assets/a.ts": one("lib/x") },
    edits: { "the file": { "lib/x.js": x(2) } },
  },
  "a #subpath module that imports another #subpath": {
    files: { "package.json": manifest({ "#x": "./lib/x.ts", "#y": "./lib/y.ts" }), "lib/x.ts": `export { y as x } from "#y";`, "lib/y.ts": `export const y = 1;`, "assets/a.ts": one("#x") },
    edits: { "the second": { "lib/y.ts": `export const y = 2;` } },
  },
  "two #subpath modules that import each other": {
    files: {
      "package.json": manifest({ "#x": "./lib/x.ts", "#y": "./lib/y.ts" }),
      "lib/x.ts": `import { y } from "#y";\nexport const x = 1;\nexport const other = () => y;`,
      "lib/y.ts": `import { x } from "#x";\nexport const y = 1;\nexport const back = () => x;`, "assets/a.ts": one("#x"),
    },
    edits: { "the one further off": { "lib/y.ts": `import { x } from "#x";\nexport const y = 2;\nexport const back = () => x;` } },
  },
  "a JSON file read with require()": {
    files: { "package.json": manifest({ "#cfg": "./lib/cfg.json" }), "lib/cfg.json": `{"a":1}`, "assets/a.ts": asset(`const cfg = require("#cfg");`, "cfg.a") },
    edits: { "the file": { "lib/cfg.json": `{"a":2}` } },
  },
  "a text file read with require() by a baseUrl path": {
    files: { "tsconfig.json": `{ "compilerOptions": { "baseUrl": "." } }`, "lib/q.txt": "one", "assets/a.ts": asset(`const q = require("lib/q.txt");`, "q") },
    edits: { "the file": { "lib/q.txt": "two" } },
  },
  "a code file read as text, its comments too": {
    files: { "package.json": manifest({ "#t": "./lib/t.ts" }), "lib/t.ts": "export const t = 1; // one", "assets/a.ts": asset(`import t from "#t" with { type: "text" };`, "t") },
    edits: { "a comment in it": { "lib/t.ts": "export const t = 1; // two" } },
  },
  "files that start with #!, the asset's too": {
    files: {
      "package.json": manifest({ "#x": "./lib/x.ts" }),
      "lib/x.ts": `#!/usr/bin/env bun\nimport { y } from "./y.ts";\nexport const x = y;`, "lib/y.ts": `#!/usr/bin/env bun\nexport const y = 1;`,
      "assets/a.ts": `#!/usr/bin/env bun\n${one("#x")}`,
    },
    edits: { "what the first imports": { "lib/y.ts": `#!/usr/bin/env bun\nexport const y = 2;` } },
  },
  "a tsconfig that starts with a byte-order mark": {
    files: { "tsconfig.json": `\uFEFF{ "compilerOptions": { "baseUrl": "." } }`, "lib/x.ts": x(1), "assets/a.ts": one("lib/x") },
    edits: { "the file": { "lib/x.ts": x(2) } },
  },
  "a baseUrl spelled with ${configDir}": {
    files: { "tsconfig.json": `{ "compilerOptions": { "baseUrl": "\${configDir}" } }`, "lib/x.ts": x(1), "assets/a.ts": one("lib/x") },
    edits: { "the file": { "lib/x.ts": x(2) } },
  },
  "a baseUrl beside an extends that is not there": {
    files: { "tsconfig.json": `{ "extends": ["./gone.json", "not-installed"], "compilerOptions": { "baseUrl": "." } }`, "lib/x.ts": x(1), "assets/a.ts": one("lib/x") },
    edits: { "the file": { "lib/x.ts": x(2) } },
  },
  "a baseUrl path naming a .tsx file as .js": {
    files: { "tsconfig.json": `{ "compilerOptions": { "baseUrl": "." } }`, "lib/x.tsx": x(1), "assets/a.ts": one("lib/x.js") },
    edits: { "the file": { "lib/x.tsx": x(2) } },
  },
  "a #subpath that goes through the package's own name": {
    files: { "package.json": manifest({ "#x": "mine-project/k" }, { exports: { "./*": "./lib/*.ts" } }), "lib/k.ts": x(1), "assets/a.ts": one("#x") },
    edits: { "the file": { "lib/k.ts": x(2) } },
  },
  "a file whose comment or data spells a macro": {
    files: {
      "package.json": manifest({ "#x": "./lib/x.ts" }),
      "lib/x.ts": `// see "macro:" docs\nimport { y } from "./y.ts";\nexport const x = y;\nexport const note = { type: "macro" };`, "lib/y.ts": `export const y = 1;`,
      "assets/a.ts": one("#x"),
    },
    edits: { "what it imports": { "lib/y.ts": `export const y = 2;` } },
  },
  "a tsconfig baseUrl folder": {
    files: { "tsconfig.json": `{ "compilerOptions": { "baseUrl": "." } }`, "lib/things/index.ts": x(1), "assets/a.ts": one("lib/things") },
    edits: { "its index": { "lib/things/index.ts": x(2) } },
  },
};

describe.concurrent("the code hash follows the project's own code", () => {
  for (const [way, w] of Object.entries(WAYS)) {
    test(way, async () => {
      const root = folder();
      write(root, w.files);
      for (const [from, to] of Object.entries(w.links ?? {})) symlinkSync(join(root, to), join(root, from));
      const elsewhere = folder();
      write(elsewhere, w.files);
      for (const [from, to] of Object.entries(w.links ?? {})) symlinkSync(join(elsewhere, to), join(elsewhere, from));
      const first = await hash(root);
      expect(await hash(elsewhere), "a copy elsewhere").toBe(first);
      for (const [what, edit] of Object.entries(w.not ?? {})) {
        write(root, edit);
        expect(await hash(root), what).toBe(first);
      }
      let last = first;
      for (const [what, edit] of Object.entries(w.edits)) {
        write(root, edit);
        const next = await hash(root);
        expect(next, what).not.toBe(last);
        last = next;
      }
    }, 30_000);
  }

  test("a comment in the project's own code is no edit, as in lib/", async () => {
    const root = folder();
    write(root, { "package.json": manifest({ "#x": "./lib/x.ts" }), "lib/x.ts": `${x(1)} // one`, "assets/a.ts": one("#x") });
    const first = await hash(root);
    write(root, { "lib/x.ts": `${x(1)} // two\n` });
    expect(await hash(root)).toBe(first);
  }, 30_000);

  test("an entry pointed at another file of a package, or at another builtin", async () => {
    const root = folder();
    write(root, {
      "package.json": manifest({ "#d": "dep/a.js", "#b": "node:fs" }), ...dependency("dep", "1.0.0"),
      "node_modules/dep/a.js": "export const x = 1;", "node_modules/dep/b.js": "export const x = 1;",
      "assets/a.ts": asset(`import { x } from "#d";\nimport * as b from "#b";`, "[x, b]"),
    });
    const first = await hash(root);
    write(root, { "package.json": manifest({ "#d": "dep/b.js", "#b": "node:fs" }) });
    const moved = await hash(root);
    expect(moved).not.toBe(first);
    write(root, { "package.json": manifest({ "#d": "dep/b.js", "#b": "node:os" }) });
    expect(await hash(root)).not.toBe(moved);
  }, 30_000);

  test("a code file read as text builds as it did, through a tsconfig alias, a \"#…\" or a baseUrl path", async () => {
    const root = folder();
    write(root, {
      "package.json": manifest({ "#t": "./lib/t.ts" }), "tsconfig.json": `{ "compilerOptions": { "baseUrl": ".", "paths": { "lib/*": ["./lib/*"], "@l/*": ["./lib/*"] } } }`,
      "lib/t.ts": "not code at all {", "lib/u.ts": "const u: number = 1; export default u;",
      "assets/a.ts": asset(`import t from "#t" with { type: "text" };\nimport u from "lib/u.ts" with { type: "text" };\nimport v from "@l/u" with { type: "text" };`, "[t, u, v]"),
    });
    const first = await hash(root);
    write(root, { "lib/t.ts": "still not code {" });
    expect(await hash(root)).not.toBe(first);
  }, 30_000);

  test("what the tick reads again for takes in an extended tsconfig and jsconfig.json", async () => {
    const root = folder();
    write(root, { "tsconfig.json": `{ "extends": "./base.json" }`, "base.json": `{ "compilerOptions": { "baseUrl": "." } }`, "lib/x.ts": x(1), "sub/jsconfig.json": `{}`, "sub/y.ts": x(1), "assets/a.ts": asset(`import { x } from "lib/x";\nimport { x as y } from "../sub/y.ts";`, "[x, y]") });
    const { reads } = await built(root);
    for (const file of ["tsconfig.json", "base.json", "sub/jsconfig.json"]) expect(reads).toContain(join(root, file));
  }, 30_000);

  /** A macro import however it is written: what a file says is for Bun's parser to read. */
  const SPELLINGS = {
    commented: `"./m.ts" with { type: /* c */ "macro" }`,
    broken: `"./m.ts" with { type // c\n: "macro" }`,
    escapedType: `"./m.ts" with { type: "mac\\u0072o" }`,
    escapedPath: `"mac\\u0072o:./m.ts"`,
  };

  test("hashing runs no macro in a file the asset's own build leaves out", async () => {
    const root = folder();
    write(root, {
      "package.json": manifest({ "#x": "./lib/x.ts", "#y": "./lib/y.ts" }),
      "lib/m.ts": `export function m() { Bun.write(${JSON.stringify(join(root, "ran"))}, "1"); return 1; }`,
      "lib/x.ts": `import { m } from "./m.ts" with { type: "macro" };\nexport const x = m();`,
      "lib/y.ts": `export { z as y } from "./z.ts";`, "lib/z.ts": `import { m } from "macro:./m.ts";\nexport const z = m();`,
      ...Object.fromEntries(Object.entries(SPELLINGS).map(([name, from]) => [`lib/${name}.ts`, `import { m } from ${from};\nexport const v = m();`])),
      "assets/a.ts": asset([`import { x } from "#x";`, `import { y } from "#y";`, ...Object.keys(SPELLINGS).map((n) => `import { v as ${n} } from "lib/${n}";`)].join("\n"),
        `[x, y, ${Object.keys(SPELLINGS).join()}]`),
      "tsconfig.json": `{ "compilerOptions": { "baseUrl": "." } }`,
    });
    const first = await hash(root);
    expect(existsSync(join(root, "ran"))).toBe(false);
    write(root, { "lib/x.ts": `import { m } from "./m.ts" with { type: "macro" };\nexport const x = m() + 1;` });
    expect(await hash(root)).not.toBe(first);
    expect(existsSync(join(root, "ran"))).toBe(false);
  }, 60_000);

  // The build alone: the import scan resolves bare names too, and did in croft 0.6.0.
  test("the code hash downloads no package, in a project with no node_modules", async () => {
    const outer = folder();
    const root = join(outer, "app");
    const cache = folder();
    // A file outside the project folder, and one only an own import reaches: neither's packages are looked up.
    write(outer, { "shared/s.ts": `import a from "is-glob";\nexport const s = () => a;`, "app/is-gone/package.json": `{ "main": "nope.js" }` });
    write(root, {
      "package.json": manifest({ "#dep": "left-pad", "#any/*": "*" }, { exports: { "./*": "./lib/*.ts" } }),
      "tsconfig.json": `{ "compilerOptions": { "baseUrl": "." } }`, "lib/x.ts": x(1), "lib/own.ts": `import p from "is-plain-object";\nexport const own = () => p;`,
      "assets/a.ts": asset(`import a from "is-odd";\nimport b from "#dep";\nimport c from "#any/is-even";\nimport { s } from "../../shared/s.ts";\nimport { own } from "lib/own";\nimport g from "is-gone";\nconst d = () => require("is-number");`, "[a, b, c, d, s, own, g]"),
    });
    const script = `const { tsFingerprint } = await import(${JSON.stringify(join(import.meta.dir, "ts-asset.ts"))});
const { sourceHash } = await import(${JSON.stringify(join(import.meta.dir, "source-hash.ts"))});
const project = { root: process.argv[2], timezone: "UTC" };
await tsFingerprint(process.argv[1], project);
// What a run records beside it.
await sourceHash(process.argv[1], project, Date.now());`;
    const p = Bun.spawn([process.execPath, "-e", script, join(root, "assets/a.ts"), root], { cwd: root, stdout: "pipe", stderr: "pipe", env: { ...process.env, BUN_INSTALL_CACHE_DIR: cache } });
    expect([await p.exited, await new Response(p.stderr).text()]).toEqual([0, ""]);
    expect(readdirSync(cache).filter((n) => /^(is-|left-pad)/.test(n))).toEqual([]);
  }, 60_000);

  // Bun loads each of these, so an edit behind one must show.
  test("a folder under the baseUrl whose main is a .js for a .ts, or whose package.json has comments or a mark", async () => {
    const shapes: Record<string, [string, string]> = {
      "a .js main for a .ts file": [`{ "main": "./m.js" }`, "m.ts"],
      "a .js main for a .tsx file": [`{ "main": "./m.js" }`, "m.tsx"],
      "a byte-order mark": [`\uFEFF{ "main": "./m.ts" }`, "m.ts"],
      "comments": [`{\n  // the entry\n  "main": "./m.ts", /* and no more */\n}`, "m.ts"],
    };
    for (const [what, [manifestText, file]] of Object.entries(shapes)) {
      const root = folder();
      write(root, { "tsconfig.json": `{ "compilerOptions": { "baseUrl": "./lib" } }`, "lib/pk/package.json": manifestText, [`lib/pk/${file}`]: x(1), "assets/a.ts": one("pk") });
      const first = await hash(root);
      write(root, { [`lib/pk/${file}`]: x(2) });
      expect([what, await hash(root) === first]).toEqual([what, false]);
    }
  }, 60_000);

  test("two linked packages that import each other hash alike however their folders sort", async () => {
    const hashIn = async (one: string, two: string) => {
      const outer = folder();
      const pkg = (at: string, name: string, other: string) => write(outer, {
        [`${at}/package.json`]: JSON.stringify({ name, version: "1.0.0", main: "index.ts", imports: { "#x": "./x.ts" } }),
        [`${at}/index.ts`]: `import { x } from "#x";\nexport const ${name} = x;`,
        [`${at}/x.ts`]: `import { ${other} } from "${other}";\nexport const x = () => ${other}; // ${name}`,
      });
      pkg(one, "left", "right");
      pkg(two, "right", "left");
      const root = join(outer, "app");
      write(root, { "assets/a.ts": asset(`import { left } from "left";\nimport { right } from "right";`, "[left, right]") });
      mkdirSync(join(root, "node_modules"), { recursive: true });
      for (const [name, at] of [["left", one], ["right", two]] as const) {
        symlinkSync(join(outer, at), join(root, "node_modules", name));
        mkdirSync(join(outer, at, "node_modules"), { recursive: true });
      }
      symlinkSync(join(outer, two), join(outer, one, "node_modules", "right"));
      symlinkSync(join(outer, one), join(outer, two, "node_modules", "left"));
      return hash(root);
    };
    expect(await hashIn("a-one", "b-two")).toBe(await hashIn("b-one", "a-two"));
  }, 60_000);

  // croft serve is one process for many ticks, and keeps the builds of files whose inputs have not changed.
  test("in one process, a new file that takes over from a folder's index is seen", async () => {
    const root = folder();
    write(root, { "package.json": manifest({ "#x": "./lib/x.ts" }), "lib/x.ts": `export { y as x } from "./y";`, "lib/y/index.ts": `export const y = 1;`, "assets/a.ts": one("#x") });
    const script = `const { bundleTs } = await import(${JSON.stringify(join(import.meta.dir, "ts-asset.ts"))});
const { writeFileSync } = await import("node:fs");
const counted = async () => { const b = await bundleTs(process.argv[1] + "/assets/a.ts"); return b.ok ? b.stands["#x"] : "failed"; };
const first = await counted();
writeFileSync(process.argv[1] + "/lib/y.ts", "export const y = 2;");
console.log(JSON.stringify([first, await counted()]));`;
    const p = Bun.spawn([process.execPath, "-e", script, root], { cwd: root, stdout: "pipe", stderr: "pipe" });
    const [out, err] = [await new Response(p.stdout).text(), await new Response(p.stderr).text()];
    expect([await p.exited, err]).toEqual([0, ""]);
    const [first, second] = JSON.parse(out) as string[];
    expect(second).not.toBe(first);
  }, 60_000);

  test("an entry of package.json pointed elsewhere", async () => {
    const root = folder();
    write(root, { "package.json": manifest({ "#x": "./lib/x.ts" }), "lib/x.ts": x(1), "lib/y.ts": x(2), "assets/a.ts": one("#x") });
    const first = await built(root);
    // The tick reads an asset again when a file it lists changes (schedule/due.ts).
    expect(first.reads).toContain(join(root, "package.json"));
    write(root, { "package.json": manifest({ "#x": "./lib/y.ts" }) });
    expect(await hash(root)).not.toBe(first.hash);
  }, 30_000);

  test("a linked local package's own #subpath", async () => {
    const root = join(folder(), "project");
    write(root, {
      "assets/a.ts": one("mine"),
      "../mine/package.json": JSON.stringify({ name: "mine", main: "index.ts", imports: { "#y": "./y.ts" } }),
      "../mine/index.ts": `export { x } from "#y";`,
      "../mine/y.ts": x(1),
    });
    mkdirSync(join(root, "node_modules"), { recursive: true });
    symlinkSync(join(root, "../mine"), join(root, "node_modules/mine"));
    const first = await hash(root);
    write(root, { "../mine/y.ts": x(2) });
    expect(await hash(root)).not.toBe(first);
  }, 30_000);

  test("a #subpath naming a package counts which package, and its version", async () => {
    const root = folder();
    write(root, { "package.json": manifest({ "#dep": "dep" }), ...dependency("dep", "1.0.0"), ...dependency("@scope/other", "1.0.0"), "assets/a.ts": one("#dep") });
    const first = await built(root);
    expect(first.stands).toEqual({ "#dep": "dep@1.0.0/index.js" });
    expect(first.reads).toContain(join(root, "node_modules/dep/package.json"));
    write(root, dependency("dep", "1.0.1"));
    const upgraded = await built(root);
    expect(upgraded.hash).not.toBe(first.hash);
    write(root, { "package.json": manifest({ "#dep": "@scope/other" }) });
    const moved = await built(root);
    expect(moved.stands).toEqual({ "#dep": "@scope/other@1.0.0/index.js" });
    expect(moved.hash).not.toBe(upgraded.hash);
  }, 30_000);

  test("an installed package is not taken for the project's code, with a baseUrl or without", async () => {
    const root = folder();
    write(root, { "tsconfig.json": `{ "compilerOptions": { "baseUrl": "." } }`, ...dependency("dep", "1.0.0"), "assets/a.ts": one("dep") });
    const first = await built(root);
    expect(first.stands).toEqual({});
    write(root, { "node_modules/dep/index.js": "export const x = 2;" });
    expect(await hash(root)).toBe(first.hash);
  }, 30_000);
});

describe("a file a parser stumbles on holds no more than its own asset", () => {
  const ingest = (body: string) => `#!/usr/bin/env bun\nimport { ingest } from "@zabaca/croft";\n${body}`;
  const reads = (specifier: string) => ingest(`import { v } from "${specifier}";\nexport default ingest({ key: "id", async *rows() { yield [{ id: 1, v }]; } });\n`);
  const helper = `#!/usr/bin/env bun\nexport const v = 1;\n`;

  test("files that start with #!, however they are imported: run and validate work", async () => {
    const root = makeProject({
      "package.json": JSON.stringify({ name: "mine-project", type: "module", imports: { "#x": "./lib/x.ts" }, exports: { "./own": "./lib/own.ts" } }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: "." } }),
      "lib/x.ts": helper, "lib/own.ts": helper, "lib/based.ts": helper,
      "assets/by_subpath.ts": reads("#x"), "assets/by_name.ts": reads("mine-project/own"), "assets/by_base.ts": reads("lib/based"),
      "assets/unrelated.ts": `import { ingest } from "@zabaca/croft";\nexport default ingest({ key: "id", async *rows() { yield [{ id: 1 }]; } });\n`,
    });
    const run = await cli(root, ["run", "--json"]);
    expect([run.code, run.stderr]).toEqual([0, ""]);
    for (const name of ["by_subpath", "by_name", "by_base", "unrelated"]) expect(run.stdout).toContain(name);
    const validate = await cli(root, ["validate"]);
    expect([validate.code, validate.stdout]).toEqual([0, expect.stringContaining("0 errors")]);
  }, 60_000);

  // No file is known that the build takes and the parser then refuses but for "#!": stood in for here.
  test("a parser that throws on a build's output holds that asset, or counts an own import by its bytes", async () => {
    const root = makeProject({
      "package.json": JSON.stringify({ type: "module", imports: { "#x": "./lib/x.ts" } }),
      "lib/x.ts": `export const v = "THROWS-HERE";\n`,
      "assets/own.ts": reads("#x"),
      "assets/held.ts": ingest(`export default ingest({ async *rows() { yield [{ v: "THROWS-HERE" }]; } });\n`),
      "assets/fine.ts": ingest(`export default ingest({ async *rows() { yield [{ id: 1 }]; } });\n`),
    });
    const real = Bun.Transpiler.prototype.scanImports;
    const spy = spyOn(Bun.Transpiler.prototype, "scanImports").mockImplementation(function (this: InstanceType<typeof Bun.Transpiler>, code) {
      // Of a build's output only, which exports in braces where a source here does not.
      if (String(code).includes("THROWS-HERE") && !/export (const|default)/.test(String(code))) throw new Error("stumbled");
      return real.call(this, code);
    });
    try {
      const assets = ["own", "held", "fine"].map((name) => ({ name, kind: "ts" as const, file: `assets/${name}.ts`, path: join(root, `assets/${name}.ts`) }));
      const loaded = Object.fromEntries((await loadTsAssets(assets, { root, timezone: "UTC" })).map((a) => [a.name, a]));
      expect([loaded.own!.ok, loaded.held!.ok, loaded.fine!.ok]).toEqual([true, false, true]);
      expect(loaded.held!.problems[0]!.message).toContain("stumbled");
    } finally {
      spy.mockRestore();
    }
  }, 60_000);
});
