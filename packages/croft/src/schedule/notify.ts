// Failure notifications of scheduled and unattended runs (DESIGN.md §8 "What the user experiences", "Failures" and
// "Unattended runs"; §2 croft.json `notify`). A person started a manual run and sees its result; nobody watches a
// scheduled or an unattended one, so when it fails:
//
//   desktop   on by default ("notify": {"desktop": false} turns it off). macOS: `osascript -e 'display
//             notification "…" with title "…"'`; Linux: `notify-send` when it is installed. Plain words: the
//             project folder, the failed asset(s), the first error's code and message, and the command that shows
//             it (`croft logs <asset> --failed`). Both go through an OsRunner (os.ts), so tests inject a fake one.
//   webhook   "notify": {"webhook": "https://…"} receives the failure envelope as JSON: the run's summary
//             ({data: {runId, status, steps}, problems, next, exit, ok}, what `croft run --json` prints) plus
//             `project`, and `text` (the notification in one line, which Slack-style incoming webhooks need to
//             accept the post). 10 s per attempt, 3 attempts with backoff on network errors, timeouts, 429 and 5xx
//             (a Retry-After up to 30 s is honored), never on another 4xx. A loopback URL is posted over a plain
//             socket (read/http.ts), so HTTP_PROXY never sees it; any other host goes through fetch and keeps the
//             machine's egress proxy. An unattended run sends no post twice (D213): only one that never arrived, or that
//             was answered 429 or 5xx other than 504, is tried again, and one sent once the run is stopping gets one try of 5 s.
//             notify.webhookSecret names the secret that holds the address instead, and "webhookFormat": "text" posts
//             the one line as plain text. An unattended run (D213) posts to the webhook only, also for a failure before
//             the run existed (`runId` null).
//   ping      notify.pingSecret: one empty POST after a good unattended run, with the webhook's retries.
//
// Secrets: everything sent or written is redacted the way the runner redacts a run summary (run/redact.ts
// redactValue: problems as free text, every .env value; the rest under the data policy), with the run's own
// ProjectEnv when the runner passes it (its declared secrets and the shell values secret() handed out), else
// <root>/.env plus every secret the asset files name. Messages are redacted before they are cut, so a cut can
// never leave a secret's prefix. A webhook URL is secret-like too (Slack's path is its credential): logs and
// records name its host only, and error texts are scrubbed of the rest. An address held by a secret is not named at all:
// logs say the key that names it (notify.webhookSecret), and errors lose its host too.
//
// CROFT_NOTIFY_DRY=1 (tests/preload.ts, the e2e harness): each notification is recorded as a JSON line in
// <state>/logs/notifications.ndjson instead of being shown. A loopback webhook is still posted (tests run a
// mock server); any other is recorded as "dry" and not sent.
//
// Never throws: the run it reports on has already ended. A notification that could not go out is one line in
// <state>/logs/notify.log (time, run id, what failed), which is where to look when a notification never came; the
// caller gets the same words back (Delivery), which an unattended run says on stderr.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { setTimeout as sleepMs } from "node:timers/promises";
import { CroftError } from "../core/errors.ts";
import { now as clockNow, spanText } from "../core/time.ts";
import type { Problem } from "../core/types.ts";
import { CROFT_VERSION } from "../cli/version.ts";
import { RUNS_DB_FILE, RunsDb } from "../history/runs-db.ts";
import { ProjectEnv, secretsCommandHash, staticSecrets } from "../project/env.ts";
import { alertSecretNames, DEFAULTS, looseAlertSettings, type NotifyConfig, readConfig, resolvePaths, type SecretsFrom } from "../project/root.ts";
import { isLoopback, post as httpPost, TransportError } from "../read/http.ts";
import { redactValue } from "../run/redact.ts";
import type { RunSummary } from "../run/runner.ts";
import type { Env } from "./home.ts";
import { type OsRunner, realRunner } from "./os.ts";

export interface ScheduledFailure {
  /** The project's name: its folder's (a path is cut to its last segment). */
  project: string;
  /** null: the run never started (an unattended run that failed before it existed). */
  runId: string | null;
  /** Assets whose step failed, crashed or was interrupted, and ingests nothing was built from (NO_GOOD_LOAD).
   *  `usingLastGood`: the failure was allowed (allowFailure), and what reads the asset uses its last good load. */
  failed: { asset: string; error: Problem | null; usingLastGood?: { loadedAt: string; ageSeconds: number } }[];
  /** false: a run by hand or an unattended one that nobody watches, posted to the webhook only. Default true. */
  scheduled?: boolean;
  /** `croft run --unattended`, with the job's name (--job). Posted to the webhook only. */
  /** `oldData`: the run was good but went on with older data, and this post is the notice of it, not an alert.
   *  `ranAfter`: its after command ran, so what it publishes is out. */
  unattended?: { job: string | null; oldData?: { sources: OldSource[]; ranAfter: boolean } };
  /** The run's summary as the runner stored it. When absent it is read from runs.sqlite, else built from `failed`. */
  summary?: RunSummary;
  /** With no run to summarize: what stopped it, and the exit code. */
  problems?: Problem[];
  exit?: number;
}

/** What became of an alert or a ping: "none" when croft.json names no address. `why` never holds the address. */
export interface Delivery { status: "sent" | "none" | "failed"; why?: string }

/** A source, or a transform held in a wait, that a run went on without updating: when the data in its place was loaded
 *  or built, and how old that is. Both null with no whole load on record: the table is missing, or holds none or only
 *  part of one. */
export interface OldSource { asset: string; kind: "ingest" | "transform"; loadedAt: string | null; ageSeconds: number | null }

/** The failures a run's notification lists: its failed steps, and each reader not built for NO_GOOD_LOAD, which fails a
 *  run with no failed step of its own. */
export function failuresOf(summary: Pick<RunSummary, "data" | "problems">): ScheduledFailure["failed"] {
  const failed = summary.data.steps.filter((s) => s.status === "failed")
    .map((s) => ({ asset: s.asset, error: s.error ?? null, ...(s.usingLastGood ? { usingLastGood: s.usingLastGood } : {}) }));
  const unbuilt = summary.problems.filter((p) => p.code === "NO_GOOD_LOAD" && !failed.some((f) => f.asset === p.asset))
    .map((p) => ({ asset: p.asset!, error: p }));
  return [...failed, ...unbuilt];
}

export interface NotifyOptions {
  /** The run's ProjectEnv, which knows the run's declared secrets and the shell values it handed out. Default:
   *  <root>/.env and the process environment, with every secret the asset files name declared. */
  env?: ProjectEnv;
  /** CROFT_NOTIFY_DRY, PATH, HOME, LANG and the desktop session's variables are read from it; process.env. */
  processEnv?: Env;
  /** Runs osascript / notify-send; realRunner (which refuses under CROFT_FORBID_OS_JOBS=1). */
  runner?: OsRunner;
  platform?: NodeJS.Platform;
  /** The HTTP transport (read/http.ts post); tests inject one that must not be called. */
  post?: typeof httpPost;
  /** Between webhook attempts. */
  sleep?: (ms: number) => Promise<void>;
  /** Waits before attempts 2 and 3 (default 1 s, 4 s). */
  retryDelaysMs?: readonly number[];
  /** Per webhook attempt (default 10 s). */
  timeoutMs?: number;
  /** A post that may have arrived is not sent again: an unattended run's (D213). Without it, any failure that may
   *  pass is retried. */
  noResend?: boolean;
  /** Aborted when a signal stops the run. A post sent from then on gets one short try, and no wait before it lasts; one
   *  already on its way keeps its own time, since it may arrive. */
  stop?: AbortSignal | undefined;
}

/** Webhook attempts in all: the first and two retries. */
export const WEBHOOK_ATTEMPTS = 3;
export const WEBHOOK_TIMEOUT_MS = 10_000;
export const WEBHOOK_RETRY_DELAYS_MS: readonly number[] = [1_000, 4_000];
/** A post's time once the run is stopping: whoever signalled it kills it soon, often within 30 s. */
export const STOPPED_TIMEOUT_MS = 5_000;
/** The longest Retry-After a webhook retry waits for. */
const MAX_RETRY_AFTER_MS = 30_000;
const DESKTOP_TIMEOUT_MS = 10_000;
/** The error message's share of a desktop notification (Notification Center shows about four lines). */
const MESSAGE_CHARS = 180;
const LISTED_ASSETS = 2;

export const NOTIFICATIONS_FILE = "notifications.ndjson";
export const NOTIFY_LOG_FILE = "notify.log";

export function notificationsPath(stateDir: string): string {
  return join(stateDir, "logs", NOTIFICATIONS_FILE);
}
export function notifyLogPath(stateDir: string): string {
  return join(stateDir, "logs", NOTIFY_LOG_FILE);
}

/** Tell a failed run: by the runner for a scheduled run with failed steps or a run nobody watches that allowed a
 *  failure, by the tick for a crashed scheduled run, and by an unattended run (run/unattended.ts). Never throws. */
export async function notifyScheduledFailure(root: string, failure: ScheduledFailure, o: NotifyOptions = {}): Promise<Delivery> {
  let out: Outbox | undefined;
  try {
    const processEnv = o.processEnv ?? process.env;
    const unattended = failure.unattended !== undefined;
    const settings = projectSettings(root, processEnv, unattended);
    const { notify, stateDir, assetsDir } = settings;
    const redact = redactorFor(root, assetsDir, processEnv, settings, o.env);
    out = new Outbox(stateDir, safeLine(failure.runId ?? "-"), redact.text, processEnv);
    const dry = processEnv.CROFT_NOTIFY_DRY === "1";
    const project = basename(failure.project || root) || basename(root);
    const scheduled = !unattended && failure.scheduled !== false;

    const timezone = settings.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    const again = redact.data(await loadsAgainWords(failure, stateDir, timezone, clockNow()).catch(() => ""));
    // First: a desktop notification shows little of a long body.
    const led = (m: { title: string; body: string }) => (again ? { title: m.title, body: `${again} ${m.body}` } : m);
    if (notify.desktop && scheduled) {
      try {
        showDesktop(led(desktopMessage(project, failure.failed, redact, failure.runId ?? "", { scheduled })), dry, o, processEnv, out);
      } catch (e) {
        out.log(`desktop: ${errorText(e)}`);
      }
    }
    // Before the message is built: resolving a secret-held address is what lets it be redacted from the message.
    // The scheduler runs only a secretsFrom command a person has run (D108); for its alert it is no different.
    const target = addressOf("webhook", notify.webhook, notify.webhookSecret, redact.env,
      !scheduled || !secretsCommandUnapproved(stateDir, settings.secretsFrom ?? null));
    if (target === null) return { status: "none" };
    if ("why" in target) {
      out.log(`webhook: ${target.why}`);
      return { status: "failed", why: target.why };
    }
    const summary = failure.summary ?? (failure.runId === null ? null : storedSummary(stateDir, failure.runId)) ?? builtSummary(failure);
    const message = led(unattended ? unattendedMessage(project, failure, summary, redact)
      : desktopMessage(project, failure.failed, redact, failure.runId ?? "", { scheduled }));
    const text = unattended ? `${message.title}: ${message.body}` : `${message.title} \u2014 ${message.body}`;
    const body = notify.webhookFormat === "text"
      ? { body: redact.text(`${message.title}\n${message.body}`), contentType: "text/plain; charset=utf-8" }
      : { body: JSON.stringify(webhookPayload(project, failure, summary, text, redact.env)), contentType: "application/json" };
    return await deliver("webhook", target, body, dry, o, out);
  } catch (e) {
    try {
      out?.log(`notify: ${errorText(e)}`);
    } catch {
      // Nowhere left to report it; the run's own result is already recorded.
    }
    return { status: "failed", why: "croft could not prepare it (see notify.log in the state folder)" };
  }
}

/** notify.pingSecret after a good unattended run (D213): one empty POST, with the webhook's retries. Never throws. */
export async function sendPing(root: string, runId: string, o: NotifyOptions = {}): Promise<Delivery> {
  let out: Outbox | undefined;
  try {
    const processEnv = o.processEnv ?? process.env;
    const settings = projectSettings(root, processEnv, true); // only an unattended run pings
    const redact = redactorFor(root, settings.assetsDir, processEnv, settings, o.env);
    out = new Outbox(settings.stateDir, safeLine(runId), redact.text, processEnv);
    const target = addressOf("ping", null, settings.notify.pingSecret, redact.env, true);
    if (target === null) return { status: "none" };
    if ("why" in target) {
      out.log(`ping: ${target.why}`);
      return { status: "failed", why: target.why };
    }
    return await deliver("ping", target, { body: "", contentType: "text/plain; charset=utf-8" }, processEnv.CROFT_NOTIFY_DRY === "1", o, out);
  } catch (e) {
    try {
      out?.log(`ping: ${errorText(e)}`);
    } catch {
      // As above.
    }
    return { status: "failed", why: "croft could not prepare it (see notify.log in the state folder)" };
  }
}

/** An address to send to; `key`: the croft.json key that names it, when a secret holds it. */
interface Target { url: URL; key: string | null }

/** The literal address, or the one the named secret holds. null: neither is set. */
function addressOf(kind: "webhook" | "ping", literal: string | null, secret: string | null, env: ProjectEnv, mayRunCommand: boolean): Target | { why: string } | null {
  if (literal !== null) {
    try {
      return { url: new URL(literal), key: null };
    } catch {
      return { why: "notify.webhook is not a URL" };
    }
  }
  if (secret === null) return null;
  const key = kind === "webhook" ? "notify.webhookSecret" : "notify.pingSecret";
  let found: { value: string } | null;
  try {
    found = mayRunCommand ? env.resolve(secret) : env.lookup(secret);
  } catch {
    return { why: `the secretsFrom command failed, so ${secret} (${key}) could not be read` };
  }
  if (!found) {
    return { why: `secret ${secret} (${key}) is not set${mayRunCommand ? "" : "; the secretsFrom command is not one a person has run, so a scheduled run does not run it"}` };
  }
  let url: URL | null = null;
  try {
    url = new URL(found.value.trim());
  } catch {
    // Said below, without the value.
  }
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return { why: `secret ${secret} (${key}) does not hold an http(s) URL` };
  return { url, key };
}

/** Whether croft.json's secretsFrom command is one no person has run (schedule/due.ts secretsCommandUnapproved, read
 *  here from runs.sqlite without the scheduler). */
function secretsCommandUnapproved(stateDir: string, from: SecretsFrom | null): boolean {
  if (from === null) return false;
  if (!existsSync(join(stateDir, RUNS_DB_FILE))) return true;
  try {
    const db = RunsDb.open(stateDir);
    try {
      return db.approvedSecretsCommand() !== secretsCommandHash(from);
    } finally {
      db.close();
    }
  } catch {
    return true;
  }
}

// ---- The message ----

export interface Redaction {
  /** Free text (messages): every .env value. */
  text: (t: string) => string;
  /** Names and values (assets, commands): the data policy. */
  data: (t: string) => string;
}

/** The desktop notification's title and body, in plain words. */
export function desktopMessage(project: string, failed: ScheduledFailure["failed"], redact: Redaction, runId: string,
  o: { scheduled?: boolean; unattended?: boolean } = {}): { title: string; body: string } {
  const title = `croft: ${oneLine(redact.data(project))}`;
  if (failed.length === 0) return { title, body: `A scheduled run failed. See it with: croft logs ${redact.data(runId)}` };
  // The failures that stopped something come first; those a run went on from (usingLastGood) after them.
  const stopped = failed.filter((f) => !f.usingLastGood);
  const main = stopped.length ? stopped : failed;
  const listOf = (list: ScheduledFailure["failed"]) => {
    const names = list.map((f) => oneLine(redact.data(f.asset)));
    // "a", "a and b", "a, b and c", then "a, b and 3 more".
    const shown = names.length <= LISTED_ASSETS + 1 ? names : [...names.slice(0, LISTED_ASSETS), `${names.length - LISTED_ASSETS} more`];
    return shown.length === 1 ? shown[0]! : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
  };
  const listed = listOf(main);
  const first = main.find((f) => f.error) ?? main[0]!;
  const asset = oneLine(redact.data(first.asset));
  // Redact, then collapse and cut: cutting first could leave a secret's prefix that no pattern matches.
  const text = first.error ? cut(oneLine(redact.text(first.error.message)), MESSAGE_CHARS) : "";
  const what = first.error ? `: ${first.error.code}: ${/[.!?…]$/.test(text) ? text : `${text}.`}` : ".";
  const allowed = failed.filter((f) => f.usingLastGood);
  const from = `from ${spanText(Math.max(0, ...allowed.map((f) => f.usingLastGood!.ageSeconds)) * 1000)} ago`;
  const its = allowed.length === 1 ? `its data ${from}` : `their data, the oldest ${from}`;
  const went = !allowed.length ? ""
    : !stopped.length ? ` The run went on with ${its}.`
    : ` ${listOf(allowed)} failed too; the run used ${its}.`;
  const head = main.every((f) => f.error?.code === "NO_GOOD_LOAD") ? `What reads ${listed} was not rebuilt` : `${listed} failed`;
  return { title, body: `${head} in ${o.unattended ? "an unattended run" : o.scheduled === false ? "a run" : "a scheduled run"}${what}${went} See it with: croft logs ${asset} --failed` };
}

/** "2026-12-21 05:10 UTC" of a load's ISO time, in the offset it was recorded with. */
function since(iso: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})[\d:.]*(Z|[+-]\d{2}:\d{2})$/.exec(iso);
  return m ? `${m[1]} ${m[2]} ${m[3] === "Z" || m[3] === "+00:00" ? "UTC" : m[3]}` : iso;
}

/** The notice of a good unattended run on older data: that it succeeded, and which source is old, since when. */
function oldDataBody(old: { sources: OldSource[]; ranAfter: boolean }, redact: Redaction): string {
  const names = old.sources.map((s) => oneLine(redact.data(s.asset)));
  const each = old.sources.slice(0, LISTED_ASSETS).map((s, i) => {
    const who = s.kind === "transform" ? `transform ${names[i]}` : names[i];
    return s.loadedAt === null || s.ageSeconds === null
      ? `${who} (no whole ${s.kind === "transform" ? "build" : "load"} on record)`
      : `${who} since ${since(s.loadedAt)} (${spanText(Math.max(0, s.ageSeconds) * 1000)} ago)`;
  });
  const more = old.sources.length - each.length;
  const ran = old.ranAfter ? "The run succeeded and the after command ran" : "The run succeeded";
  return `${ran}, with old data: ${each.join(", ")}${more > 0 ? ` and ${more} more` : ""}. See it with: croft logs ${names[0]} --failed`;
}

/** An unattended run's alert, and its notice of an allowed failure. In an alert the failed assets lead when they are
 *  why the run failed; otherwise the first error does: a failure before the run, a failed after command, a stop. */
function unattendedMessage(project: string, f: ScheduledFailure, summary: Pick<RunSummary, "ok" | "problems">, redact: Redaction): { title: string; body: string } {
  const job = f.unattended?.job;
  const who = `${oneLine(redact.data(project))}${job ? ` (${oneLine(redact.data(job))})` : ""}`;
  // The first words tell the two apart on a phone: an alert is "croft: ...", the notice of a good run is not.
  if (f.unattended?.oldData) return { title: `croft OK, old data: ${who}`, body: oldDataBody(f.unattended.oldData, redact) };
  const title = `croft: ${who}`;
  if (f.failed.some((x) => !x.usingLastGood)) {
    return { title, body: desktopMessage(project, f.failed, redact, f.runId ?? "", { unattended: true }).body };
  }
  const first = summary.problems.find((p) => p.severity === "error") ?? summary.problems[0];
  const text = first ? cut(oneLine(redact.text(first.message)), MESSAGE_CHARS) : "";
  const what = first ? `: ${first.code}: ${/[.!?…]$/.test(text) ? text : `${text}.`}` : ".";
  // A run that lost the lake in a step that never returned was ended with no result: it did start, and may have written.
  // By its code, since another problem's runId can be the run that was in the way.
  const id = f.runId ?? (first?.code === "LAKE_LEASE_LOST" ? first.runId : undefined);
  return { title, body: `An unattended run failed${what}${id ? ` See it with: croft logs ${redact.data(id)}` : " It did not start."}` };
}

/**
 * For each asset a failure names in details.loadsAgain (an append with no saved position, db/warehouse.ts): that its next
 * run loads its rows again, and when that is for one the scheduler runs. Empty where there is none.
 */
async function loadsAgainWords(failure: ScheduledFailure, stateDir: string, timezone: string, now: Date): Promise<string> {
  const errors = [...failure.failed.map((f) => f.error), ...(failure.problems ?? [])];
  const assets = [...new Set(errors.flatMap((e) => (Array.isArray(e?.details?.loadsAgain) ? (e.details.loadsAgain as string[]) : [])))];
  if (!assets.length) return "";
  const at = new Map<string, string>();
  const scheduled = failure.unattended === undefined && failure.scheduled !== false;
  if (scheduled && existsSync(join(stateDir, RUNS_DB_FILE))) {
    const [{ nextFires }, { clockWords }] = await Promise.all([import("./cron.ts"), import("./due.ts")]);
    const db = RunsDb.open(stateDir);
    try {
      for (const asset of assets) {
        const cron = db.scheduleState(asset)?.cron;
        const next = cron ? nextFires(cron, timezone, now, 1)[0] : undefined;
        if (next) at.set(asset, clockWords(next, timezone, now));
      }
    } finally {
      db.close();
    }
  }
  return assets.map((a) => `${a} loads its rows again at its next run${at.has(a) ? ` (${at.get(a)})` : ""}, whether or not this load is there.`).join(" ");
}

function oneLine(s: string): string {
  return s.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim();
}

function cut(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`;
}

// ---- Desktop ----

/** An AppleScript string literal: backslashes and quotes escaped (any other backslash sequence is a syntax
 *  error, and nothing else is special inside a literal), line breaks and control characters as spaces. */
export function appleScriptString(s: string): string {
  const flat = s.replace(/\r\n/g, " ").replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ");
  return `"${flat.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** notify-send bodies are markup on most notification servers (GNOME, KDE, dunst). */
function escapeMarkup(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The command that shows a notification, or null when the platform has none. */
export function desktopCommand(platform: NodeJS.Platform, title: string, body: string): string[] | null {
  if (platform === "darwin") {
    return ["/usr/bin/osascript", "-e", `display notification ${appleScriptString(body)} with title ${appleScriptString(title)}`];
  }
  // -a is --app-name. `--` ends the options, so a title or body starting with "-" is never read as one.
  if (platform === "linux") return ["notify-send", "-a", "croft", "--", title, escapeMarkup(oneLine(body))];
  return null;
}

/** The environment a notifier gets: enough to find it and reach the user's session, nothing else. */
function desktopEnv(platform: NodeJS.Platform, env: Env): Record<string, string> {
  const out: Record<string, string> = {
    PATH: env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: env.HOME ?? "",
    LANG: env.LANG || (platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8"),
  };
  if (platform === "linux") {
    for (const k of ["DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"]) if (env[k]) out[k] = env[k]!;
    // cron starts the tick without the session's bus address; the user's bus lives in their runtime folder.
    if (!out.DBUS_SESSION_BUS_ADDRESS) {
      const runtime = out.XDG_RUNTIME_DIR ?? (process.getuid ? `/run/user/${process.getuid()}` : null);
      if (runtime && existsSync(join(runtime, "bus"))) out.DBUS_SESSION_BUS_ADDRESS = `unix:path=${join(runtime, "bus")}`;
    }
  }
  return out;
}

function showDesktop(m: { title: string; body: string }, dry: boolean, o: NotifyOptions, processEnv: Env, out: Outbox): void {
  const platform = o.platform ?? process.platform;
  const argv = desktopCommand(platform, m.title, m.body);
  const via = argv ? basename(argv[0]!) : null;
  if (dry) {
    out.record({ kind: "desktop", title: m.title, body: m.body, via, status: argv ? "dry" : "unsupported" });
    return;
  }
  if (!argv) {
    out.log(`desktop: desktop notifications are not supported on ${platform}`);
    return;
  }
  // The FORBID tripwire holds whatever processEnv a caller passes: the real runner refuses if either says so.
  const runner = o.runner ?? realRunner({ ...processEnv, CROFT_FORBID_OS_JOBS: process.env.CROFT_FORBID_OS_JOBS === "1" ? "1" : processEnv.CROFT_FORBID_OS_JOBS });
  const r = runner.exec(argv, { env: desktopEnv(platform, processEnv), timeoutMs: DESKTOP_TIMEOUT_MS });
  if (r.status === 0) return;
  if (r.status === null && /ENOENT/.test(r.stderr)) {
    out.log(`desktop: ${via} is not installed${platform === "linux" ? " (install libnotify-bin or libnotify)" : ""}`);
    return;
  }
  const first = r.stderr.split("\n").map((l) => l.trim()).find(Boolean);
  out.log(`desktop: ${via} ${r.status === null ? "did not finish" : `exited ${r.status}`}${first ? `: ${first}` : ""}`);
}

// ---- Webhook ----

/** The failure envelope: the run's summary, re-redacted, with the project and a one-line text. */
function webhookPayload(project: string, f: ScheduledFailure, s: RunSummary, text: string, env: ProjectEnv): Record<string, unknown> {
  // Only the fields `croft run --json` documents: no progress, and no confirmation token.
  const payload = {
    project, ...(f.unattended?.job ? { job: f.unattended.job } : {}), text,
    // An unattended run's post says which of the two it is; `ok` and `exit` are the run's own.
    ...(f.unattended ? { outcome: f.unattended.oldData ? "old_data" : "failed" } : {}),
    ...(f.unattended?.oldData ? { oldSources: f.unattended.oldData.sources } : {}),
    data: { runId: f.runId === null ? null : s.data.runId, status: s.data.status, steps: s.data.steps ?? [] },
    problems: s.problems ?? [], next: s.next ?? [], exit: s.exit, ok: s.ok,
  };
  return redactValue(payload, env);
}

/** The summary runs.sqlite holds for the run, or null (no database, no such run, still running, unreadable). */
function storedSummary(stateDir: string, runId: string): RunSummary | null {
  if (!existsSync(join(stateDir, RUNS_DB_FILE))) return null;
  try {
    const db = RunsDb.open(stateDir);
    try {
      const s = db.getRun(runId)?.summary as Partial<RunSummary> | null | undefined;
      return s && s.data && typeof s.data === "object" && typeof s.exit === "number" ? s as RunSummary : null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

function builtSummary(f: ScheduledFailure): RunSummary {
  const problems = f.problems ?? f.failed.map((x) => x.error).filter((p): p is Problem => p !== null);
  const asset = (f.failed.find((x) => x.error) ?? f.failed[0])?.asset;
  const next = asset ? [{ command: `croft logs ${asset} --failed`, reason: "see what failed" }]
    : f.runId !== null ? [{ command: `croft logs ${f.runId}`, reason: "see what failed" }] : [];
  return { data: { runId: f.runId ?? "", status: "failed", steps: [] }, problems, next, exit: f.exit ?? 1, ok: false };
}

export interface WebhookResult {
  ok: boolean;
  attempts: number;
  /** The last HTTP status, or null when no answer came. */
  httpStatus: number | null;
  /** Whether the last failure was one that is retried (network, timeout, 429, 5xx). */
  retryable: boolean;
  /** Why it failed, with the URL's path and query scrubbed. */
  error?: string;
}

/** POST `body` to the webhook: up to 3 attempts. Never throws. */
export async function sendWebhook(url: URL, body: string,
  o: Pick<NotifyOptions, "post" | "sleep" | "retryDelaysMs" | "timeoutMs" | "noResend" | "stop"> & { contentType?: string } = {}): Promise<WebhookResult> {
  const send = o.post ?? httpPost;
  // A stop ends a wait, timer and all.
  const sleep = o.sleep ?? ((ms: number) => sleepMs(ms, undefined, o.stop ? { signal: o.stop } : {}).catch(() => {}));
  const delays = o.retryDelaysMs ?? WEBHOOK_RETRY_DELAYS_MS;
  const timeout = o.timeoutMs ?? WEBHOOK_TIMEOUT_MS;
  const headers = { "Content-Type": o.contentType ?? "application/json", "User-Agent": `croft/${CROFT_VERSION}` };
  let last: WebhookResult = { ok: false, attempts: 0, httpStatus: null, retryable: false };
  for (let attempt = 1; attempt <= WEBHOOK_ATTEMPTS; attempt++) {
    let wait = delays[attempt - 1] ?? delays[delays.length - 1] ?? 0;
    const stopped = o.stop?.aborted === true;
    const ms = stopped ? Math.min(timeout, STOPPED_TIMEOUT_MS) : timeout;
    try {
      const reply = await send(url, body, headers, { connectMs: ms, responseMs: ms });
      if (reply.status >= 200 && reply.status < 300) return { ok: true, attempts: attempt, httpStatus: reply.status, retryable: false };
      // A 504 is a gateway that stopped waiting: what is behind it may have taken the post.
      const retryable = reply.status === 429 || (reply.status >= 500 && !(o.noResend && reply.status === 504));
      last = { ok: false, attempts: attempt, httpStatus: reply.status, retryable, error: `HTTP ${reply.status}` };
      if (!retryable) return last;
      const after = retryAfterMs(reply.headers["retry-after"]);
      if (after !== null) wait = Math.max(wait, Math.min(after, MAX_RETRY_AFTER_MS));
    } catch (e) {
      last = { ok: false, attempts: attempt, httpStatus: null, retryable: !o.noResend || neverSent(e, url), error: scrubUrl(errorText(e), url) };
      if (!last.retryable) return last;
    }
    if (stopped) return last;
    if (attempt < WEBHOOK_ATTEMPTS) await sleep(wait);
  }
  return last;
}

/** What fetch and the sockets call a connection that was never made, so nothing was sent over it. */
const NOT_CONNECTED = new Set(["ConnectionRefused", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "FailedToOpenSocket"]);

function neverSent(e: unknown, url: URL): boolean {
  if (!(e instanceof TransportError) || e.phase !== "connect") return false;
  // To this machine the transport is a socket that knows whether it connected. fetch does not (a connection that broke
  // after the post went is "connect" too), so there only its code says it.
  if (isLoopback(url)) return true;
  const cause = e.cause as { code?: string; cause?: { code?: string } } | undefined;
  return NOT_CONNECTED.has(cause?.cause?.code ?? cause?.code ?? "");
}

/** Retry-After in seconds or as an HTTP date, in ms; null when absent or unreadable. */
function retryAfterMs(v: string | undefined): number | null {
  if (!v) return null;
  if (/^\d+$/.test(v.trim())) return Number(v.trim()) * 1000;
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

async function deliver(kind: "webhook" | "ping", target: Target, body: { body: string; contentType: string }, dry: boolean,
  o: NotifyOptions, out: Outbox): Promise<Delivery> {
  const { url, key } = target;
  // A literal address is croft.json's own, and its host says which; a secret-held one is named by its key only.
  const at = key === null ? { host: url.host } : { secret: key };
  const name = `${kind} ${key === null ? url.host : `(${key})`}`;
  if (dry && !isLoopback(url)) {
    out.record({ kind, ...at, status: "dry" });
    return { status: "sent" };
  }
  const r = await sendWebhook(url, body.body, { ...o, contentType: body.contentType });
  if (dry) out.record({ kind, ...at, status: r.ok ? "sent" : "failed", httpStatus: r.httpStatus, attempts: r.attempts });
  if (r.ok) return { status: "sent" };
  let error = r.error ?? "no answer";
  if (key !== null) for (const part of [url.origin, url.host, url.hostname]) error = error.split(part).join("…");
  const why = r.retryable ? `gave up after ${r.attempts} attempt${r.attempts === 1 ? "" : "s"}: ${error}` : `${error} (not retried)`;
  out.log(`${name}: ${why}`);
  return { status: "failed", why };
}

/** An error text without the webhook's path, query or credentials: only its origin may appear. */
function scrubUrl(text: string, url: URL): string {
  let out = text.split(url.href).join(url.origin);
  const secretParts = [url.pathname + url.search, url.search, url.pathname, url.username, url.password]
    .filter((p) => p.length > 1 && p !== "/");
  for (const p of secretParts) out = out.split(p).join("…");
  return out;
}

// ---- Project, redaction and where things are written ----

/** secretsFrom: absent when ProjectEnv.load is to read it itself. */
interface Settings { notify: NotifyConfig; stateDir: string; assetsDir: string; secretsFrom?: SecretsFrom | null; timezone?: string }

/**
 * croft.json's notify settings and the folders notify reads and writes. When croft.json does not validate: the
 * defaults and the folders under <root>, so the desktop notification still goes out. An unattended run, and a project
 * whose address a secret holds (notify.webhookSecret), also get the address keys that can still be read
 * (looseAlertSettings, D213): an unattended run has nobody else to tell.
 */
function projectSettings(root: string, processEnv: Env, unattended: boolean): Settings {
  try {
    const config = readConfig(root, undefined, processEnv);
    const paths = resolvePaths(root, config);
    return { notify: config.notify, stateDir: paths.stateDir, assetsDir: paths.assetsDir, secretsFrom: config.secretsFrom, timezone: config.timezone };
  } catch {
    const loose = looseAlertSettings(root, processEnv);
    const folders = { stateDir: join(root, ".croft"), assetsDir: join(root, "assets") };
    if (!loose || (!unattended && loose.notify.webhookSecret === null)) return { notify: { ...DEFAULTS.notify }, ...folders };
    return { notify: loose.notify, secretsFrom: loose.secretsFrom, ...folders };
  }
}

function redactorFor(root: string, assetsDir: string, processEnv: Env, settings: Settings, given: ProjectEnv | undefined): Redaction & { env: ProjectEnv } {
  let env = given;
  if (!env) {
    try {
      env = ProjectEnv.load(root, processEnv, { settings: processEnv, ...(settings.secretsFrom === undefined ? {} : { secretsFrom: settings.secretsFrom }) });
    } catch {
      env = new ProjectEnv({ root, shell: processEnv });
    }
    // As a run declares them (runner.ts withProjectChecks): a secret set only in the shell is redacted once
    // an asset names it.
    env.declare(assetSecrets(assetsDir));
  }
  env.declare(alertSecretNames({ notify: settings.notify }));
  const e = env;
  return { env: e, text: (t) => e.redact(t), data: (t) => e.redactData(t) };
}

/** The secret names the project's TS asset files name (describe.ts staticSecrets), without importing them. */
function assetSecrets(assetsDir: string): string[] {
  const names = new Set<string>();
  try {
    if (!existsSync(assetsDir)) return [];
    for (const file of new Bun.Glob("**/*.ts").scanSync({ cwd: assetsDir, onlyFiles: true })) {
      try {
        for (const n of staticSecrets(readFileSync(join(assetsDir, file), "utf8"))) names.add(n);
      } catch { /* unreadable: nothing to declare */ }
    }
  } catch { /* no assets folder */ }
  return [...names];
}

/** A run id as it may appear in a log line: one token, no line breaks. */
function safeLine(s: string): string {
  return oneLine(s).replace(/\s/g, "_") || "-";
}

function errorText(e: unknown): string {
  if (e instanceof CroftError) return e.message;
  if (e instanceof TransportError) return e.message;
  return oneLine(e instanceof Error ? e.message : String(e));
}

/** Where a notification's traces go: the DRY records and the log of what could not be sent. */
class Outbox {
  constructor(private readonly stateDir: string, private readonly runId: string, private readonly redact: (t: string) => string,
    private readonly env: Env) {}

  #append(file: string, line: string): void {
    try {
      mkdirSync(join(this.stateDir, "logs"), { recursive: true });
      appendFileSync(file, `${line}\n`);
    } catch {
      // A notification's own log must never fail anything.
    }
  }

  #at(): string {
    try {
      return clockNow(this.env).toISOString();
    } catch {
      return new Date().toISOString();
    }
  }

  /** CROFT_NOTIFY_DRY: what would have been shown or sent. */
  record(r: Record<string, unknown>): void {
    this.#append(notificationsPath(this.stateDir), JSON.stringify({ at: this.#at(), runId: this.runId, ...r }));
  }

  /** A notification that did not go out. */
  log(message: string): void {
    this.#append(notifyLogPath(this.stateDir), this.redact(`${this.#at()} ${this.runId} ${oneLine(message)}`));
  }
}
