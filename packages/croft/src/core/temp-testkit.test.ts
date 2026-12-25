// The temp folders of the suite (temp-testkit.ts): removed when their test file has run, also when a test failed, and
// what a killed run left is taken later, never another name and never a folder in use. The rigs' Postgres ends with
// the process that started it.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { postgresBin } from "../db/mode-testkit.ts";
import { until } from "../run/testkit.ts";
import { openPaths, removeTestDirs, sweepLeftovers, testDir } from "./temp-testkit.ts";

const PKG = resolve(import.meta.dir, "../..");
/** No process has this id: macOS ends at 99999 and Linux at 4194304. */
const GONE = 99_999_999;
const DAY_MS = 86_400_000;

/** Run test files of their own with the suite's preload, their temp folder being `tmp`. */
function runFiles(tmp: string, files: Record<string, string>, env: Record<string, string> = {}): { code: number | null; out: string } {
  const dir = testDir("temp-run");
  writeFileSync(join(dir, "bunfig.toml"), `[test]\npreload = [${JSON.stringify(join(PKG, "tests", "preload.ts"))}]\n`);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const { RUNNER_TEMP: _, ...own } = process.env;
  const r = spawnSync(process.execPath, ["test"], { cwd: dir, encoding: "utf8", env: { ...own, TMPDIR: tmp, ...env } });
  return { code: r.status, out: r.stdout + r.stderr };
}

const HELPER = JSON.stringify(join(import.meta.dir, "temp-testkit.ts"));
const made = (root: string) => readdirSync(root).filter((n) => n.startsWith("croft-t-"));

describe("a test's temp folder", () => {
  test("is gone when its file has run, also after a test that failed, before the next file runs", () => {
    const tmp = testDir("temp-of-a-run");
    const r = runFiles(tmp, {
      "a.test.ts": `import { test, expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { testDir } from ${HELPER};
const atTheTop = testDir("top");
test("fails", () => { const inside = testDir("inside"); writeFileSync(inside + "/f", atTheTop); expect(1).toBe(2); });`,
      "b.test.ts": `import { test, expect } from "bun:test";
import { readdirSync } from "node:fs";
test("after", () => { expect(readdirSync(process.env.TMPDIR).filter((n) => n.startsWith("croft-t-"))).toEqual([]); });`,
    });
    expect(r.out).toContain("1 pass");
    expect(r.out).toContain("1 fail");
    expect(made(tmp)).toEqual([]);
  });

  test("that a file made by hand and left is noted as that file's, for CI to name", () => {
    const [tmp, log] = [testDir("temp-of-a-leaker"), testDir("runner")];
    const file = (name: string) => `import { test } from "bun:test";
import { mkdtempSync } from "node:fs";
test("t", () => { mkdtempSync(process.env.TMPDIR + "/croft-${name}-"); });`;
    const r = runFiles(tmp, { "a.test.ts": file("first"), "b.test.ts": file("second") }, { RUNNER_TEMP: log });
    expect(r.code, r.out).toBe(0);
    const noted = readFileSync(join(log, "croft-temp-left"), "utf8").trim().split("\n").sort().map((l) => l.split(" ")); // sorted: which file runs first is bun's choice
    expect(noted.map(([name, by]) => [name!.split("-")[1], basename(by!)])).toEqual([["first", "a.test.ts"], ["second", "b.test.ts"]]);
  });

  test("is gone at exit where no test file made it", () => {
    const tmp = testDir("temp-of-a-script");
    const r = spawnSync(process.execPath, ["-e", `const { testDir } = await import(${HELPER}); console.log(testDir("script"));`], { encoding: "utf8", env: { ...process.env, TMPDIR: tmp } });
    expect(r.stdout).toContain("-script-");
    expect(made(tmp)).toEqual([]);
  });

  test("goes with what a test made unwritable, and nothing a link in it leads to", () => {
    const outside = mkdtempSync(join(tmpdir(), "croft-t-linked-to-")); // not the helper's: it must outlive the removal
    try {
      writeFileSync(join(outside, "kept"), "x");
      const dir = testDir("locked");
      mkdirSync(join(dir, "sub", "deeper"), { recursive: true });
      writeFileSync(join(dir, "sub", "deeper", "f"), "x");
      symlinkSync(outside, join(dir, "sub", "link"));
      chmodSync(join(dir, "sub", "deeper"), 0o500);
      chmodSync(join(dir, "sub"), 0o500);
      mkdirSync(`${dir}-restored`);
      symlinkSync(outside, `${dir}-link`);
      removeTestDirs();
      expect([dir, `${dir}-restored`, `${dir}-link`].filter((p) => existsSync(p))).toEqual([]);
      expect(readdirSync(outside)).toEqual(["kept"]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("what killed runs left", () => {
  const later = () => Date.now() + 2 * DAY_MS;
  const folder = (root: string, name: string) => {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, "f"), "x");
    return name;
  };

  test("is taken when it is a day old, its maker is gone and nothing has it open; no other name ever", () => {
    const root = testDir("sweep");
    const left = folder(root, `croft-t-${GONE}-wh-abc123`);
    const mine = folder(root, `croft-t-${process.pid}-wh-abc123`);
    const others = ["croft-wh-abc123", "croft-t-abc123", `croft-test-${GONE}`, `x-croft-t-${GONE}-a`].map((n) => folder(root, n));
    expect(sweepLeftovers({ root, open: () => [] })).toEqual([]); // young
    symlinkSync(join(root, mine), join(root, `${left}-link`));
    expect(sweepLeftovers({ root, open: () => [], now: later() }).sort()).toEqual([left, `${left}-link`]);
    expect(readdirSync(root).sort()).toEqual([mine, ...others].sort());
  });

  test("stays while a process has something in it open, or where that cannot be told", () => {
    const root = testDir("sweep-open");
    const held = folder(root, `croft-t-${GONE}-held-abc123`);
    const beside = folder(root, `croft-t-${GONE}-held-abc123x`);
    const real = realpathSync(join(root, held));
    expect(sweepLeftovers({ root, now: later(), open: () => null })).toEqual([]);
    expect(sweepLeftovers({ root, now: later(), open: () => [join(real, "f")] })).toEqual([beside]);
    expect(existsSync(join(root, held))).toBe(true);
  });

  test("stays when a listed name with an escape in it may be inside", () => {
    const root = testDir("sweep-escaped");
    const held = folder(root, `croft-t-${GONE}-held-abc123`);
    const free = folder(root, `croft-t-${GONE}-free-abc123`);
    // As under a locale that cannot print the root's own name: it is cut at the first escape.
    const real = realpathSync(root);
    expect(sweepLeftovers({ root, now: later(), open: () => [`${real}/croft-t-${GONE}-held\\xc3\\xa9`, "/elsewhere/\\xc3\\xa9"] })).toEqual([free]);
    expect(sweepLeftovers({ root, now: later(), open: () => [`${real.slice(0, -3)}\\xc3\\xa9`] })).toEqual([]);
    expect(existsSync(join(root, held))).toBe(true);
  });

  test("is not told by an lsof that did not finish: killed, or past its time", () => {
    const fake = (name: string, then: string) => {
      const path = join(testDir(`lsof-${name}`), "lsof");
      writeFileSync(path, `#!/bin/sh\nprintf 'n%s\\n' "$(pwd -P)"\n${then}\n`);
      chmodSync(path, 0o755);
      return path;
    };
    expect(openPaths(fake("whole", "exit 1"))).toEqual([realpathSync(process.cwd())]);
    expect(openPaths(fake("killed", "kill -KILL $$"))).toBeNull();
    expect(openPaths(fake("slow", "exec sleep 30"), 500)).toBeNull();
  });

  test.skipIf(!Bun.which("lsof"))("is told by lsof: a folder that is a process's working directory stays", async () => {
    const root = testDir("sweep-lsof");
    const held = folder(root, `croft-t-${GONE}-cwd-abc123`);
    const free = folder(root, `croft-t-${GONE}-free-abc123`);
    const child = Bun.spawn(["sleep", "30"], { cwd: join(root, held) });
    try {
      expect(sweepLeftovers({ root, now: later() })).toEqual([free]);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });
});

test.skipIf(!postgresBin())("a rig's Postgres ends when the process that started it is killed", async () => {
  const script = `const { startPostgres } = await import(${JSON.stringify(join(PKG, "src", "db", "mode-testkit.ts"))});
    await startPostgres(); console.log("UP"); setInterval(() => {}, 1000);`;
  const starter = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
  const servers = () => spawnSync("ps", ["-A", "-ww", "-o", "pid=,command="], { encoding: "utf8" }).stdout
    .split("\n").filter((l) => l.includes(`croft-t-${starter.pid}-pg-`) && l.includes("postgres -D"));
  try {
    await starter.stdout.getReader().read();
    expect(servers().length).toBeGreaterThan(0);
    starter.kill("SIGKILL");
    await starter.exited;
    await until(() => !servers().length);
  } finally {
    starter.kill("SIGKILL");
    for (const l of servers()) process.kill(Number.parseInt(l, 10), "SIGKILL");
    // Killed, it removed nothing.
    for (const n of readdirSync(tmpdir())) if (n.startsWith(`croft-t-${starter.pid}-`)) rmSync(join(tmpdir(), n), { recursive: true, force: true });
  }
}, 60_000);
