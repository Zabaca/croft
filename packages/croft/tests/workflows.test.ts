// What can publish to npm from this repository (DESIGN.md D135, D195). One workflow publishes, one package, and nothing else does: a
// release of @zabaca/croft is the `croft-v*` tag (and publish-npm.yml's manual run from a tag's ref). The DuckDB extension files are
// DuckDB's own, fetched from DuckDB's servers (D195), so no other package is published. This test reads the workflow files and the
// scripts they run, so adding a trigger that publishes, or a second workflow that does (by npm, Bun, pnpm, Yarn, a release tool, a
// publishing action or a script), fails here and has to be decided.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { BUN_TESTED } from "../src/cli/version.ts";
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

/** The names ci.yml's jobs have in a run of a push or a ready pull request: each matrix expanded as GitHub does (the product of its dimensions, less `exclude`, or just its `include` list) and `${{ matrix.x }}` filled in. */
function jobNames(jobs: Record<string, any>): string[] {
  const names: string[] = [];
  for (const job of Object.values<any>(jobs)) {
    const { include, exclude = [], ...dims } = job.strategy?.matrix ?? {};
    if (include && Object.keys(dims).length > 0) throw new Error("jobNames expands a matrix of dimensions or one of includes, not both");
    let combos: Record<string, unknown>[] = include ?? [{}];
    for (const [k, values] of Object.entries<unknown[]>(dims)) combos = combos.flatMap((c) => values.map((v) => ({ ...c, [k]: v })));
    combos = combos.filter((c) => !exclude.some((e: Record<string, unknown>) => Object.entries(e).every(([k, v]) => c[k] === v)));
    for (const c of combos) {
      const name = String(job.name).replace(/^\$\{\{ github\.event\.pull_request\.draft && '[^']*' \|\| '([^']*)' \}\}$/, "$1").replace(/\$\{\{\s*matrix\.(\w+)\s*\}\}/g, (_, k) => String(c[k]));
      if (name.includes("${{")) throw new Error(`jobNames cannot fill in "${name}"`);
      names.push(name);
    }
  }
  return names;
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
    expect(Object.keys(doc.jobs)).toEqual(["changes", "test", "smoke", "test-bun", "test-log", "test-lake-local", "test-lake-postgres", "test-two-machines", "alpine", "windows", "site", "complete"]);
    // ci.yml does not run on the release tag: the commit was tested by the push to main, and publish-npm.yml refuses without that run (D196).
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
    expect(log.needs).toBe("changes");
    expect(JSON.stringify(log)).toContain("fetch-extensions.ts");
    expect(JSON.stringify(log)).toContain("CROFT_EXTENSION_DIR");
  });

  // DESIGN.md D191: what a pull request waits for, and what waits for a push to main and the daily run.
  const onPullRequest = (job: any) => !/github\.event_name\s*!=\s*'pull_request'/.test(job.if ?? "");

  test("a pull request runs the suite once, on Linux x64 and the Bun floor, in 6 to 8 shards with the typecheck in one (D191)", () => {
    const { doc } = load("ci.yml");
    const job = doc.jobs.test;
    expect(job.strategy.matrix.os).toEqual(["ubuntu-24.04"]);
    expect(job.strategy.matrix.bun).toEqual(["1.3.14"]);
    expect(job.strategy.matrix.shard.length).toBeGreaterThanOrEqual(6);
    expect(job.strategy.matrix.shard.length).toBeLessThanOrEqual(8);
    expect(onPullRequest(job)).toBe(true);
    expect(job.steps.filter((st: any) => /bun run typecheck/.test(st.run ?? "")).length).toBe(1);
    // No macOS job (DESIGN.md D190): GitHub's hosted Mac runners were dropping jobs unstarted.
    for (const [name, j] of Object.entries<any>(doc.jobs)) expect(JSON.stringify([j["runs-on"], j.strategy?.matrix]), name).not.toMatch(/macos/i);
  });

  test("what Bun has changed between versions is also tested on the newest Bun croft is tested on, on a pull request too (D217)", () => {
    const { doc } = load("ci.yml");
    const job = doc.jobs["test-bun"];
    expect(onPullRequest(job)).toBe(true);
    expect(job.name).toContain(`bun ${BUN_TESTED} ·`);
    expect(job.steps.find((st: any) => /oven-sh\/setup-bun/.test(st.uses ?? "")).with["bun-version"]).toBe(BUN_TESTED);
    expect(job.steps.map((st: any) => st.run ?? "").join("\n")).toMatch(/bun test --timeout 60000 src\/testing src\/history\/lake-mark\.test\.ts src\/db\/lake-lease-keeper\.test\.ts src\/project\/source-hash\.test\.ts src\/project\/own-imports\.test\.ts src\/project\/code-hash-0\.6\.test\.ts$/m);
    // And random work across the two Buns croft is tested on.
    expect(job.steps.map((st: any) => st.run ?? "").join("\n")).toContain("bun scripts/random-edits.ts --bun");
  });

  test("the other platforms and Bun versions run the smoke and, on BUN_TESTED, the tests of D217; there is a daily run of what a push runs (D191, D206, D217)", () => {
    const { doc } = load("ci.yml");
    // The suite runs on Linux x64 and the Bun floor only (the maintainer's decision of 2026-11-04, D206): no job but `smoke` and the Alpine and
    // Windows smokes names another operating system, architecture or Bun version, but for `test-bun` (D217), which names BUN_TESTED.
    for (const [name, job] of Object.entries<any>(doc.jobs)) {
      if (["smoke", "alpine", "windows", "site"].includes(name)) continue;
      expect(JSON.stringify([job["runs-on"], job.strategy?.matrix, job.container, job.steps.map((st: any) => st.with?.["bun-version"])]), name).not.toMatch(/-arm|latest|windows|alpine/);
    }
    expect(doc.on.schedule, "a daily run").toHaveLength(1);
    expect(doc.on.schedule[0].cron).toMatch(/^\d+ \d+ \* \* \*$/);
    expect(doc.on.push.branches).toEqual(["main"]);
    expect(doc.concurrency.group, "a push to main and the daily run share main's ref and must not cancel each other").toContain("github.event_name");
    // The smoke covers exactly those three combinations, runs the script, and runs on a pull request.
    const smoke = doc.jobs.smoke;
    expect(onPullRequest(smoke)).toBe(true);
    expect(smoke.strategy.matrix.include).toEqual([{ os: "ubuntu-24.04", bun: "latest" }, { os: "ubuntu-24.04-arm", bun: "1.3.14" }, { os: "ubuntu-24.04-arm", bun: "latest" }]);
    expect(smoke["timeout-minutes"]).toBeLessThanOrEqual(15);
    expect(JSON.stringify(smoke)).toContain("bun scripts/smoke.ts");
    expect(JSON.stringify(smoke)).toContain("fetch-extensions.ts");
    // The Alpine and Windows smokes stay on every run.
    for (const name of ["alpine", "windows"]) expect(onPullRequest(doc.jobs[name]), name).toBe(true);
  });

  test("on a pull request the log run is the test files that touch the bookkeeping, chosen by script; elsewhere it is the whole suite (D191)", () => {
    const { doc } = load("ci.yml");
    const log = doc.jobs["test-log"];
    expect(onPullRequest(log)).toBe(true);
    const steps: { if?: string; run?: string }[] = log.steps.filter((st: any) => /--shard=/.test(st.run ?? ""));
    expect(steps.map((st) => st.if)).toEqual(["github.event_name == 'pull_request'", "github.event_name != 'pull_request'"]);
    expect(steps[0]!.run).toMatch(/files=\$\(bun scripts\/bookkeeping-tests\.ts\)\n/); // made first, so that a failing script stops the step
    expect(steps[0]!.run).toContain("$files");
    expect(steps[1]!.run).not.toContain("bookkeeping-tests");
    expect(JSON.stringify(log)).toContain('"CROFT_BOOKKEEPING":"log"');
  });

  test("the jobs of the suite run in shards: the matrix lists 1 to N, the name says which, and the test step runs that one of N (DESIGN.md §10)", () => {
    const { doc } = load("ci.yml");
    for (const name of ["test", "test-log", "test-lake-local", "test-lake-postgres"]) {
      const job = doc.jobs[name];
      const shards: number[] = job.strategy.matrix.shard;
      expect(shards.length, name).toBeGreaterThan(1);
      expect(shards, name).toEqual(shards.map((_, i) => i + 1));
      expect(job.strategy["fail-fast"], `${name}: one shard failing must not hide the other's result`).toBe(false);
      expect(job.name, name).toContain(`shard \${{ matrix.shard }}/${shards.length}`);
      const steps: { name?: string; run?: string; if?: string }[] = job.steps;
      // The pull request's run of the whole suite deals its files by the seconds each took (scripts/shard-files.ts, D196); the others are Bun's own `--shard`.
      const dealt = name === "test";
      const sharded = steps.filter((st) => (dealt ? /shard-files\.ts/ : /--shard=/).test(st.run ?? ""));
      // One step runs the shard; the log run has two, one for a pull request and one for the rest (above).
      expect(sharded.length, `${name}: one step runs the shard`).toBe(name === "test-log" ? 2 : 1);
      for (const st of sharded) {
        expect(st.run, name).toContain(dealt ? `shard-files.ts \${{ matrix.shard }} ${shards.length}` : `--shard=\${{ matrix.shard }}/${shards.length}`);
        expect(st.run, name).toContain("--timeout 60000");
      }
      // What does not depend on the shard (the typecheck, the run against an older DuckDB) is done once, by shard 1.
      for (const st of steps.filter((x) => !sharded.includes(x) && /\bbun (test|run typecheck)\b/.test(x.run ?? ""))) expect(st.if, `${name}: ${st.name}`).toBe("matrix.shard == 1");
    }
  });

  test("the pull request's shards list their files first, so that a failing script stops the step and does not leave `bun test` with no filter (D196)", () => {
    const run: string = load("ci.yml").doc.jobs.test.steps.find((st: any) => /shard-files\.ts/.test(st.run ?? "")).run;
    expect(run).toMatch(/^files=\$\(bun scripts\/shard-files\.ts \$\{\{ matrix\.shard \}\} 7\)\n/);
    expect(run).toMatch(/\n\s*bun test --timeout 60000 \$files\s*$/);
  });

  // DESIGN.md D223. GitHub runs 20 jobs at once for the whole organization, so a run holds its share: two jobs can run at the same time unless
  // one `needs` the other, and a matrix runs at most `max-parallel` of its jobs.
  const draftOnly = /^\$\{\{ github\.event\.pull_request\.draft && (\d+) \|\| (\d+) \}\}$/;
  const skippedOnDraft = (job: any) => String(job.if ?? "").includes("!github.event.pull_request.draft");
  const needsOf = (job: any): string[] => [job.needs ?? []].flat();
  const machines = (jobs: Record<string, any>, draft: boolean): number => {
    const names = Object.keys(jobs).filter((n) => !draft || !skippedOnDraft(jobs[n]));
    const before = (name: string): Set<string> => new Set(needsOf(jobs[name]).flatMap((n) => [n, ...before(n)]));
    const width = (name: string): number => {
      const { matrix, "max-parallel": max } = jobs[name].strategy ?? {};
      const { include, ...dims } = matrix ?? {};
      const size: number = include?.length ?? Object.values<unknown[]>(dims).reduce((n, values) => n * values.length, 1);
      if (max === undefined) return size;
      const byDraft = typeof max === "string" ? draftOnly.exec(max) : null;
      if (typeof max === "string" && !byDraft) throw new Error(`cannot read max-parallel of ${name}: ${max}`);
      return Math.min(size, byDraft ? Number(byDraft[draft ? 1 : 2]) : max);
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

  test("a run takes at most 8 machines at a time, a draft's too (D223)", () => {
    const { doc } = load("ci.yml");
    expect(machines(doc.jobs, false)).toBe(8);
    expect(machines(doc.jobs, true)).toBe(7);
    // The shards, with the typecheck, wait for nothing but the change detector: they are the first to report.
    expect(needsOf(doc.jobs.test)).toEqual(["changes"]);
  });

  test("every job still gates: one that waits its turn behind another runs when that one failed, and is skipped only as the rest are (D223)", () => {
    const { doc } = load("ci.yml");
    for (const [name, job] of Object.entries<any>(doc.jobs)) {
      // The last job runs whatever happened, and says so below.
      if (name === "complete" || needsOf(job).every((n) => n === "changes")) continue;
      expect(job.if, `${name} waits for ${needsOf(job)}`).toContain("!cancelled() && ");
    }
    for (const [name, job] of Object.entries<any>(doc.jobs)) {
      if (name === "changes" || name === "site" || name === "complete") continue;
      expect(job.if, name).toContain("needs.changes.outputs.croft == 'true'");
      expect(needsOf(job), name).toContain("changes");
    }
  });

  test("a draft pull request runs the shards with the typecheck and no more; marking it ready starts a run of all of it (D223)", () => {
    const { doc } = load("ci.yml");
    expect(doc.on.pull_request.types).toEqual(["opened", "synchronize", "reopened", "ready_for_review"]);
    for (const [name, job] of Object.entries<any>(doc.jobs)) {
      if (name === "complete") continue;
      if (name === "changes" || name === "test") expect(String(job.if ?? ""), name).not.toContain("draft");
      // `!github.event.pull_request.draft` is true on a push, a manual run and the daily run, which have no pull request.
      else expect(job.if, name).toMatch(/&& !github\.event\.pull_request\.draft( \}\})?$/);
    }
  });

  test("the last job, `all of CI`, needs every other job, always runs, and on a draft has another name (D223)", () => {
    const { doc } = load("ci.yml");
    const last = doc.jobs.complete;
    expect([...needsOf(last)].sort(), "a job left out of `needs` could fail with `all of CI` green").toEqual(Object.keys(doc.jobs).filter((n) => n !== "complete").sort());
    expect(last.if).toBe("${{ always() }}");
    expect(last.name).toBe("${{ github.event.pull_request.draft && 'draft, the shards only' || 'all of CI' }}");
    expect(Object.values<any>(doc.jobs).filter((j) => String(j.name).includes("all of CI"))).toHaveLength(1);
  });

  // The script of that job, run as the job runs it, on the results a run can end with.
  test.skipIf(!Bun.which("jq") && !process.env.CROFT_CI)("`all of CI` passes only where each job succeeded, or was skipped for what `changes` found (D223)", () => {
    const last = load("ci.yml").doc.jobs.complete;
    const script: string = last.steps[0].run;
    type Result = "success" | "failure" | "cancelled" | "skipped";
    const passes = (of: { rest?: Result; jobs?: Record<string, Result>; draft?: boolean; croft?: boolean | null }): boolean => {
      const needs = Object.fromEntries((last.needs as string[]).map((job) => [job, {
        result: of.jobs?.[job] ?? of.rest ?? "success",
        outputs: job === "changes" && of.croft !== null ? { croft: String(of.croft ?? true) } : {},
      }]));
      return Bun.spawnSync(["bash", "-e", "-c", script], { env: { PATH: process.env.PATH!, NEEDS: JSON.stringify(needs), DRAFT: String(of.draft ?? false) } }).exitCode === 0;
    };
    const siteOnly = { rest: "skipped", croft: false } as const;
    const draft = { rest: "skipped", draft: true } as const;
    expect(passes({}), "a full run").toBe(true);
    expect(passes({ jobs: { test: "failure" } })).toBe(false);
    expect(passes({ jobs: { "test-two-machines": "cancelled" } })).toBe(false);
    expect(passes({ jobs: { "test-lake-postgres": "skipped" } }), "one job skipped in a full run").toBe(false);
    expect(passes({ ...siteOnly, jobs: { changes: "success", site: "success" } }), "a change to the site alone").toBe(true);
    expect(passes({ ...siteOnly, jobs: { changes: "success", site: "failure" } })).toBe(false);
    expect(passes({ ...siteOnly, jobs: { changes: "success" } }), "the site's job skipped").toBe(false);
    expect(passes({ ...siteOnly, croft: null, jobs: { changes: "failure", site: "success" } }), "the change detector failed").toBe(false);
    expect(passes({ ...draft, jobs: { changes: "success", test: "success" } }), "a draft").toBe(true);
    expect(passes({ ...draft, jobs: { changes: "success", test: "failure" } })).toBe(false);
    expect(passes({ ...draft, jobs: { changes: "success" } }), "a draft's shards skipped").toBe(false);
  });

  test("a re-run of a draft's job has a group of its own, so that it cancels no full run (D223)", () => {
    expect(load("ci.yml").doc.concurrency.group).toEndWith("${{ github.event.pull_request.draft && github.run_attempt > 1 && '-draft-rerun' || '' }}");
  });

  test("the journeys run on a lake of each kind in jobs of their own, beside the others, each with its own timeout (DESIGN.md D146)", () => {
    const { doc } = load("ci.yml");
    for (const [job, kind] of [["test-lake-local", "local"], ["test-lake-postgres", "postgres"]] as const) {
      const j = doc.jobs[job];
      expect(needsOf(j), job).toContain("changes");
      expect(typeof j["timeout-minutes"], job).toBe("number");
      const text = JSON.stringify(j);
      expect(text, job).toContain(`"CROFT_E2E_LAKE":"${kind}"`);
      expect(text, job).toContain("tests/e2e");
      expect(text, job).toContain("fetch-extensions.ts");
      expect(text, job).toContain("check-mode-tools.ts");
    }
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

    test("it refuses unless ci.yml passed on a push to main at the tagged commit, before it packs, with a read-only token", () => {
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
    const run = (over: Partial<CiRun> = {}): CiRun => ({ id: 1, status: "completed", conclusion: "success", event: "push", head_branch: "main", head_sha: SHA, html_url: "https://github.com/Zabaca/croft/actions/runs/1", ...over });
    /** The jobs of a full run, named as ci.yml's are, each a success. */
    const FULL: CiJob[] = jobNames(load("ci.yml").doc.jobs).map((name) => ({ name, conclusion: "success" }));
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

    test("the gate lets a release through on a completed, successful push run to main at the tagged commit, every job a success", () => {
      expect(gate([run()]).state).toBe("pass");
      expect(gate([run({ conclusion: "failure", id: 2 }), run()]).state, "a re-run that passed").toBe("pass");
    });

    test("the gate stops a release when the run failed, was cancelled or does not exist, and waits while it runs", () => {
      expect(gate([run({ conclusion: "failure" })]).state).toBe("fail");
      expect(gate([run({ conclusion: "cancelled" })]).state).toBe("fail");
      expect(gate([run({ status: "in_progress", conclusion: null })]).state).toBe("wait");
      expect(gate([run({ status: "queued", conclusion: null })]).state).toBe("wait");
      expect(gate([]).state, "a push whose run GitHub has not made yet").toBe("wait");
      expect(gate([], {}, GRACE_SECONDS + 1).state, "no run, once it should exist").toBe("fail");
    });

    test("the gate refuses a run that ended success with croft's jobs skipped, and says how to get a full run at the commit", () => {
      // A docs-only commit B on top of a croft commit A whose own run failed: B's push run skips every croft job and ends success.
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
      refused(without((n) => n.includes("bookkeeping as a log")), "the log run (0 of 2)");
      refused(without((n) => n.includes("journeys on a local lake") && n.endsWith("4/4")), "the journeys on a local lake (3 of 4)");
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

    test("a manual run of ci.yml on main at the commit counts, as the way to get a full run; on another branch or commit it does not", () => {
      const manual = (over: Partial<CiRun> = {}) => run({ id: 2, event: "workflow_dispatch", ...over });
      expect(gate([run(), manual()], { 1: skipped(), 2: FULL }).state, "the push run skipped, the manual run full").toBe("pass");
      expect(gate([manual()]).state).toBe("pass");
      expect(gate([manual({ head_branch: "release-051" })], { 2: FULL }, GRACE_SECONDS + 1).state).toBe("fail");
      expect(gate([manual({ head_sha: "b".repeat(40) })], { 2: FULL }, GRACE_SECONDS + 1).state).toBe("fail");
      expect(gate([run(), manual({ status: "in_progress", conclusion: null })], { 1: skipped() }).state, "the manual run is still going").toBe("wait");
      expect(gate([manual({ conclusion: "failure" })]).state).toBe("fail");
    });

    test("the gate counts only a push or manual run on main at that commit: not a pull request, the daily run, a tag's run, another branch or another commit", () => {
      for (const other of [{ event: "pull_request" }, { event: "schedule" }, { head_branch: "croft-v0.5.1" }, { head_branch: "release-051" }, { head_sha: "b".repeat(40) }]) {
        expect(gate([run(other)], undefined, GRACE_SECONDS + 1).state, JSON.stringify(other)).toBe("fail");
      }
    });

    test("it waits long enough for main's push run, which takes about 40 minutes and may wait for machines first", () => {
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
