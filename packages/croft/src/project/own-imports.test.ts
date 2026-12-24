// The code hash covers the project's own code however it is imported (DESIGN.md D219). `packages: "external"`
// leaves every import named like a package to the run, so a "#subpath", a package's import of itself and a tsconfig
// baseUrl path once changed nothing when what they load was edited, and the scheduler ran the edit.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const around: string[] = [];
let HASH = "";

beforeAll(() => {
  const dir = folder();
  HASH = join(dir, "hash.ts");
  // A process per hash: Bun keeps a package.json it has read for as long as it lives.
  writeFileSync(HASH, `import { bundleTs, tsFingerprint } from ${JSON.stringify(join(import.meta.dir, "ts-asset.ts"))};
const [entry, root] = process.argv.slice(2);
const built = await bundleTs(entry);
if (!built.ok) throw new Error(JSON.stringify(built.errors));
console.log(JSON.stringify({ hash: await tsFingerprint(entry, { root, timezone: "UTC" }), stands: built.stands, reads: built.reads }));
`);
});
afterAll(() => {
  for (const d of around.splice(0)) rmSync(d, { recursive: true, force: true });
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
const WAYS: Record<string, { files: Record<string, string>; edits: Record<string, Record<string, string>>; not?: Record<string, Record<string, string>> }> = {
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
      const first = await hash(root);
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
    expect(first.stands).toEqual({ "#dep": "dep@1.0.0" });
    expect(first.reads).toContain(join(root, "node_modules/dep/package.json"));
    write(root, dependency("dep", "1.0.1"));
    const upgraded = await built(root);
    expect(upgraded.hash).not.toBe(first.hash);
    write(root, { "package.json": manifest({ "#dep": "@scope/other" }) });
    const moved = await built(root);
    expect(moved.stands).toEqual({ "#dep": "@scope/other@1.0.0" });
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
