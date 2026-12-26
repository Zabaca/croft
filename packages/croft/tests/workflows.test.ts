// What can publish to npm from this repository (DESIGN.md D135, D195). One workflow publishes, one package, and nothing else does: a
// release of @zabaca/croft is the `croft-v*` tag (and publish-npm.yml's manual run from a tag's ref). The DuckDB extension files are
// DuckDB's own, fetched from DuckDB's servers (D195), so no other package is published. This test reads the workflow files and the
// scripts they run, so adding a trigger that publishes, or a second workflow that does (by npm, Bun, pnpm, Yarn, a release tool, a
// publishing action or a script), fails here and has to be decided.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { BUN_TESTED } from "../src/cli/version.ts";
import { testDir } from "../src/core/temp-testkit.ts";
import { GRACE_SECONDS, JOB_KINDS, judge, LIMIT_SECONDS, type CiJob, type CiRun } from "../scripts/release-gate.ts";

const REPO = resolve(import.meta.dir, "../../..");
const WORKFLOWS = join(REPO, ".github/workflows");
const withoutComments = (text: string) => text.replace(/^\s*#.*$/gm, "").replace(/\s#\s.*$/gm, "");
/** What publishes: a package manager or release tool told to publish, or an action that publishes. */
const PUBLISHES = /\b(?:npm|bun|bunx|pnpm|yarn|npx)\b[^\n]*\bpublish\b|\byarn\s+npm\s+publish\b|\blerna\s+publish\b|\bchangesets?\b|semantic-release|release-it|uses:\s*\S*(?:publish|release)\S*/i;
/** The same, as a script spells it: a command in a string or a spawned argument list. */
const SCRIPT_PUBLISHES = /\b(?:npm|bun|pnpm|yarn)\s+publish\b|["'`]publish["'`]/;
/** The scripts a workflow runs, by the paths it names, read from the repository. */
function scriptsOf(text: string): string[] {
  const out: string[] = [];
  for (const m of withoutComments(text).matchAll(/(?:packages\/[\w-]+\/)?scripts\/[\w./-]+\.(?:ts|sh|mjs|js)/g)) {
    for (const base of [REPO, join(REPO, "packages/croft")]) {
      const file = join(base, m[0]);
      if (existsSync(file)) out.push(withoutComments(readFileSync(file, "utf8")));
    }
  }
  return out;
}
const canPublish = (text: string) => PUBLISHES.test(withoutComments(text)) || scriptsOf(text).some((t) => SCRIPT_PUBLISHES.test(t));
const load = (file: string) => {
  const text = readFileSync(join(WORKFLOWS, file), "utf8");
  return { text, doc: Bun.YAML.parse(text) as { on: Record<string, any>; concurrency: { group: string }; jobs: Record<string, any> } };
};

/** What a run is, as ci.yml's `changes` says: the quick set, the quick set of a change to what differs by platform, or the full set. */
type Mode = "quick" | "platforms" | "full";
const WHEN = (output: string) => `needs.changes.outputs.${output} == 'true'`;
/** Whether a run of this kind has the job: ci.yml skips a job by `changes`'s `full` and `platforms`. */
const inRun = (job: any, mode: Mode) => {
  const cond = String(job.if ?? "");
  if (cond.includes(WHEN("full"))) return mode === "full";
  if (cond.includes(WHEN("platforms"))) return mode !== "quick";
  return true;
};
/** `${{ needs.changes.outputs.X == 'true' && A || B }}` for this kind of run; anything else as it is. */
const byMode = (value: unknown, mode: Mode): string =>
  String(value).replace(/\$\{\{ needs\.changes\.outputs\.(full|platforms) == 'true' && '?(.*?)'? \|\| '?(.*?)'? \}\}/g, (_, output, yes, no) => (mode === "full" || (output === "platforms" && mode === "platforms") ? yes : no));
/** A job's matrix in this kind of run: each dimension's product less `exclude`, or just its `include` list, which `changes` may choose. */
const combos = (job: any, mode: Mode): Record<string, unknown>[] => {
  const { include: listed, exclude = [], ...dims } = job.strategy?.matrix ?? {};
  const include: Record<string, unknown>[] | undefined = typeof listed === "string" ? JSON.parse(byMode(listed.replace(/^\$\{\{ fromJSON\((.*)\) \}\}$/, "$${{ $1 }}"), mode)) : listed;
  if (include && Object.keys(dims).length > 0) throw new Error("a matrix of dimensions or one of includes, not both");
  let out: Record<string, unknown>[] = include ?? [{}];
  for (const [k, values] of Object.entries<any>(dims)) out = out.flatMap((c) => (values as unknown[]).map((v) => ({ ...c, [k]: v })));
  return out.filter((c) => !exclude.some((e: Record<string, unknown>) => Object.entries(e).every(([k, v]) => c[k] === v)));
};
/** The names ci.yml's jobs have in a run of this kind, as GitHub expands them. */
function jobNames(jobs: Record<string, any>, mode: Mode): string[] {
  return Object.values<any>(jobs).filter((j) => inRun(j, mode)).flatMap((job) => combos(job, mode).map((c) => {
    const name = byMode(job.name, mode).replace(/\$\{\{\s*matrix\.(\w+)\s*\}\}/g, (_, k) => String(c[k]));
    if (name.includes("${{")) throw new Error(`jobNames cannot fill in "${name}"`);
    return name;
  }));
}

describe("which workflows can publish", () => {
  const files = readdirSync(WORKFLOWS).filter((f) => f.endsWith(".yml"));

  test("only publish-npm.yml can publish, by npm, Bun, pnpm, Yarn, a release tool, an action or a script", () => {
    expect(files.filter((f) => canPublish(load(f).text)).sort()).toEqual(["publish-npm.yml"]);
  });

  test("the detector sees each way of publishing it is meant to", () => {
    for (const run of ["npm publish --access public x.tgz", "bun publish", "pnpm publish --no-git-checks", "yarn npm publish", "npx changeset publish", "bunx semantic-release", "uses: JS-DevTools/npm-publish@v3"]) {
      expect(canPublish(`steps:\n  - ${run.startsWith("uses") ? run : `run: ${run}`}`), run).toBe(true);
    }
    expect(canPublish("steps:\n  - run: bun test\n  # npm publish is for the other file\n"), "a comment").toBe(false);
    expect(SCRIPT_PUBLISHES.test('spawnSync(npm, ["publish", "--access", "public"])'), "a spawned publish").toBe(true);
    expect(SCRIPT_PUBLISHES.test("// publishes nothing\nconst x = 1"), "a word").toBe(false);
  });

  test("every job of ci.yml, the log run of the suite (test-log) and the smoke included, publishes nothing, mints no token and holds no secret", () => {
    const { doc } = load("ci.yml");
    expect(Object.keys(doc.jobs)).toEqual(["changes", "test", "smoke", "test-bun", "test-log", "test-lake-postgres", "test-two-machines", "alpine", "windows", "site", "complete"]);
    // ci.yml does not run on the release tag: publish-npm.yml refuses without a full run on the tagged commit (D196, D226).
    expect(doc.on.push.tags).toEqual(["phase-*"]);
    for (const [name, job] of Object.entries<any>(doc.jobs)) {
      const text = JSON.stringify(job);
      expect(canPublish(`${name}:\n${JSON.stringify(job, null, 1)}`), name).toBe(false);
      expect(text, name).not.toMatch(/id-token|secrets\.|NPM_TOKEN|NODE_AUTH_TOKEN/);
      expect(job.permissions ?? {}, name).not.toHaveProperty("id-token");
      expect(job.environment, name).toBeUndefined();
    }
    // The log run sets CROFT_BOOKKEEPING and nothing that reaches a registry; it needs the extension files like the matrix does.
    const log = doc.jobs["test-log"];
    expect(log.needs).toContain("changes");
    expect(JSON.stringify(log)).toContain("fetch-extensions.ts");
    expect(JSON.stringify(log)).toContain("CROFT_EXTENSION_DIR");
  });

  // DESIGN.md D226: a pull request and a push to main run the quick set; the daily run, a manual run and so a release have the full one.
  const FULL_ONLY = ["test-bun", "test-log", "test-lake-postgres", "test-two-machines"];
  const needsOf = (job: any): string[] => [job.needs ?? []].flat();

  test("a pull request and a push to main run the quick set, and there is a daily and a manual run of the full one (D226)", () => {
    const { doc } = load("ci.yml");
    expect(Object.keys(doc.on).sort()).toEqual(["pull_request", "push", "schedule", "workflow_dispatch"]);
    expect(doc.on.push.branches).toEqual(["main"]);
    // No draft tier: a draft runs what a ready pull request runs, so marking it ready starts nothing again.
    expect(doc.on.pull_request).toBeNull();
    for (const [name, job] of Object.entries<any>(doc.jobs)) expect(JSON.stringify(job), name).not.toContain("draft");
    expect(doc.on.schedule, "a daily run").toHaveLength(1);
    expect(doc.on.schedule[0].cron).toMatch(/^\d+ \d+ \* \* \*$/);
    expect(doc.concurrency.group, "a push to main and the daily run share main's ref and must not cancel each other").toContain("github.event_name");
    expect(doc.concurrency.group, "a second run by hand must not cancel one a release waits for").toContain("github.event_name == 'workflow_dispatch' && format('-{0}', github.run_id)");
    expect(Object.keys(doc.jobs).filter((n) => !inRun(doc.jobs[n], "platforms"))).toEqual(FULL_ONLY);
    // No macOS job (DESIGN.md D190): GitHub's hosted Mac runners were dropping jobs unstarted.
    for (const [name, j] of Object.entries<any>(doc.jobs)) expect(JSON.stringify([j["runs-on"], j.strategy?.matrix]), name).not.toMatch(/macos/i);
  });

  test("the suite runs on Linux x64 and the Bun floor, in 6 to 8 shards with the typecheck in one: the quick set by one script, the full set whole (D191, D226)", () => {
    const { doc } = load("ci.yml");
    const job = doc.jobs.test;
    expect(job.strategy.matrix.os).toEqual(["ubuntu-24.04"]);
    expect(job.strategy.matrix.bun).toEqual(["1.3.14"]);
    const n: number = job.strategy.matrix.shard.length;
    expect(n).toBeGreaterThanOrEqual(6);
    expect(n).toBeLessThanOrEqual(8);
    expect(job.steps.filter((st: any) => /bun run typecheck/.test(st.run ?? "")).length).toBe(1);
    const [full, quick] = job.steps.filter((st: any) => /shard-files\.ts|quick-set\.ts/.test(st.run ?? ""));
    expect(full.if).toBe(WHEN("full"));
    // The files are listed first, so that a failing script stops the step and does not leave `bun test` with no filter (D196).
    expect(full.run).toMatch(new RegExp(`^files=\\$\\(bun scripts/shard-files\\.ts \\$\\{\\{ matrix\\.shard \\}\\} ${n}\\)\\n\\s*bun test --timeout 60000 \\$files\\s*$`));
    expect(quick.if).toBe("needs.changes.outputs.full != 'true'");
    expect(quick.run).toBe(`bun scripts/quick-set.ts \${{ matrix.shard }} ${n}`);
    expect(quick.env.CROFT_CHANGED_TESTS, "the changed files run whole").toBe("${{ needs.changes.outputs.changed }}");
    expect(quick.env.CROFT_EVALS, "the evals' tests run where evals/ changed").toBe("${{ needs.changes.outputs.evals }}");
    expect(job.name).toContain(`\${{ matrix.shard }}/${n}`);
    expect(job["timeout-minutes"], "a quick shard that hangs or has grown is ended").toBe(`\${{ ${WHEN("full")} && 45 || 15 }}`);
  });

  test("what Bun has changed between versions is also tested on the newest Bun croft is tested on, in the full set (D217, D226)", () => {
    const { doc } = load("ci.yml");
    const job = doc.jobs["test-bun"];
    expect(job.name).toContain(`bun ${BUN_TESTED} ·`);
    expect(job.steps.find((st: any) => /oven-sh\/setup-bun/.test(st.uses ?? "")).with["bun-version"]).toBe(BUN_TESTED);
    expect(job.steps.map((st: any) => st.run ?? "").join("\n")).toMatch(/bun test --timeout 60000 src\/testing src\/history\/lake-mark\.test\.ts src\/db\/lake-lease-keeper\.test\.ts src\/project\/source-hash\.test\.ts src\/project\/own-imports\.test\.ts src\/project\/code-hash-0\.6\.test\.ts$/m);
    // And random work across the two Buns croft is tested on.
    expect(job.steps.map((st: any) => st.run ?? "").join("\n")).toContain("bun scripts/random-edits.ts --bun");
  });

  test("the other platforms get the smoke alone: in the full set, and on a change to what differs by platform (D191, D206, D226)", () => {
    const { doc } = load("ci.yml");
    // The suite runs on Linux x64 and the Bun floor only (the maintainer's decision of 2026-11-04, D206): no job but `smoke` and the Alpine and
    // Windows smokes names another operating system, architecture or Bun version, but for `test-bun` (D217), which names BUN_TESTED.
    for (const [name, job] of Object.entries<any>(doc.jobs)) {
      if (["smoke", "alpine", "windows", "site"].includes(name)) continue;
      expect(JSON.stringify([job["runs-on"], job.strategy?.matrix, job.container, job.steps.map((st: any) => st.with?.["bun-version"])]), name).not.toMatch(/-arm|latest|windows|alpine/);
    }
    const smoke = doc.jobs.smoke;
    expect(combos(smoke, "quick"), "the quick set has one smoke, on the other Bun").toEqual([{ os: "ubuntu-24.04", bun: "latest" }]);
    for (const mode of ["platforms", "full"] as const) expect(combos(smoke, mode)).toEqual([{ os: "ubuntu-24.04", bun: "latest" }, { os: "ubuntu-24.04-arm", bun: "1.3.14" }, { os: "ubuntu-24.04-arm", bun: "latest" }]);
    expect(smoke["timeout-minutes"]).toBeLessThanOrEqual(15);
    expect(JSON.stringify(smoke)).toContain("bun scripts/smoke.ts");
    expect(JSON.stringify(smoke)).toContain("fetch-extensions.ts");
    for (const name of ["alpine", "windows"]) expect([inRun(doc.jobs[name], "quick"), inRun(doc.jobs[name], "platforms")], name).toEqual([false, true]);
  });

  test("the log run is the bookkeeping's tests with the bookkeeping as a log, in the full set (D132, D227)", () => {
    const { doc } = load("ci.yml");
    const log = doc.jobs["test-log"];
    const steps: { run?: string }[] = log.steps.filter((st: any) => /\bbun test\b/.test(st.run ?? ""));
    // The files are listed first, so that a failing script stops the step and does not leave `bun test` with no filter (D196).
    expect(steps.map((st) => st.run)).toEqual(["files=$(bun scripts/bookkeeping-tests.ts)\nbun test --timeout 60000 $files\n"]);
    expect(JSON.stringify(log)).toContain('"CROFT_BOOKKEEPING":"log"');
  });

  test("the jobs of the suite run in shards: the matrix lists 1 to N, the name says which, and the test step runs that one of N (DESIGN.md §10)", () => {
    const { doc } = load("ci.yml");
    for (const name of ["test", "test-lake-postgres"]) {
      const job = doc.jobs[name];
      const shards: number[] = job.strategy.matrix.shard;
      expect(shards.length, name).toBeGreaterThan(1);
      expect(shards, name).toEqual(shards.map((_, i) => i + 1));
      expect(job.strategy["fail-fast"], `${name}: one shard failing must not hide the other's result`).toBe(false);
      expect(job.name, name).toContain(`\${{ matrix.shard }}/${shards.length}`);
      const steps: { name?: string; run?: string; if?: string }[] = job.steps;
      // The runs of the whole suite deal their files by the seconds each took (scripts/shard-files.ts and quick-set.ts, D196); the journeys are Bun's own `--shard`.
      const dealt = name === "test";
      const sharded = steps.filter((st) => (dealt ? /shard-files\.ts|quick-set\.ts/ : /--shard=/).test(st.run ?? ""));
      // One step runs the shard; the suite has two, one for the quick set and one for the full.
      expect(sharded.length, `${name}: one step runs the shard`).toBe(dealt ? 2 : 1);
      for (const st of sharded) {
        expect(st.run, name).toContain(dealt ? `.ts \${{ matrix.shard }} ${shards.length}` : `--shard=\${{ matrix.shard }}/${shards.length}`);
        if (!dealt) expect(st.run, name).toContain("--timeout 60000");
      }
      // What does not depend on the shard (the typecheck, the run against an older DuckDB) is done once, by shard 1.
      for (const st of steps.filter((x) => !sharded.includes(x) && /\bbun (test|run typecheck)\b/.test(x.run ?? ""))) expect(st.if, `${name}: ${st.name}`).toBe("matrix.shard == 1");
    }
  });

  // DESIGN.md D223. GitHub runs 20 jobs at once for the whole organization, so a run holds its share: two jobs can run at the same time unless
  // one `needs` the other, and a matrix runs at most `max-parallel` of its jobs.
  const machines = (jobs: Record<string, any>, mode: Mode): number => {
    const names = Object.keys(jobs).filter((n) => inRun(jobs[n], mode));
    const before = (name: string): Set<string> => new Set(needsOf(jobs[name]).flatMap((n) => [n, ...before(n)]));
    const width = (name: string): number => {
      const max = jobs[name].strategy?.["max-parallel"];
      const size = combos(jobs[name], mode).length;
      return max === undefined ? size : Math.min(size, Number(byMode(max, mode)));
    };
    // The widest set of jobs in which none waits for another.
    let widest = 0;
    const pick = (from: number, chosen: string[], sum: number) => {
      widest = Math.max(widest, sum);
      for (let i = from; i < names.length; i++) {
        const name = names[i]!;
        if (chosen.every((c) => !before(c).has(name) && !before(name).has(c))) pick(i + 1, [...chosen, name], sum + width(name));
      }
    };
    pick(0, [], 0);
    return widest;
  };

  test("a run takes at most 8 machines at a time, of either set (D223)", () => {
    const { doc } = load("ci.yml");
    for (const mode of ["quick", "platforms", "full"] as const) expect(machines(doc.jobs, mode), mode).toBe(8);
    // The shards, with the typecheck, wait for nothing but the change detector: they are the first to report.
    expect(needsOf(doc.jobs.test)).toEqual(["changes"]);
  });

  test("every job still gates: one that waits its turn behind another runs when that one failed, and is skipped only as the rest are (D223)", () => {
    const { doc } = load("ci.yml");
    for (const [name, job] of Object.entries<any>(doc.jobs)) {
      // The last job runs whatever happened, and says so below.
      if (name === "complete" || needsOf(job).every((n) => n === "changes")) continue;
      expect(job.if, `${name} waits for ${needsOf(job)}`).toContain("!cancelled()");
    }
    for (const [name, job] of Object.entries<any>(doc.jobs)) {
      if (name === "changes" || name === "site" || name === "complete") continue;
      expect(job.if, name).toContain("needs.changes.outputs.croft == 'true'");
      expect(needsOf(job), name).toContain("changes");
    }
  });

  test("the last job, `all of CI`, needs every other job and always runs (D223)", () => {
    const { doc } = load("ci.yml");
    const last = doc.jobs.complete;
    expect([...needsOf(last)].sort(), "a job left out of `needs` could fail with `all of CI` green").toEqual(Object.keys(doc.jobs).filter((n) => n !== "complete").sort());
    expect(last.if).toBe("${{ always() }}");
    expect(last.name).toBe("all of CI");
  });

  // The script of that job, run as the job runs it, on the results a run can end with.
  test.skipIf(!Bun.which("jq") && !process.env.CROFT_CI)("`all of CI` passes only where each job succeeded, or was skipped for what `changes` found (D223, D226)", () => {
    const { doc } = load("ci.yml");
    const last = doc.jobs.complete;
    const script: string = last.steps[0].run;
    type Result = "success" | "failure" | "cancelled" | "skipped";
    const passes = (mode: Mode, of: { jobs?: Record<string, Result>; croft?: boolean | null } = {}): boolean => {
      const croft = of.croft ?? true;
      const outputs = of.croft === null ? {} : { croft: String(croft), full: String(mode === "full"), platforms: String(mode !== "quick") };
      const ran = (job: string) => job === "changes" || (inRun(doc.jobs[job], mode) && (croft || job === "site"));
      const needs = Object.fromEntries((last.needs as string[]).map((job) => [job, { result: of.jobs?.[job] ?? (ran(job) ? "success" : "skipped"), outputs: job === "changes" ? outputs : {} }]));
      return Bun.spawnSync(["bash", "-e", "-c", script], { env: { PATH: process.env.PATH!, NEEDS: JSON.stringify(needs) } }).exitCode === 0;
    };
    for (const mode of ["quick", "platforms", "full"] as const) {
      expect(passes(mode), mode).toBe(true);
      expect(passes(mode, { jobs: { test: "failure" } }), mode).toBe(false);
      expect(passes(mode, { jobs: { test: "skipped" } }), mode).toBe(false);
      expect(passes(mode, { jobs: { smoke: "cancelled" } }), mode).toBe(false);
    }
    expect(passes("full", { jobs: { "test-two-machines": "cancelled" } })).toBe(false);
    for (const job of FULL_ONLY) expect(passes("full", { jobs: { [job]: "skipped" } }), `${job} skipped in a full run`).toBe(false);
    expect(passes("platforms", { jobs: { alpine: "skipped" } }), "a platform smoke skipped though asked for").toBe(false);
    expect(passes("quick", { croft: false }), "a change to the site alone").toBe(true);
    expect(passes("quick", { croft: false, jobs: { site: "failure" } })).toBe(false);
    expect(passes("quick", { croft: false, jobs: { site: "skipped" } }), "the site's job skipped").toBe(false);
    expect(passes("quick", { croft: null, jobs: { changes: "failure", test: "skipped" } }), "the change detector failed").toBe(false);
  });

  test("a red daily run says so in an issue: a step of the last job, since the gate refuses a run with a skipped job (D226)", () => {
    const { complete } = load("ci.yml").doc.jobs;
    const step = complete.steps.at(-1);
    expect(step.if).toBe("failure() && github.event_name == 'schedule'");
    expect(complete.permissions).toEqual({ issues: "write" });
    const root = realpathSync(testDir("ci-red-day"));
    const said = (open: string) => {
      // "down": the list cannot be read, and gh prints the error's body on stdout too.
      const list = open === "down" ? `echo '{"message":"x"}'; exit 1` : `echo "${open}"; exit 0`;
      writeFileSync(join(root, "gh"), `#!/bin/sh\n[ "$2" = list ] && { ${list}; }\necho "$2 $3" >> "$SAID"\n`, { mode: 0o755 });
      const file = join(root, `said-${open}`);
      const r = Bun.spawnSync(["bash", "-e", "-c", step.run], { env: { PATH: `${root}:${process.env.PATH}`, SAID: file, TITLE: "t", BODY: "b" } });
      expect(r.exitCode, r.stderr.toString()).toBe(0);
      return readFileSync(file, "utf8").trim();
    };
    expect(said(""), "none open").toBe("create --title");
    expect(said("7"), "one open already").toBe("comment 7");
    expect(said("down"), "the list cannot be read: better a second issue than none").toBe("create --title");
  }, 60_000);

  // The script of `what changed`, run on a repository of two commits.
  test("`what changed` says which set a run is, whether the platforms' smokes are worth it, and which test files a pull request changed (D226)", () => {
    const step = load("ci.yml").doc.jobs.changes.steps.find((st: any) => st.id === "diff");
    const root = realpathSync(testDir("ci-changes"));
    try {
      const git = (...args: string[]) => {
        const r = Bun.spawnSync(["git", "-c", "user.email=ci@example.com", "-c", "user.name=ci", ...args], { cwd: root });
        expect(r.exitCode, r.stderr.toString()).toBe(0);
        return r.stdout.toString().trim();
      };
      const commit = (files: Record<string, string>) => {
        for (const [f, text] of Object.entries(files)) {
          mkdirSync(join(root, f, ".."), { recursive: true });
          writeFileSync(join(root, f), text);
        }
        git("add", "-A");
        git("commit", "-qm", "c", "--allow-empty");
        return git("rev-parse", "HEAD");
      };
      git("init", "-q");
      const base = commit({ "README.md": "a", "packages/croft/src/a.ts": "1" });
      /** The step's outputs for a change on top of `base`; `passed` is what the fake `gh` says of earlier full runs. */
      const outputs = (event: string, files: Record<string, string>, passed = "0") => {
        git("reset", "-q", "--hard", base);
        const head = commit(files);
        const bin = join(root, ".bin");
        mkdirSync(bin, { recursive: true });
        writeFileSync(join(bin, "gh"), `#!/bin/sh\n[ "${passed}" = down ] && { echo '{"message":"Bad credentials","status":"401"}'; exit 1; }\necho ${passed}\n`, { mode: 0o755 });
        const out = join(root, ".out");
        writeFileSync(out, "");
        const r = Bun.spawnSync(["bash", "-e", "-c", step.run], { cwd: root, env: {
          PATH: `${bin}:${process.env.PATH}`, HOME: root, GITHUB_OUTPUT: out, GITHUB_SHA: head, GITHUB_REPOSITORY: "o/r",
          EVENT: event, REF_TYPE: "branch", BEFORE: event === "push" ? base : "", BASE: event === "pull_request" ? base : "",
        } });
        expect(r.exitCode, r.stdout.toString() + r.stderr.toString()).toBe(0);
        return Object.fromEntries(readFileSync(out, "utf8").trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
      };
      const plain = { "packages/croft/src/a.ts": "2" };
      expect(outputs("pull_request", plain)).toEqual({ croft: "true", full: "false", platforms: "false", evals: "false", changed: "" });
      expect(outputs("push", plain)).toEqual({ croft: "true", full: "false", platforms: "false", evals: "false", changed: "" });
      for (const event of ["pull_request", "push"]) expect(outputs(event, { "packages/croft/evals/tasks/shop.ts": "x" }), event).toMatchObject({ croft: "true", evals: "true" });
      expect(outputs("pull_request", { "docs/x.md": "x", "packages/site/p": "x" })).toMatchObject({ croft: "false", full: "false" });
      expect(outputs("pull_request", { "packages/croft/src/a.test.ts": "t", "packages/croft/tests/e2e/j.test.ts": "t" }).changed).toBe("src/a.test.ts tests/e2e/j.test.ts");
      expect(outputs("push", { "packages/croft/src/a.test.ts": "t" }).changed, "only a pull request runs its files whole").toBe("");
      expect(outputs("pull_request", { "bun.lock": "x" }).platforms).toBe("true");
      expect(outputs("pull_request", { "packages/croft/src/db/extension-pins.ts": "x" }).platforms).toBe("true");
      expect(outputs("pull_request", { "packages/croft/src/a.ts": "if (process.platform === 'linux') {}" }).platforms).toBe("true");
      expect(outputs("pull_request", { "packages/croft/src/a.test.ts": "process.platform" }).platforms, "a test that asks is no change to croft").toBe("false");
      expect(outputs("schedule", {})).toMatchObject({ croft: "true", full: "true", platforms: "true", evals: "false" });
      expect(outputs("schedule", {}, "1"), "a full run has passed on this commit").toMatchObject({ croft: "false", full: "false" });
      expect(outputs("schedule", {}, "down"), "no answer is no reason to skip").toMatchObject({ croft: "true", full: "true" });
      expect(outputs("workflow_dispatch", {}, "1"), "a manual run is always the full set").toMatchObject({ croft: "true", full: "true", platforms: "true" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("the journeys run on a Postgres lake in a job of its own, beside the others, with its own timeout (DESIGN.md D146, D227)", () => {
    const { doc } = load("ci.yml");
    const j = doc.jobs["test-lake-postgres"];
    expect(needsOf(j)).toContain("changes");
    expect(typeof j["timeout-minutes"]).toBe("number");
    const text = JSON.stringify(j);
    expect(text).toContain('"CROFT_E2E_LAKE":"postgres"');
    expect(text).toContain("tests/e2e");
    expect(text).toContain("fetch-extensions.ts");
    expect(text).toContain("check-mode-tools.ts");
    // The DuckDB 1.5 read of a lake (acceptance 11) is run in the Postgres job, with the older DuckDB fetched there.
    expect(JSON.stringify(doc.jobs["test-lake-postgres"])).toContain("fetch-old-duckdb.ts");
    expect(JSON.stringify(doc.jobs["test-lake-postgres"])).toContain("CROFT_TEST_OLD_DUCKDB");
  });

  test("no workflow but publish-npm.yml can mint an OIDC token, which is what trusted publishing publishes with", () => {
    const withToken = files.filter((f) => /id-token:\s*write/.test(withoutComments(load(f).text)));
    expect(withToken.sort()).toEqual(["publish-npm.yml"]);
  });

  test("@zabaca/croft's release path is the croft-v* tag, and a manual run from a tag's ref; a branch publishes nothing", () => {
    const { doc } = load("publish-npm.yml");
    expect(Object.keys(doc.on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect(doc.on.push).toEqual({ tags: ["croft-v*"] });
    expect(Object.keys(doc.jobs)).toEqual(["pack", "publish"]);
    // The check that a tag names package.json's version cannot protect a branch, so a manual run from one is skipped whole.
    expect(doc.jobs.pack.if).toBe("github.ref_type == 'tag'");
    expect(doc.jobs.publish.if).toContain("github.ref_type == 'tag'");
    expect(doc.jobs.publish.needs).toBe("pack");
  });

  // DESIGN.md D196: a release publishes what main already tested, and refuses without proof that it did.
  describe("a release publishes what main's CI tested", () => {
    const steps = (): { name?: string; run?: string; env?: Record<string, string>; if?: string; uses?: string }[] => load("publish-npm.yml").doc.jobs.pack.steps;
    const at = (re: RegExp) => steps().findIndex((st) => re.test(`${st.name ?? ""} ${st.run ?? ""} ${st.uses ?? ""}`));

    test("the pack job does not run the suite again: no test run, no extension files, no Postgres", () => {
      const { doc, text } = load("publish-npm.yml");
      for (const st of doc.jobs.pack.steps) expect(st.run ?? "", st.name).not.toMatch(/\bbun test\b|fetch-extensions|check-mode-tools|postgresql/);
      expect(withoutComments(text)).not.toMatch(/CROFT_CI|croft-extensions/);
      // So its time is a typecheck, a pack and the wait for main's CI (scripts/release-gate.ts), and no suite of its own.
      expect(doc.jobs.pack["timeout-minutes"]).toBeLessThanOrEqual(105);
    });

    test("it refuses unless ci.yml's full set passed on main at the tagged commit, before it packs, with a read-only token", () => {
      const { doc } = load("publish-npm.yml");
      const gate = at(/release-gate\.ts/);
      expect(gate, "a step runs scripts/release-gate.ts").toBeGreaterThan(-1);
      expect(gate, "after the tag and the already-published checks").toBeGreaterThan(at(/already on npm\?/));
      expect(gate, "before the pack").toBeLessThan(at(/npm pack/));
      expect(gate, "before the artifact is uploaded").toBeLessThan(at(/upload-artifact/));
      const st = steps()[gate]!;
      expect(st.env?.GH_TOKEN, "the job's own token").toBe("${{ github.token }}");
      expect(st.if, "skipped only for a version already on npm, which publishes nothing").toBe("steps.state.outputs.publish == 'yes'");
      expect(doc.jobs.pack.permissions).toEqual({ contents: "read", actions: "read" });
      // The publish job holds the OIDC token and no more.
      expect(doc.jobs.publish.permissions).toEqual({ contents: "read", "id-token": "write" });
    });

    test("the typecheck, the tag-equals-version check, the tarball checks, the manifest refusal and the OIDC publish stay", () => {
      const { text } = load("publish-npm.yml");
      expect(at(/bun run typecheck/)).toBeGreaterThan(-1);
      expect(text).toContain('"${GITHUB_REF_NAME}" != "croft-v${VERSION}"');
      expect(text).toContain("the tarball holds test files");
      expect(text).toContain("auto-corrected|was invalid and removed");
      expect(text).toContain("npm publish --access public --loglevel verbose");
    });

    const SHA = "a".repeat(40);
    const run = (over: Partial<CiRun> = {}): CiRun => ({ id: 1, status: "completed", conclusion: "success", event: "workflow_dispatch", head_branch: "main", head_sha: SHA, html_url: "https://github.com/Zabaca/croft/actions/runs/1", ...over });
    /** The jobs of a full run, named as ci.yml's are, each a success. */
    const FULL: CiJob[] = jobNames(load("ci.yml").doc.jobs, "full").map((name) => ({ name, conclusion: "success" }));
    /** The jobs of a quick run that asked for every smoke, the most a push or a pull request can have. */
    const QUICK: CiJob[] = jobNames(load("ci.yml").doc.jobs, "platforms").map((name) => ({ name, conclusion: "success" }));
    const isCroft = (name: string) => JOB_KINDS.some((k) => k.name.test(name));
    const skipped = (): CiJob[] => FULL.map((j) => (isCroft(j.name) ? { ...j, conclusion: "skipped" } : j));
    const gate = (runs: CiRun[], jobs: Record<number, CiJob[]> = { 1: FULL, 2: FULL }, waited = 0) => judge(runs, jobs, SHA, waited);

    test("ci.yml's jobs, matrices expanded, are exactly the kinds of croft job the gate requires, each counted, so a full run is one the gate can recognize", () => {
      const croft = FULL.map((j) => j.name).filter((n) => !["what changed", "site", "all of CI"].includes(n));
      for (const kind of JOB_KINDS) expect(croft.filter((n) => kind.name.test(n)).length, kind.label).toBe(kind.count);
      // And every job is one kind: a name no kind matches, or two kinds match, would be a job the gate counts wrong.
      for (const n of croft) expect(JOB_KINDS.filter((k) => k.name.test(n)).map((k) => k.label), n).toHaveLength(1);
      expect(FULL.length, "the croft jobs, the change detector, the site and the last job").toBe(croft.length + 3);
    });

    test("the gate lets a release through on a completed, successful full run on main at the tagged commit, every job a success", () => {
      expect(gate([run()]).state).toBe("pass");
      expect(gate([run({ conclusion: "failure", id: 2 }), run()]).state, "a re-run that passed").toBe("pass");
    });

    test("the gate stops a release when the run failed, was cancelled or does not exist, and waits while it runs", () => {
      expect(gate([run({ conclusion: "failure" })]).state).toBe("fail");
      expect(gate([run({ conclusion: "cancelled" })]).state).toBe("fail");
      expect(gate([run({ status: "in_progress", conclusion: null })]).state).toBe("wait");
      expect(gate([run({ status: "queued", conclusion: null })]).state).toBe("wait");
      expect(gate([]).state, "a run GitHub does not list yet").toBe("wait");
      expect(gate([], {}, GRACE_SECONDS + 1).state, "no run, once it should exist").toBe("fail");
    });

    test("the gate refuses a run that ended success with croft's jobs skipped, and says how to get a full run at the commit", () => {
      // The daily run that found a full run had passed skips every croft job and ends success.
      const v = gate([run()], { 1: skipped() });
      expect(v.state).toBe("fail");
      expect(v.why).toContain("did not run croft's whole suite");
      expect(v.why).toContain("gh workflow run ci.yml --ref main");
      expect(v.why).toContain(SHA);
      // One skipped or failed job among the rest is refused as well, and so is a run missing a kind of job.
      expect(gate([run()], { 1: FULL.map((j, i) => (i === 0 ? { ...j, conclusion: "skipped" } : j)) }).state).toBe("fail");
      expect(gate([run()], { 1: FULL.filter((j) => j.name !== "alpine smoke") }).state).toBe("fail");
      expect(gate([run()], {}).state, "a run whose jobs are not known").toBe("fail");
    });

    // The gate used to look for a word in a job's name ("shard", "smoke"), and the log, lake, Alpine and Windows jobs carry those words
    // too: a deleted or renamed suite job went unnoticed as long as another job said "shard". Each kind is its own name and its own count (D202).
    test("the gate refuses a run missing, short of or renamed in any one kind of croft job, though other jobs carry the same words", () => {
      const without = (drop: (name: string) => boolean) => FULL.filter((j) => !drop(j.name));
      const refused = (jobs: CiJob[], kind: string) => {
        const v = gate([run()], { 1: jobs });
        expect(v.state, kind).toBe("fail");
        expect(v.why, kind).toContain(kind);
      };
      const suite = (n: string) => /^ubuntu-24\.04 · bun 1\.3\.14 · shard \d+\/7$/.test(n);
      refused(without(suite), "the suite's shards (0 of 7)");
      refused(without((n) => n === "ubuntu-24.04 · bun 1.3.14 · shard 7/7"), "the suite's shards (6 of 7)");
      refused(without((n) => n.includes("bookkeeping as a log")), "the log run (0 of 1)");
      refused(without((n) => n.includes("journeys on a Postgres lake")), "the journeys on a Postgres lake (0 of 5)");
      refused(without((n) => n.endsWith("· smoke")), "the platform smokes (0 of 3)");
      refused(without((n) => n === "alpine smoke"), "the Alpine smoke (0 of 1)");
      refused(without((n) => n === "windows smoke"), "the Windows smoke (0 of 1)");
      refused(FULL.map((j) => (j.name === "windows smoke" ? { ...j, name: "windows check" } : j)), "the Windows smoke (0 of 1)");
      refused(FULL.map((j) => (j.name === "ubuntu-24.04 · bun 1.3.14 · shard 7/7" ? { ...j, name: "tests" } : j)), "the suite's shards (6 of 7)");
      refused([...FULL, { name: "ubuntu-24.04 · bun 1.3.14 · shard 8/7", conclusion: "success" }], "the suite's shards (8 of 7)");
      // A job of a kind the gate does not know about is a success like the rest, and is let through: only the kinds it names are required.
      expect(gate([run()], { 1: [...FULL, { name: "lint", conclusion: "success" }] }).state).toBe("pass");
    });

    test("the daily run and a manual run of ci.yml on main at the commit count; on another branch or commit they do not", () => {
      for (const event of ["schedule", "workflow_dispatch"]) {
        expect(gate([run({ event })]).state, event).toBe("pass");
        expect(gate([run({ event, head_branch: "release-051" })], undefined, GRACE_SECONDS + 1).state, event).toBe("fail");
        expect(gate([run({ event, head_branch: "croft-v0.5.1" })], undefined, GRACE_SECONDS + 1).state, event).toBe("fail");
        expect(gate([run({ event, head_sha: "b".repeat(40) })], undefined, GRACE_SECONDS + 1).state, event).toBe("fail");
      }
      const daily = run({ id: 1, event: "schedule" });
      expect(gate([daily, run({ id: 2 })], { 1: skipped(), 2: FULL }).state, "a daily run that skipped, and a manual one that did not").toBe("pass");
      expect(gate([daily, run({ id: 2, status: "in_progress", conclusion: null })], { 1: skipped() }).state, "the manual run is still going").toBe("wait");
      expect(gate([run({ conclusion: "failure" })]).state).toBe("fail");
    });

    // The part that must not be weakened (D226): a quick run leaves tests out, so no quick run releases anything.
    test("the gate never accepts a quick run: not by its event, and not by its jobs", () => {
      for (const event of ["push", "pull_request"]) {
        const v = gate([run({ event })], { 1: FULL }, GRACE_SECONDS + 1);
        expect(v.state, `${event}, even with every job of a full run`).toBe("fail");
        expect(v.why).toContain("gh workflow run ci.yml --ref main");
      }
      // And the jobs of a quick run are not those of a full one, under an event that counts.
      const v = gate([run()], { 1: QUICK });
      expect(v.state).toBe("fail");
      expect(v.why).toContain("the suite's shards (0 of 7)");
      expect(QUICK.filter((j) => JOB_KINDS[0]!.name.test(j.name))).toEqual([]);
      expect(gate([run({ event: "push", status: "in_progress", conclusion: null })], {}, GRACE_SECONDS + 1).state, "a push's run is not waited for").toBe("fail");
    });

    test("it waits long enough for a full run, which takes about 40 minutes and may wait for machines first", () => {
      expect(LIMIT_SECONDS).toBeGreaterThanOrEqual(90 * 60);
      expect(load("publish-npm.yml").doc.jobs.pack["timeout-minutes"], "the job outlasts the wait").toBeGreaterThan(LIMIT_SECONDS / 60 + 5);
    });
  });

  test("the workflow carries no npm token: it publishes by trusted publishing only", () => {
    const text = load("publish-npm.yml").text;
    expect(text).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|_authToken|secrets\./);
    expect(text).toContain("id-token: write");
  });

  test("no workflow publishes the extension files: they are DuckDB's, fetched from DuckDB's servers (D195)", () => {
    expect(files).not.toContain("publish-addons.yml");
    for (const f of files) expect(load(f).text, f).not.toMatch(/croft-addon|croft-ext-|npm-addons/);
  });
});
