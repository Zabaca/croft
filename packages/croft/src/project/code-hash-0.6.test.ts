// Upgrading croft changes no stored code hash but of an asset whose own code 0.6.0 left out (DESIGN.md D219). The
// hashes below are what the published croft 0.6.0 computes for these projects, on each Bun croft is tested on: to
// make them again, run its tsFingerprint on the same files.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { tsFingerprint } from "./ts-asset.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "croft-hash-06-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const dependency = (name: string, more: Record<string, unknown> = {}) => ({
  [`node_modules/${name}/package.json`]: JSON.stringify({ name, version: "2.1.0", main: "index.js", ...more }),
  [`node_modules/${name}/index.js`]: "module.exports = 1;",
  [`node_modules/${name}/sub.js`]: "module.exports = 2;",
});
const LIB = { "lib/x.ts": "export const x = 1; // one", "lib/all.ts": `export * from "./x.ts";` };
const asset = (imports: string, value: string) => `import { ingest } from "@zabaca/croft";\n${imports}\nexport default ingest({ async *rows() { yield [{ v: ${value} }]; } });\n`;
const BASE_URL = (paths: Record<string, string[]> = {}) => ({ "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths } }) });

/** Ordinary assets: nothing of theirs was left out of 0.6.0's hash. */
const SAME: Record<string, Record<string, string>> = {
  "relative imports": { ...LIB, "assets/a.ts": asset(`import { x } from "../lib/all.ts";`, "x") },
  "a tsconfig path": { ...LIB, "tsconfig.json": `{ "compilerOptions": { "paths": { "@lib/*": ["./lib/*"] } } }`, "assets/a.ts": asset(`import { x } from "@lib/x";`, "x") },
  "a tsconfig path under a baseUrl, spelled like the folder": { ...LIB, ...BASE_URL({ "lib/*": ["./lib/*"] }), "assets/a.ts": asset(`import { x } from "lib/x";\nconst y = require("lib/x");`, "[x, y.x]") },
  "data files": { "lib/d.json": `{"a":1}`, "lib/q.sql": "select 1", "assets/a.ts": asset(`import d from "../lib/d.json";\nimport q from "../lib/q.sql" with { type: "text" };`, "[d.a, q]") },
  "code read as text through an alias": {
    "lib/t.ts": "const t: number = 1; export default t;", ...BASE_URL({ "@l/*": ["./lib/*"], "lib/*": ["./lib/*"] }),
    "assets/a.ts": asset(`import a from "@l/t" with { type: "text" };\nimport b from "lib/t.ts" with { type: "text" };`, "[a, b]"),
  },
  "installed packages beside a baseUrl": {
    ...dependency("dep"), ...dependency("@scope/dep"), ...BASE_URL(),
    "assets/a.ts": asset(`import a from "dep";\nimport b from "dep/sub";\nimport c from "@scope/dep";\nimport { join } from "node:path";\nconst d = require("dep");\nconst e = async () => (await import("dep")).default;`, "[a, b, c, join, d, e]"),
  },
  "a linked local package": {
    "../mine/package.json": `{"name":"mine","version":"1.0.0","main":"index.ts"}`, "../mine/index.ts": `export const y = 1;`,
    "assets/a.ts": asset(`import { y } from "mine";`, "y"),
  },
};

/** 0.6.0 left the file these load out of the hash. */
const AFFECTED: Record<string, Record<string, string>> = {
  "a #subpath": { ...LIB, "package.json": `{"imports":{"#x":"./lib/x.ts"}}`, "assets/a.ts": asset(`import { x } from "#x";`, "x") },
  "a baseUrl path": { ...LIB, ...BASE_URL(), "assets/a.ts": asset(`import { x } from "lib/x";`, "x") },
  "the package's own name": { ...LIB, "package.json": `{"name":"proj","exports":{"./*":"./lib/*.ts"}}`, "assets/a.ts": asset(`import { x } from "proj/x";`, "x") },
};

const AT_0_6_0: Record<string, Record<string, string>> = {
  "1.3.14": {
    "relative imports": "e9415a0357524a8640a4bda8556b1b065972bd06582a4b7b4d0079bb78530443",
    "a tsconfig path": "e9415a0357524a8640a4bda8556b1b065972bd06582a4b7b4d0079bb78530443",
    "a tsconfig path under a baseUrl, spelled like the folder": "a19f2b6a3c2a5a2eaf6aef9e09a26e4915ffc7492b9261f08ad652073d174030",
    "data files": "c4b2383fc63cb4f8886a933155c5a4fc7ec8df5d27fde7b5f1f4b703822cb88f",
    "code read as text through an alias": "5a9906f539c074fae3df2ac789ab5de6725e7ffa10befb7b39c275c32a2c16d0",
    "installed packages beside a baseUrl": "04e2b7e2e9a1c5525cade726f7dc9a4d4beca466c5370e39ba1d3c7a592d1667",
    "a linked local package": "5b05ce3c9591b5c484152a2c1af28ccc41b9cf257ff5980d40a22314ab0eeff6",
    "a #subpath": "f1a16933bea89d51dd85d6fba7ec3236b0419df62925d13e96e90ad09a5c0aec",
    "a baseUrl path": "1231c693d54ab44752450154f6145e5b6050d13b6cf000d7cb0da99a58db0793",
    "the package's own name": "b91d9a31ef1bcd88a5daeb53da60542c9be206e0d230f667bbd9f5847dbbfe48",
  },
  "1.4.5": {
    "relative imports": "e9415a0357524a8640a4bda8556b1b065972bd06582a4b7b4d0079bb78530443",
    "a tsconfig path": "e9415a0357524a8640a4bda8556b1b065972bd06582a4b7b4d0079bb78530443",
    "a tsconfig path under a baseUrl, spelled like the folder": "2f82091423763c06d730593861a74f3d8830e8f2eb95ff5281667b68bee0d72d",
    "data files": "c4b2383fc63cb4f8886a933155c5a4fc7ec8df5d27fde7b5f1f4b703822cb88f",
    "code read as text through an alias": "5a9906f539c074fae3df2ac789ab5de6725e7ffa10befb7b39c275c32a2c16d0",
    "installed packages beside a baseUrl": "04e2b7e2e9a1c5525cade726f7dc9a4d4beca466c5370e39ba1d3c7a592d1667",
    "a linked local package": "5b05ce3c9591b5c484152a2c1af28ccc41b9cf257ff5980d40a22314ab0eeff6",
    "a #subpath": "f1a16933bea89d51dd85d6fba7ec3236b0419df62925d13e96e90ad09a5c0aec",
    "a baseUrl path": "1231c693d54ab44752450154f6145e5b6050d13b6cf000d7cb0da99a58db0793",
    "the package's own name": "b91d9a31ef1bcd88a5daeb53da60542c9be206e0d230f667bbd9f5847dbbfe48",
  },
};

async function hashOf(files: Record<string, string>, dir: string): Promise<string> {
  const root = join(base, dir, "app");
  for (const [rel, text] of Object.entries({ "croft.json": "{}", ...files })) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  if (files["../mine/package.json"]) {
    mkdirSync(join(root, "node_modules"), { recursive: true });
    symlinkSync(join(root, "../mine"), join(root, "node_modules/mine"));
  }
  return tsFingerprint(join(root, "assets/a.ts"), { root, timezone: "UTC" });
}

const at = AT_0_6_0[Bun.version];
if (!at) console.warn(`[code-hash-0.6.test] SKIPPING: no hashes of croft 0.6.0 recorded for Bun ${Bun.version}`);

describe.skipIf(!at)("beside croft 0.6.0", () => {
  test("an ordinary asset's code hash is the same", async () => {
    let n = 0;
    for (const [what, files] of Object.entries(SAME)) expect(await hashOf(files, `same-${n++}`), what).toBe(at![what]!);
  });
  test("an asset whose own code 0.6.0 left out has another", async () => {
    let n = 0;
    for (const [what, files] of Object.entries(AFFECTED)) expect(await hashOf(files, `affected-${n++}`), what).not.toBe(at![what]!);
  });
});
