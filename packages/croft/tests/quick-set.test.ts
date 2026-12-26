// The quick set (scripts/quick-set.ts, DESIGN.md D226), what a pull request and a push to main run. A test is left out of it by [slow] in its
// name or its describe's, and stays in all the same with [kept]. This holds the rule to what the installed Bun does with it, holds the check
// that finds a slow test nobody marked, and holds the list of the kept ones, so that the list grows only on purpose.
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { LIMIT_SECONDS, overLimit, plan, QUICK_PATTERN, QUICK_TIMES_FILE, WHOLE_FILE_SECONDS, WHOLE_SECONDS, wholeFiles } from "../scripts/quick-set.ts";
import { isEval, readTimes, suiteFiles, testFiles } from "../scripts/shard-files.ts";
import { testDir } from "../src/core/temp-testkit.ts";

const PKG = resolve(import.meta.dir, "..");

test("the quick set's pattern leaves out what is marked slow, with its hooks, keeps what is marked kept, and the report names each describe", () => {
  const dir = realpathSync(testDir("quick-set"));
  try {
    writeFileSync(join(dir, "a.test.ts"), `import { beforeAll, describe, test } from "bun:test";
test("plain", () => {});
test("heavy [slow]", () => { throw new Error("ran"); });
describe("group [slow]", () => {
  test("inside", () => { throw new Error("ran"); });
  test("the one that stays [kept]", () => {});
});
describe("all of it [slow]", () => {
  beforeAll(() => { throw new Error("set up for nothing"); });
  test.concurrent("costly", () => {});
});
describe("outer", () => { describe.each([1])("inner %d", () => { test("nested", () => {}); }); });
`);
    const report = join(dir, "report.xml");
    const proc = Bun.spawnSync([process.execPath, "test", "--test-name-pattern", QUICK_PATTERN, "--reporter=junit", `--reporter-outfile=${report}`, "./a.test.ts"], { cwd: dir, env: { ...process.env, NO_COLOR: "1" } });
    const out = proc.stdout.toString() + proc.stderr.toString();
    expect(proc.exitCode, out).toBe(0);
    expect(out).toContain("3 pass");
    expect(out).not.toMatch(/set up for nothing|ran/);
    // With no limit at all, every test that ran and is not marked is named, under its describes.
    expect(overLimit(readFileSync(report, "utf8"), 0).map((t) => t.name.replace(/&(amp;)?gt;/g, ">")).sort()).toEqual(["inner 1 > outer nested", "plain"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a test without a mark that takes too long is found, whatever file it is in; a marked one, a skipped one and a quick one are not", () => {
  const testcase = (name: string, classname: string, time: number) => `<testcase name="${name}" classname="${classname}" time="${time}" file="src/x.test.ts" line="1" assertions="0" />`;
  const report = [
    testcase("new and slow", "a group", LIMIT_SECONDS + 1),
    testcase("quick enough", "a group", LIMIT_SECONDS - 1),
    testcase("marked [slow]", "a group", 200),
    testcase("kept [kept]", "a group", 40),
    testcase("under a marked describe", "inner &amp;gt; outer [slow]", 90),
    testcase("not run", "", 0),
    // An eval's test: run only where evals/ changed, and no part of either set.
    testcase("a whole session", "an eval", 90).replace("src/x.test.ts", "evals/x.test.ts"),
  ].join("\n");
  expect(overLimit(report)).toEqual([{ file: "src/x.test.ts", name: "a group new and slow", seconds: LIMIT_SECONDS + 1 }]);
});

test("the tests that stay in the quick set though slow are these, a few that stand for the worst losses", () => {
  const kept = Object.fromEntries(testFiles(PKG)
    .filter((f) => f !== "tests/quick-set.test.ts")
    .map((f) => [f, readFileSync(join(PKG, f), "utf8").split("\n").filter((l) => /\[kept\]["'`]/.test(l)).length] as const)
    .filter(([, n]) => n > 0));
  expect(kept).toEqual({
    "src/db/lake-lease-steps.test.ts": 1, // a lost lease: a run frozen at its commit while another machine loads
    "src/safety/lake-trash.test.ts": 3, // an undo copy restored, a delete undone (the table, and rows of it)
    "tests/e2e/j24-trash-restore-delete.test.ts": 1, // the same of a warehouse file
    "tests/e2e/j37-lake-faults.test.ts": 1, // a kill -9 before and after a commit, on the local lake
  });
});

test("a changed test file runs whole while that adds little: the cheapest first, none that adds too much, and no more than the budget in all", () => {
  const quick = { "a.test.ts": 10, "b.test.ts": 10, "c.test.ts": 10, "big.test.ts": 10 };
  const full = { "a.test.ts": 10 + WHOLE_SECONDS / 2, "b.test.ts": 10 + WHOLE_SECONDS / 2, "c.test.ts": 11, "big.test.ts": 11 + WHOLE_FILE_SECONDS };
  expect(wholeFiles(["big.test.ts", "a.test.ts", "b.test.ts", "c.test.ts", "new.test.ts"], full, quick)).toEqual({
    whole: ["a.test.ts", "c.test.ts", "new.test.ts"],
    over: ["b.test.ts", "big.test.ts"],
  });
});

test("the quick shards are a partition of the test files, the changed ones among them whole", () => {
  const files = suiteFiles(PKG);
  const quick = readTimes(QUICK_TIMES_FILE);
  expect(Object.keys(quick).length, "the table knows most of the files; refresh it with scripts/shard-timings.ts --quick").toBeGreaterThan(files.length * 0.8);
  const changed = ["src/run/unattended.test.ts", "src/schedule/user-tick.test.ts", "src/gone.test.ts"];
  const shards = Array.from({ length: 7 }, (_, i) => plan(i + 1, 7, { files, changed, full: readTimes(), quick, hasSlow: () => true }));
  expect(shards.flatMap((s) => [...s.quick, ...s.whole]).sort()).toEqual([...files].sort());
  expect(shards.flatMap((s) => s.whole).sort()).toEqual(["src/run/unattended.test.ts", "src/schedule/user-tick.test.ts"]);
  for (const s of shards) expect(s.quick.length).toBeGreaterThan(0);
  // A changed file with nothing marked is the same either way, and costs none of the budget.
  expect(plan(1, 1, { files, changed, full: readTimes(), quick, hasSlow: () => false }).whole).toEqual([]);
});

test("where evals/ changed, the evals' files run too, whole, whatever they add", () => {
  const evals = testFiles(PKG).filter(isEval);
  expect(evals).toContain("evals/tasks/tasks.test.ts");
  const files = suiteFiles(PKG);
  const full = { "evals/tasks/tasks.test.ts": WHOLE_SECONDS * 4 };
  const shards = Array.from({ length: 7 }, (_, i) => plan(i + 1, 7, { files, changed: [], full, quick: {}, hasSlow: () => true, evals }));
  expect(shards.flatMap((s) => s.whole).sort()).toEqual(evals);
  expect(shards.flatMap((s) => [...s.quick, ...s.whole]).sort()).toEqual(testFiles(PKG));
});

test("the seconds of a quick run's files are read from its first `bun test` alone, not from the changed files it then ran whole", async () => {
  const { fileSeconds, firstRun } = await import("../scripts/shard-timings.ts");
  const log = [
    "2026-11-04T10:00:00.0000000Z ##[group]src/a.test.ts:",
    "2026-11-04T10:00:05.0000000Z  Ran 3 tests across 1 files. [5.00s]",
    "2026-11-04T10:00:06.0000000Z ##[group]src/b.test.ts:",
    "2026-11-04T10:01:06.0000000Z  Ran 9 tests across 1 files. [60.00s]",
  ].join("\n");
  expect(fileSeconds(firstRun(log))).toEqual({ "src/a.test.ts": 5 });
});
