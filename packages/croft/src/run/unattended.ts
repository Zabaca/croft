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
import { syncProject } from "../history/lake-history.ts";
import { AFTER_PENDING_RECORD, logDir, removeRunRecord } from "../history/logs.ts";
import { RunsDb } from "../history/runs-db.ts";
import { commandText, type ProjectEnv } from "../project/env.ts";
import { type AfterConfig, afterSecretNames, alertSecretNames, findRoot, looseAlertSettings, type Project } from "../project/root.ts";
import { didYouMean } from "../project/suggest.ts";
import { TICK_PASS_ENV } from "../schedule/user-tick.ts";
import { type Delivery, failuresOf, type NotifyOptions, notifyScheduledFailure, type OldSource, sendPing } from "../schedule/notify.ts";
import { AFTER_LOG_FILE, afterFor, type AfterOutcome, markAfterStarted, runAfter } from "./after.ts";
import { redactValue } from "./redact.ts";
import type { RunData, RunSummary } from "./runner.ts";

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

/** Run `body`, the run itself, as an unattended run: a signal (ctx.stop) stops it and the after command alike, and its
 *  end is told. */
export async function runUnattended(ctx: Ctx,
  body: (signal: AbortSignal, o: { afterFollows: boolean }) => Promise<CommandResult<RunData>>): Promise<CommandResult<RunData>> {
  checkFlags(ctx.values);
  const project = ctx.project;
  const job = jobName(project, ctx.values.job);
  // Declared before anything runs: whatever a run prints or records never holds an address or what "after" is handed.
  ctx.env.declare([...alertSecretNames(project.config), ...afterSecretNames(project.config)]);

  const signal = ctx.stop ?? new AbortController().signal;
  const noAfter = ctx.values["no-after"] === true;
  const result = await body(signal, { afterFollows: !noAfter && afterFor(project.config, job) !== null });
  return finish(ctx, project, result, { job, noAfter, signal });
}

async function finish(ctx: Ctx, project: Project, result: CommandResult<RunData>,
  o: { job: string | null; noAfter: boolean; signal: AbortSignal }): Promise<CommandResult<RunData>> {
  const env = ctx.env;
  const say = (text: string) => ctx.render.progress(env.redact(`croft: ${text}`));
  let out: RunSummary = { ...result, exit: result.exit ?? exitCodeFor(result.problems), ok: result.ok !== false };
  const good = () => out.exit === 0 && !out.confirmation;

  const after = o.noAfter ? null : afterFor(project.config, o.job);
  let ranAfter = false;
  const followed = good() && after !== null;
  if (good() && after) {
    out = await afterCommand(ctx, project, out, after, { job: o.job, signal: o.signal, say });
    ranAfter = good();
  }

  const send: NotifyOptions = { env, processEnv: ctx.processEnv, noResend: true, stop: o.signal };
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
  // Last, so that waiting for the lake delays no alert: the lake's record of the run says its after command has not
  // ended, and this replaces it (D216).
  if (followed && project.config.lake && !(await tellLake(project, env, out.data.runId, o.signal, say))) {
    say("the lake could not be told how the after command ended, so other machines show this run as after command pending; the next croft command here that writes tells them");
  }
  return out;
}

/** How long the end of an unattended run waits for the lake while another machine holds it, to record the outcome. */
const OUTCOME_WAIT_MS = 10 * 60_000;
/** How long a run that was told to stop still tries: with the alert's one try, well within a 30 s stop grace. */
const STOPPED_SEND_MS = 10_000;

/** Record in the lake how the after command ended. A stop ends the wait for a lake another machine holds; a run already
 *  stopped records it only if the lake is free. Either way it gives up STOPPED_SEND_MS after the stop. */
async function tellLake(project: Project, env: ProjectEnv, runId: string, stop: AbortSignal, say: (text: string) => void): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let bound = () => {};
  const late = new Promise<boolean>((resolve) => {
    bound = () => { timer = setTimeout(resolve, STOPPED_SEND_MS, false); };
    if (stop.aborted) bound();
    else stop.addEventListener("abort", bound, { once: true });
  });
  const sent = syncProject(project, env, {
    runId,
    ...(stop.aborted ? { waitMs: 0 } : {
      waitMs: OUTCOME_WAIT_MS,
      signal: stop,
      onWait: (h) => say(`waiting up to ${OUTCOME_WAIT_MS / 60_000} min to record in the lake how the after command ended: ${h.what}${
        h.runId ? ` (${h.runId})` : ""} on ${h.host} has held the lake since ${h.since}. The run itself is done; a stop signal ends this wait`),
    }),
  });
  try {
    return await Promise.race([sent, late]);
  } finally {
    clearTimeout(timer);
    stop.removeEventListener("abort", bound);
  }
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
  const mark = markAfterStarted(dir, { command: after.command.map((a) => env.redact(a)), job: o.job, timeoutMs: after.timeoutMs });
  const made = afterEnv(env, ctx.processEnv, after);
  let outcome: AfterOutcome;
  if (typeof made === "string") {
    outcome = { ok: false, reason: "not_started", what: `could not start: ${made}` };
  } else {
    made.CROFT_RUN_ID = runId;
    if (o.job !== null) made.CROFT_JOB = o.job;
    made.CROFT_OLD_SOURCES = JSON.stringify(oldSources(run));
    outcome = await runAfter({
      command: after.command, cwd: project.root, env: made, timeoutMs: after.timeoutMs, signal: o.signal, onStart: mark.child,
      onLine: (line) => {
        const safe = env.redact(line);
        write(safe);
        ctx.render.progress(safe);
      },
    });
  }
  if (outcome.ok) {
    settled(stateDir, runId);
    // Written too, so that a command that printed nothing is still on record as the last one (croft status).
    write("croft: the after command finished");
    mark.clear();
    o.say(`the after command finished (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    return run;
  }

  // Never the command's output: it may hold what croft does not know to hide, and this goes to the webhook.
  const where = relative(project.root, log);
  // Names only. By hand the command has all of them, so this is what says why it works there and not here.
  const withheld = typeof made === "string" ? [] : withheldNames(env, ctx.processEnv, made);
  if (withheld.length) {
    const more = withheld.length - WITHHELD_SHOWN;
    const names = `${withheld.slice(0, WITHHELD_SHOWN).join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
    write(env.redact(`croft: not handed to the command (after.secrets lists what it needs): ${names}`));
  }
  write(`croft: the after command ${outcome.what}`);
  const stopped = outcome.reason === "stopped" || o.signal.aborted;
  const p: Problem = problem(stopped ? "INTERRUPTED" : "AFTER_FAILED", {
    message: `the after command (${shown}) ${outcome.what}`,
    hint: `the run's data is committed and stays; croft does not retry the command. Its output is on stderr and in ${where}. It is not given your shell's environment, so it can work by hand and fail here: a variable it lacks goes in after.secrets${withheld.length ? ` (the log names what was left out)` : ""}. Fix it, then run the job again`,
    runId,
    fix: { kind: "manual", description: `fix the after command (croft.json "after"), then run it again` },
    details: { command: [...after.command], reason: outcome.reason, ...("status" in outcome ? { status: outcome.status } : {}), log: where, ...(o.job !== null ? { job: o.job } : {}) },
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
      mark.clear(); // only once the record says it: one left behind is reported as never finished
      removeRunRecord(stateDir, runId, AFTER_PENDING_RECORD);
    } finally {
      runs.close();
    }
  } catch {
    // The result and the alert still say it.
  }
  return failed;
}

/** The after command ended well: the run is what runs.sqlite says, and goes to the lake again (D216). */
function settled(stateDir: string, runId: string): void {
  try {
    removeRunRecord(stateDir, runId, AFTER_PENDING_RECORD);
    const runs = RunsDb.open(stateDir);
    try {
      runs.unsend(runId);
    } finally {
      runs.close();
    }
  } catch {
    // The lake goes on saying the after command has not ended, which is never read as good.
  }
}

/** A CI job has a hundred variables and more: the log line names this many. */
const WITHHELD_SHOWN = 20;
/** Easy to miss and often what is missing (croft docs unattended), so they come early enough to be named. */
const OFTEN_MISSED = ["SSH_AUTH_SOCK", "GIT_SSH_COMMAND", "GIT_SSL_CAINFO", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"];

/** The names of croft's environment, .env's included, that `made` does not hold: .env's first, then the often missed. */
function withheldNames(env: ProjectEnv, processEnv: Record<string, string | undefined>, made: Record<string, string>): string[] {
  const own: readonly string[] = Object.values(LAUNCH_ENV);
  const file = env.toJSON().names;
  const rank = (n: string) => (file.includes(n) ? 0 : OFTEN_MISSED.includes(n.toUpperCase()) ? 1 : 2);
  return [...new Set([...Object.keys(processEnv), ...file])].filter((n) => !Object.hasOwn(made, n) && !own.includes(n))
    .sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1));
}

/** What the run went on without updating, and how old the data in its place is (CROFT_OLD_SOURCES): the sources that
 *  failed and may, and the sources and transforms it held for HTTP_WAIT. One the run did not take is not listed. */
export function oldSources(run: Pick<RunSummary, "data" | "problems">): OldSource[] {
  const out = new Map<string, OldSource>();
  for (const s of run.data.steps) {
    if (s.usingLastGood) out.set(s.asset, { asset: s.asset, kind: "ingest", ...s.usingLastGood });
  }
  // A run that built from an ingest it did not load says so as a warning alone: SOURCE_FAILED for one that failed
  // before. HTTP_WAIT is the warning of one it held (runner.ts puts its kind and its load's date on it).
  for (const p of run.problems) {
    if ((p.code !== "SOURCE_FAILED" && p.code !== "HTTP_WAIT") || !p.asset || out.has(p.asset)) continue;
    const { loadedAt, ageSeconds } = p.details ?? {};
    const kind = p.details?.kind === "transform" ? "transform" : "ingest";
    if (typeof loadedAt === "string" && typeof ageSeconds === "number") out.set(p.asset, { asset: p.asset, kind, loadedAt, ageSeconds });
    else if (p.code === "HTTP_WAIT" && loadedAt === null) out.set(p.asset, { asset: p.asset, kind, loadedAt: null, ageSeconds: null });
  }
  return [...out.values()];
}

/** What of croft's environment the after command is handed: what a program needs to run at all, and what a croft it
 *  starts needs to read the same project. */
const AFTER_PASS_ENV = [
  "HOME", "PATH", "LANG", "LC_ALL", "LC_CTYPE", "SHELL", "TERM", "NO_COLOR", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
  "CROFT_ENV", "CROFT_HOME", "CROFT_MACHINE_ID", "CROFT_PROJECT", "CROFT_URL", ...TICK_PASS_ENV,
  // The test suite's switches, honored only with the first: the croft a test's after command starts obeys them too.
  "CROFT_TEST_HARNESS", "CROFT_TEST_LAKE", "CROFT_BOOKKEEPING",
];

/**
 * The after command's environment: AFTER_PASS_ENV, and the names after.secrets lists, from wherever croft reads them.
 * Nothing else of croft's own is passed, so a credential croft cannot know by name (a key that opens the secret store,
 * a CI token) stays out, and a publish script gets one because croft.json says so. A string: why it cannot be made.
 */
function afterEnv(env: ProjectEnv, processEnv: Record<string, string | undefined>, after: AfterConfig): Record<string, string> | string {
  const out: Record<string, string> = {};
  for (const k of AFTER_PASS_ENV) if (processEnv[k] !== undefined) out[k] = processEnv[k]!;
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
 * A scheduled run croft had to end (main.ts) has no result to alert from. Where it leaves an append that its next run
 * loads again, it says so, as the run itself would have. Never throws.
 */
export async function alertEndedScheduled(ctx: Ctx, failure: Problem): Promise<void> {
  const say = (text: string) => ctx.render.progress(`croft: ${text}`);
  try {
    const root = findRoot(ctx.cwd);
    const assets = Array.isArray(failure.details?.loadsAgain) ? (failure.details.loadsAgain as string[]) : [];
    if (root === null || !assets.length) return;
    let env: ProjectEnv | undefined;
    try {
      if (ctx.findProject()) env = ctx.env;
    } catch {
      env = undefined;
    }
    const d = await notifyScheduledFailure(root, {
      project: root, runId: failure.runId ?? null, failed: assets.map((asset) => ({ asset, error: failure })),
    }, { ...(env ? { env } : {}), processEnv: ctx.processEnv, noResend: true });
    said(d, "alert", say);
  } catch (e) {
    say(`the alert could not be sent: ${(e as Error).message}`);
  }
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
    }, { ...(env ? { env } : {}), processEnv: ctx.processEnv, noResend: true, stop: ctx.stop });
    said(d, "alert", say);
    if (d.status === "none") say(looseAlertSettings(root, ctx.processEnv) === null ? "croft.json cannot be read as JSON, so there is no address to alert" : NOBODY);
  } catch (e) {
    say(`the alert could not be sent: ${(e as Error).message}`);
  }
}
