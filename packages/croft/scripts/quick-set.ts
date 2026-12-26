// CI: one shard of the quick set, the run a pull request and a push to main get (.github/workflows/ci.yml, DESIGN.md D226). The full set is
// every test; the quick set is every test file once, without the tests marked slow:
//
//   [slow]  in the name of a test or of its describe: left to the full set (daily, by hand, before a release).
//   [kept]  in the name of a slow test that stays in the quick set all the same, also inside a describe marked [slow]. A few, listed in
//           tests/quick-set.test.ts: the ones that stand for the worst losses.
//
// The agent evals' tests (evals/) are in neither set: a push or pull request that changes evals/ adds them here, whole, with no limit
// (CROFT_EVALS).
//
// A test file the pull request itself changes runs whole, slow tests and all, as long as that adds little time (WHOLE_*). And a test that
// is not marked and takes more than LIMIT_SECONDS fails the run, so a new slow test is made fast or marked, not let in unnoticed. The files are
// dealt into shards by scripts/shard-files.ts over the seconds each takes in this set (tests/shard-times-quick.json).
//
//   bun scripts/quick-set.ts K N      runs shard K of N; CROFT_CHANGED_TESTS names the changed test files, relative to packages/croft,
//                                     and CROFT_EVALS=true says evals/ changed
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dealByTime, isEval, readTimes, suiteFiles, testFiles } from "./shard-files.ts";

/** What `bun test --test-name-pattern` takes for the quick set: a full name with no [slow], or one with [kept]. */
export const QUICK_PATTERN = "^(?!.*\\[slow\\])|\\[kept\\]";
/** The most a test without a mark may take. Twice the 8 s a test was marked from, for a busy runner. */
export const LIMIT_SECONDS = 15;
/** The most one changed file may add by running whole, and the most all of them together may, in seconds of the full table. */
export const WHOLE_FILE_SECONDS = 240;
export const WHOLE_SECONDS = 300;

export const QUICK_TIMES_FILE = resolve(import.meta.dir, "../tests/shard-times-quick.json");

/**
 * Of the changed test files that have slow tests: those that run whole, and those that would add too much and do not. Cheapest first,
 * so that as many as fit do. A file neither table knows (a new one) adds nothing that can be foreseen, and runs whole.
 */
export function wholeFiles(changed: string[], full: Record<string, number>, quick: Record<string, number>): { whole: string[]; over: string[] } {
  const added = (f: string) => Math.max(0, (full[f] ?? 0) - (quick[f] ?? 0));
  const whole: string[] = [];
  const over: string[] = [];
  let sum = 0;
  for (const f of [...changed].sort((a, b) => added(a) - added(b) || (a < b ? -1 : 1))) {
    if (added(f) > WHOLE_FILE_SECONDS || sum + added(f) > WHOLE_SECONDS) over.push(f);
    else {
      whole.push(f);
      sum += added(f);
    }
  }
  return { whole: whole.sort(), over: over.sort() };
}

/**
 * Shard `k` of `n`: the files that run without their slow tests, and those that run whole. `hasSlow` says whether a file marks any. The
 * evals' files, given only where evals/ changed, run whole whatever they add and take none of the changed files' budget.
 */
export function plan(k: number, n: number, o: { files: string[]; changed: string[]; full: Record<string, number>; quick: Record<string, number>; hasSlow: (file: string) => boolean; evals?: string[] }): { quick: string[]; whole: string[]; over: string[] } {
  const evals = o.evals ?? [];
  const chosen = wholeFiles(o.changed.filter((f) => o.files.includes(f) && o.hasSlow(f)), o.full, o.quick);
  const [whole, over] = [[...chosen.whole, ...evals], chosen.over];
  const weights = { ...o.quick, ...Object.fromEntries(whole.filter((f) => f in o.full).map((f) => [f, o.full[f]!])) };
  const mine = dealByTime([...o.files, ...evals], weights, n)[k - 1]!;
  return { quick: mine.filter((f) => !whole.includes(f)), whole: mine.filter((f) => whole.includes(f)), over };
}

/** The tests of a JUnit report (bun test --reporter=junit) that took more than LIMIT_SECONDS and carry no mark, in their name or a describe's. */
export function overLimit(report: string, limit = LIMIT_SECONDS): { file: string; name: string; seconds: number }[] {
  const attr = (tag: string, name: string) => tag.match(new RegExp(` ${name}="([^"]*)"`))?.[1] ?? "";
  return [...report.matchAll(/<testcase [^>]*>/g)]
    .map(([tag]) => ({ file: attr(tag, "file"), name: `${attr(tag, "classname")} ${attr(tag, "name")}`.trim(), seconds: Number(attr(tag, "time")) }))
    .filter((t) => t.seconds > limit && !isEval(t.file) && !/\[(slow|kept)\]/.test(t.name));
}

/** Runs `bun test` on `files` and gives its exit code and the unmarked tests that were too slow. */
function run(files: string[], args: string[], report: string, cwd: string): { code: number; slow: ReturnType<typeof overLimit> } {
  const paths = files.map((f) => `./${f}`);
  const proc = Bun.spawnSync([process.execPath, "test", "--timeout", "60000", ...args, "--reporter=junit", `--reporter-outfile=${report}`, ...paths], { cwd, stdio: ["inherit", "inherit", "inherit"] });
  // No report (the run died) is a failure whatever it exited with.
  try {
    return { code: proc.exitCode ?? 1, slow: overLimit(readFileSync(report, "utf8")) };
  } catch {
    return { code: proc.exitCode || 1, slow: [] };
  }
}

if (import.meta.main) {
  const [k, n] = [Number(process.argv[2]), Number(process.argv[3])];
  if (!Number.isInteger(k) || !Number.isInteger(n) || k < 1 || k > n) {
    console.error("usage: bun scripts/quick-set.ts K N   (K from 1 to N)");
    process.exit(2);
  }
  const pkg = resolve(import.meta.dir, "..");
  const changed = (process.env.CROFT_CHANGED_TESTS ?? "").split(/\s+/).filter(Boolean);
  const shard = plan(k, n, {
    files: suiteFiles(pkg), changed, full: readTimes(), quick: readTimes(QUICK_TIMES_FILE),
    evals: process.env.CROFT_EVALS === "true" ? testFiles(pkg).filter(isEval) : [],
    hasSlow: (f) => readFileSync(join(pkg, f), "utf8").includes("[slow]"),
  });
  if (shard.over.length > 0) console.log(`Changed, but too long to run whole here, so without their slow tests (the full run has them): ${shard.over.join(", ")}`);
  // Nothing chosen is a broken rule, not an empty run: `bun test` given no files runs them all.
  if (shard.quick.length + shard.whole.length === 0) {
    console.error(`quick-set: shard ${k}/${n} has no test file`);
    process.exit(1);
  }
  // Not a `croft-` name: CI fails a job that leaves one in the temp folder, and the tests' own are swept by that name.
  const dir = mkdtempSync(join(tmpdir(), "quick-set-"));
  const runs = [];
  if (shard.quick.length > 0) runs.push(run(shard.quick, ["--test-name-pattern", QUICK_PATTERN], join(dir, "quick.xml"), pkg));
  if (shard.whole.length > 0) {
    console.log(`Whole, for what changed: ${shard.whole.join(", ")}`);
    runs.push(run(shard.whole, [], join(dir, "whole.xml"), pkg));
  }
  rmSync(dir, { recursive: true, force: true });
  const slow = runs.flatMap((r) => r.slow);
  if (slow.length > 0) {
    console.error(`::error::${slow.length} test(s) took more than ${LIMIT_SECONDS} s and are not marked slow. Make each one faster, or put [slow] in its name or its describe's: it then runs in the full set (daily, by hand, before a release) and not on every pull request (DESIGN.md D226).`);
    for (const t of slow) console.error(`  ${t.seconds.toFixed(1)} s  ${t.file}: ${t.name}`);
  }
  process.exit(runs.find((r) => r.code !== 0)?.code ?? (slow.length > 0 ? 1 : 0));
}
