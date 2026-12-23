// `croft run --unattended` (DESIGN.md §8 "Unattended runs", D213): a run nobody watches, on a machine that may start
// empty. run.ts gives it the run; this file gives the run its end. The one place that decides whether the run was good:
//
//   good      exit 0, which includes an allowed source failure (SOURCE_FAILED), and no confirmation waiting. Then the
//             after command (croft.json "after", or the job's own) runs, with no lock held: the run has closed the
//             warehouse. One that fails makes the run not good; the data stays and nothing is retried.
//   then      one post to the webhook at most: the alert of a run that was not good, or the notice of a good one that
//             went on with older data (D210), which says so in its first words; and one ping after a good run.
//
// A run that fails before it returns a result (croft.json, a missing secret, an unreachable lake, a lock not free in
// time) throws, and main.ts hands its problem to alertUnattendedStop. So each failed run is alerted once, from one of
// two exits that exclude each other.
//
// Nothing here changes the run's exit code because an alert or a ping could not be sent: stderr says so.
import { appendFileSync, mkdirSync } from "node:fs";
import { join, relative } from "node:path";
import type { CommandResult, Ctx, OptionValues } from "../cli/command.ts";
import { LAUNCH_ENV } from "../cli/launcher.ts";
import { CroftError, exitCodeFor, problem } from "../core/errors.ts";
import type { Problem } from "../core/types.ts";
import { logDir } from "../history/logs.ts";
import { RunsDb } from "../history/runs-db.ts";
import { commandText, NOT_PASSED, type ProjectEnv } from "../project/env.ts";
import { lakeSecretNames } from "../project/lake-config.ts";
import { type AfterConfig, afterSecretNames, alertSecretNames, findRoot, looseAlertSettings, type Project } from "../project/root.ts";
import { didYouMean } from "../project/suggest.ts";
import { CONFIRM_GRANT_ENV } from "../safety/confirm.ts";
import { assetSecrets, type Delivery, failuresOf, type NotifyOptions, notifyScheduledFailure, type OldSource, sendPing } from "../schedule/notify.ts";
import { type AfterOutcome, runAfter } from "./after.ts";
import { redactValue } from "./redact.ts";
import type { RunData, RunSummary } from "./runner.ts";

export const AFTER_LOG_FILE = "_after.log";

/** A run stopped by a signal is being killed: one short try, then one more. */
const STOPPED_SEND = { timeoutMs: 5_000, retryDelaysMs: [500, 1_000] } as const;

/** The flags an unattended run does not take. */
function checkFlags(v: OptionValues): void {
  const other = ["due", "dry-run", "rebuild", "allow-shrink", "follow"].find((f) => v[f] !== undefined && v[f] !== false);
  if (!other) return;
  const asks = other === "rebuild" || other === "allow-shrink";
  throw new CroftError("USAGE_ERROR", {
    message: `--unattended does not go with --${other}`,
    hint: asks ? `--${other} asks a person first, and an unattended run has nobody to ask: run it without --unattended`
      : other === "due" ? "--due is the scheduler's own run; leave one of the two out"
      : other === "follow" ? "an unattended run stays in this process and there is nothing to follow; leave --follow out"
      : "--dry-run runs nothing, so there is nothing to alert about; leave --unattended out",
  });
}

/** --job's name, which croft.json's "jobs" must have: a typo would run the wrong after command. */
function jobName(project: Project, value: OptionValues[string]): string | null {
  if (typeof value !== "string") return null;
  const names = Object.keys(project.config.jobs);
  if (names.includes(value)) return value;
  const guess = didYouMean(value, names);
  throw new CroftError("USAGE_ERROR", {
    message: `croft.json has no job ${JSON.stringify(value)} under "jobs"`,
    hint: guess ? `did you mean --job ${guess}?` : names.length ? `the jobs are: ${names.join(", ")}` : `add "jobs": {${JSON.stringify(value)}: {}} to croft.json`,
  });
}

/** Run `body`, the run itself, as an unattended run: signals stop it and the after command alike, and its end is told. */
export async function runUnattended(ctx: Ctx, body: (signal: AbortSignal) => Promise<CommandResult<RunData>>): Promise<CommandResult<RunData>> {
  checkFlags(ctx.values);
  const project = ctx.project;
  const job = jobName(project, ctx.values.job);
  // Declared before anything runs: whatever a run prints or records never holds an address or what "after" is handed.
  ctx.env.declare([...alertSecretNames(project.config), ...afterSecretNames(project.config)]);

  const ac = new AbortController();
  let signals = 0;
  const onSignal = (sig: NodeJS.Signals) => {
    if (++signals > 1) process.exit(130); // a second signal does not wait for cleanup
    ac.abort(new CroftError("INTERRUPTED", {
      message: `the run was stopped by ${sig}`,
      hint: "steps that had not committed saved nothing and their cursors did not move; run again to finish",
    }));
  };
  const listened = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const s of listened) process.on(s, onSignal);
  try {
    const result = await body(ac.signal);
    return await finish(ctx, project, result, { job, noAfter: ctx.values["no-after"] === true, signal: ac.signal });
  } finally {
    for (const s of listened) process.off(s, onSignal);
  }
}

async function finish(ctx: Ctx, project: Project, result: CommandResult<RunData>,
  o: { job: string | null; noAfter: boolean; signal: AbortSignal }): Promise<CommandResult<RunData>> {
  const env = ctx.env;
  const say = (text: string) => ctx.render.progress(env.redact(`croft: ${text}`));
  let out: RunSummary = { ...result, exit: result.exit ?? exitCodeFor(result.problems), ok: result.ok !== false };
  const good = () => out.exit === 0 && !out.confirmation;

  const jobs = project.config.jobs;
  const own = o.job === null ? undefined : jobs[o.job]!.after;
  const after = o.noAfter ? null : own !== undefined ? own : project.config.after;
  let ranAfter = false;
  if (good() && after) {
    out = await afterCommand(ctx, project, out, after, { job: o.job, signal: o.signal, say });
    ranAfter = good();
  }

  const send: NotifyOptions = { env, processEnv: ctx.processEnv, ...(o.signal.aborted ? STOPPED_SEND : {}) };
  if (good() && project.config.notify.pingSecret !== null) {
    said(await sendPing(project.root, out.data.runId, send), "ping", say);
  }
  // One post at most: the alert of a run that was not good, or the notice of a good one on older data. A source that
  // stays down is told at every run.
  const old = oldSources(out);
  if (!good() || old.length > 0) {
    const d = await notifyScheduledFailure(project.root, {
      project: project.root, runId: out.data.runId, failed: failuresOf(out), scheduled: false, summary: out,
      unattended: { job: o.job, ...(good() ? { oldData: { sources: old, ranAfter } } : {}) },
    }, send);
    said(d, good() ? "notice of old data" : "alert", say);
    if (d.status === "none" && !good()) say(NOBODY);
  }
  return out;
}

const NOBODY = "croft.json names no notify.webhook or notify.webhookSecret, so nobody was alerted";

function said(d: Delivery, what: "alert" | "notice of old data" | "ping", say: (text: string) => void): void {
  if (d.status === "sent") say(`${what} sent`);
  else if (d.status === "failed") say(`the ${what} could not be sent: ${d.why}`);
}

/** Run the after command of a good run; a failure comes back on the run's result, and on its record. */
async function afterCommand(ctx: Ctx, project: Project, run: RunSummary, after: AfterConfig,
  o: { job: string | null; signal: AbortSignal; say: (text: string) => void }): Promise<RunSummary> {
  const env = ctx.env;
  const runId = run.data.runId;
  const stateDir = project.paths.stateDir;
  const dir = logDir(stateDir, runId);
  const log = join(dir, AFTER_LOG_FILE);
  const shown = env.redact(commandText(after.command));
  const write = (line: string) => {
    try {
      mkdirSync(dir, { recursive: true });
      appendFileSync(log, `${line}\n`, { mode: 0o600 });
    } catch {
      // The log is a record; the command and the run go on without it.
    }
  };

  o.say(`running the after command: ${shown}`);
  const started = Date.now();
  const made = afterEnv(project, env, ctx.processEnv, after);
  let outcome: AfterOutcome;
  if (typeof made === "string") {
    outcome = { ok: false, reason: "not_started", what: `could not start: ${made}` };
  } else {
    made.CROFT_RUN_ID = runId;
    if (o.job !== null) made.CROFT_JOB = o.job;
    else delete made.CROFT_JOB;
    made.CROFT_OLD_SOURCES = JSON.stringify(oldSources(run));
    outcome = await runAfter({
      command: after.command, cwd: project.root, env: made, timeoutMs: after.timeoutMs, signal: o.signal,
      onLine: (line) => {
        const safe = env.redact(line);
        write(safe);
        ctx.render.progress(safe);
      },
    });
  }
  if (outcome.ok) {
    o.say(`the after command finished (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    return run;
  }

  // Never the command's output: it may hold what croft does not know to hide, and this goes to the webhook.
  const where = relative(project.root, log);
  write(`croft: the after command ${outcome.what}`);
  const stopped = outcome.reason === "stopped" || o.signal.aborted;
  const p: Problem = problem(stopped ? "INTERRUPTED" : "AFTER_FAILED", {
    message: `the after command (${shown}) ${outcome.what}`,
    hint: `the run's data is committed and stays; croft does not retry the command. Its output is on stderr and in ${where}: fix it, then run the job again, or run the command by hand from the project folder`,
    runId,
    fix: { kind: "manual", description: `fix the after command (croft.json "after"), then run it again` },
    details: { command: [...after.command], reason: outcome.reason, ...("status" in outcome ? { status: outcome.status } : {}), log: where },
  });
  const problems = [...run.problems, p];
  const failed: RunSummary = {
    ...run, data: { ...run.data, status: stopped ? "interrupted" : "failed" }, problems, exit: exitCodeFor(problems), ok: false,
  };
  // So that croft wait and the run history say what this process says: a run whose after command failed was not good.
  try {
    const runs = RunsDb.open(stateDir);
    try {
      runs.amendRun(runId, failed.data.status === "interrupted" ? "interrupted" : "failed", redactValue(failed, env));
    } finally {
      runs.close();
    }
  } catch {
    // The result and the alert still say it.
  }
  return failed;
}

/** The sources the run went on without, and how old the data in their place is (CROFT_OLD_SOURCES). */
export function oldSources(run: Pick<RunSummary, "data" | "problems">): OldSource[] {
  const out = new Map<string, OldSource>();
  for (const s of run.data.steps) {
    if (s.usingLastGood) out.set(s.asset, { asset: s.asset, ...s.usingLastGood });
  }
  // A run that built from an ingest it did not load says so as a warning alone.
  for (const p of run.problems) {
    const { loadedAt, ageSeconds } = p.details ?? {};
    if (p.code !== "SOURCE_FAILED" || !p.asset || out.has(p.asset) || typeof loadedAt !== "string" || typeof ageSeconds !== "number") continue;
    out.set(p.asset, { asset: p.asset, loadedAt, ageSeconds });
  }
  return [...out.values()];
}

/**
 * The after command's environment: the one croft was started with, less every secret croft knows the name of (the
 * lake's logins and keys, the alert addresses, the assets' secrets, .env's names) and croft's own variables that mean
 * something only to this process; plus the ones after.secrets lists, from wherever croft reads them. So a publish
 * script gets a credential because croft.json says so, never because a run needed it. A string: why it cannot be made.
 */
function afterEnv(project: Project, env: ProjectEnv, processEnv: Record<string, string | undefined>, after: AfterConfig): Record<string, string> | string {
  const { config } = project;
  const hidden = new Set<string>([
    ...NOT_PASSED, CONFIRM_GRANT_ENV, ...Object.values(LAUNCH_ENV), ...env.toJSON().names,
    ...(config.lake ? lakeSecretNames(config.lake) : []), ...(config.idleLake ? lakeSecretNames(config.idleLake) : []),
    ...alertSecretNames(config), ...afterSecretNames(config), ...assetSecrets(project.paths.assetsDir),
  ]);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(processEnv)) if (v !== undefined && !hidden.has(k)) out[k] = v;
  env.declare(after.secrets);
  for (const name of after.secrets) {
    let found: { value: string } | null;
    try {
      found = env.resolve(name);
    } catch (e) {
      return (e as Error).message;
    }
    if (!found) return `secret ${name} (after.secrets) is not set`;
    out[name] = found.value;
  }
  return out;
}

/**
 * The alert of an unattended run that stopped with no result (main.ts): croft.json that does not validate, a missing
 * secret, a lake that cannot be reached, a lock that was not free in time, a command line croft refuses. Never throws.
 */
export async function alertUnattendedStop(ctx: Ctx, failure: Problem, exit: number): Promise<void> {
  const say = (text: string) => ctx.render.progress(`croft: ${text}`);
  try {
    const root = findRoot(ctx.cwd);
    if (root === null) return say("no project here, so there is no address to alert");
    let env: ProjectEnv | undefined;
    try {
      // With a croft.json that does not load, notify builds its own, from the keys that can still be read.
      if (ctx.findProject()) env = ctx.env;
    } catch {
      env = undefined;
    }
    const at = ctx.argv.indexOf("--job");
    const job = at >= 0 ? ctx.argv[at + 1] ?? null : ctx.argv.find((a) => a.startsWith("--job="))?.slice("--job=".length) ?? null;
    const d = await notifyScheduledFailure(root, {
      project: root, runId: null, failed: [], scheduled: false, unattended: { job }, problems: [failure], exit,
    }, { ...(env ? { env } : {}), processEnv: ctx.processEnv, ...(failure.code === "INTERRUPTED" ? STOPPED_SEND : {}) });
    said(d, "alert", say);
    if (d.status === "none") say(looseAlertSettings(root, ctx.processEnv) === null ? "croft.json cannot be read as JSON, so there is no address to alert" : NOBODY);
  } catch (e) {
    say(`the alert could not be sent: ${(e as Error).message}`);
  }
}
