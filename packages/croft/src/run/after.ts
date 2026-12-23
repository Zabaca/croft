// The command `croft run --unattended` runs after a good run (croft.json "after", DESIGN.md §8 "Unattended runs", D213):
// an argv from the project folder, no shell, no input. It runs in a process group of its own, so that whatever it starts
// is stopped with it: at its time limit, or when croft is told to stop, the group gets SIGTERM, then SIGKILL after a
// grace. Its output comes back line by line (stdout and stderr as they arrive) for the caller to redact and show, up
// to AFTER_OUTPUT: a flood must neither fill the disk nor keep croft from its time limit.
//
// Its start is left in the run's log folder until its end is on record, so that one croft never saw finish (SIGKILL,
// a second Ctrl-C, the machine going down) is told apart from one that went well (afterRecord). From another boot or
// pid namespace (a second container on the same state folder) its process ids mean nothing, so only time can tell.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { problem } from "../core/errors.ts";
import { bootId, currentIdentity, isAlive, type ProcessIdentity, procStart, sameBoot } from "../core/proc.ts";
import { now as clockNow } from "../core/time.ts";
import type { Problem } from "../core/types.ts";
import { commandText } from "../project/env.ts";
import type { AfterConfig, CroftConfig } from "../project/root.ts";

/** The after command's output in the run's log folder. Its name starts with "_", which no asset name can. */
export const AFTER_LOG_FILE = "_after.log";
/** Who is running the after command, while it runs. */
export const AFTER_STARTED_FILE = "_after.started";
/** How long past its time limit a command croft cannot look for is still taken to be running: clocks differ. */
const UNSEEN_GRACE_MS = 5 * 60_000;

/** The after command of `job` (null: none named), as the settings have it now. A job they no longer have has none. */
export function afterFor(config: Pick<CroftConfig, "after" | "jobs">, job: string | null): AfterConfig | null {
  if (job === null) return config.after;
  if (!Object.hasOwn(config.jobs, job)) return null;
  const own = config.jobs[job]!.after;
  return own !== undefined ? own : config.after;
}

/** How much output is passed on as it comes. Past it only the last lines are, when the command ends. */
export const AFTER_OUTPUT = { lines: 10_000, chars: 1024 * 1024 };
const LAST_OUTPUT = { lines: 200, chars: 64 * 1024 };

/** The problem a run's after command left on the run's record (runs.sqlite's summary), or null. */
function afterProblem(summary: unknown): Problem | null {
  const problems = (summary as { problems?: unknown } | null | undefined)?.problems;
  if (!Array.isArray(problems)) return null;
  return (problems as Problem[]).find((p) => (p.code === "AFTER_FAILED" || p.code === "INTERRUPTED") && Array.isArray(p.details?.command)) ?? null;
}

interface Started {
  command: string[];
  job: string | null;
  /** When the command started, and how long it was given. */
  at: string;
  timeoutMs: number;
  /** Where the process ids below mean something (Linux; null elsewhere), with `croft.bootId`. */
  pidNamespace: string | null;
  croft: ProcessIdentity;
  child?: ProcessIdentity;
}

function pidNamespace(): string | null {
  if (process.platform !== "linux") return null;
  try {
    return readlinkSync("/proc/self/ns/pid");
  } catch {
    return null;
  }
}

/** Record, in the run's log folder, that this process starts `command` (already redacted). `child` adds the command's
 *  own process, which outlives a killed croft; `clear` once its end is on record. */
export function markAfterStarted(dir: string, o: { command: string[]; job: string | null; timeoutMs: number }): { child(pid: number): void; clear(): void } {
  const path = join(dir, AFTER_STARTED_FILE);
  const record: Started = { ...o, at: clockNow().toISOString(), pidNamespace: pidNamespace(), croft: currentIdentity() };
  const save = () => {
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path, JSON.stringify(record), { mode: 0o600 });
    } catch {
      // As the log: the command and the run go on without it.
    }
  };
  save();
  return {
    child(pid) {
      const start = procStart(pid);
      if (start === null) return;
      record.at = clockNow().toISOString(); // its time limit counts from here
      record.child = { pid, procStart: start, bootId: bootId() };
      save();
    },
    clear() {
      try {
        rmSync(path, { force: true });
      } catch {
        // Left behind, it says "never finished" of one that did: the safe way to be wrong.
      }
    },
  };
}

function startedIn(dir: string): Started | null {
  try {
    return JSON.parse(readFileSync(join(dir, AFTER_STARTED_FILE), "utf8")) as Started;
  } catch {
    return null;
  }
}

/** Whether croft, or the command it left behind, may still be at work. */
function atWork(left: Started, now: Date): boolean {
  if (sameBoot(left.croft.bootId) && left.pidNamespace === pidNamespace()) {
    return isAlive(left.croft) || (left.child !== undefined && isAlive(left.child));
  }
  return now.getTime() < Date.parse(left.at) + left.timeoutMs + UNSEEN_GRACE_MS;
}

/** What became of a run's after command, from its log folder `dir` and its record; null when it ran none. `error`: why
 *  it failed, which is what the record says, or that croft never saw it finish. */
export function afterRecord(dir: string, runId: string, summary: unknown, now: Date): { running: boolean; error: Problem | null } | null {
  const recorded = afterProblem(summary);
  if (recorded) return { running: false, error: recorded };
  const left = startedIn(dir);
  if (!left) return existsSync(join(dir, AFTER_LOG_FILE)) ? { running: false, error: null } : null;
  if (atWork(left, now)) return { running: true, error: null };
  return {
    running: false,
    error: problem("AFTER_FAILED", {
      message: `the after command (${commandText(left.command)}) never finished as far as croft saw: croft was killed, or the machine went down, while it ran`,
      hint: "what it publishes may be out in part, or not at all: check, then run the job again",
      runId,
      fix: { kind: "manual", description: "check what the after command published, then run the job again" },
      details: { command: left.command, reason: "never_finished", ...(left.job !== null ? { job: left.job } : {}) },
    }),
  };
}

function capped(onLine: (line: string) => void) {
  let lines = 0;
  let chars = 0;
  let dropped = 0;
  let kept = 0;
  const tail: string[] = [];
  return {
    line(line: string): void {
      if (lines < AFTER_OUTPUT.lines && chars + line.length <= AFTER_OUTPUT.chars) {
        lines++;
        chars += line.length + 1;
        onLine(line);
        return;
      }
      lines = AFTER_OUTPUT.lines; // once over, over
      tail.push(line);
      kept += line.length;
      while (tail.length > LAST_OUTPUT.lines || kept > LAST_OUTPUT.chars) {
        kept -= tail.shift()!.length;
        dropped++;
      }
    },
    end(): void {
      if (dropped) onLine(`croft: ${dropped} lines of output left out here`);
      for (const line of tail.splice(0)) onLine(line);
    },
  };
}

export interface AfterInput {
  command: readonly string[];
  cwd: string;
  /** The command's whole environment; nothing is inherited implicitly. */
  env: Record<string, string>;
  timeoutMs: number;
  /** Aborted: stop the command (SIGINT, SIGTERM or SIGHUP reached croft). */
  signal?: AbortSignal;
  onLine: (line: string) => void;
  /** Told the command's process id once it runs. */
  onStart?: (pid: number) => void;
  /** Between SIGTERM and SIGKILL (default 5 s: a container is killed 30 s after it is asked to stop). */
  graceMs?: number;
}

/** `what` completes "the after command …". */
export type AfterOutcome =
  | { ok: true }
  | { ok: false; reason: "exit" | "signal" | "timeout" | "stopped" | "not_started"; what: string; status?: number };

export const AFTER_GRACE_MS = 5_000;
/** How long after the command ended its output is still read, while something it left behind holds the pipe. */
const DRAIN_MS = 2_000;
/** A line longer than this is passed on in pieces. */
const MAX_LINE = 1024 * 1024;

export async function runAfter(i: AfterInput): Promise<AfterOutcome> {
  const stopped: AfterOutcome = { ok: false, reason: "stopped", what: "was stopped because croft was told to stop" };
  if (i.signal?.aborted) return { ...stopped, what: "was not started: croft was told to stop" };
  const program = i.command[0]!;
  const path = program.includes("/") ? resolve(i.cwd, program) : Bun.which(program, { PATH: i.env.PATH ?? "" });
  const notStarted = (why: string): AfterOutcome => ({ ok: false, reason: "not_started", what: `could not start: ${why}` });
  if (!path) return notStarted(`${program} is not on PATH`);

  let child: ChildProcess;
  try {
    child = spawn(path, i.command.slice(1), { cwd: i.cwd, env: i.env, stdio: ["ignore", "pipe", "pipe"], detached: true, windowsHide: true });
  } catch (e) {
    return notStarted((e as Error).message);
  }

  if (child.pid !== undefined) i.onStart?.(child.pid);
  const output = capped(i.onLine);
  const partial: (() => void)[] = [];
  const drained = Promise.all([child.stdout, child.stderr].map((stream) => new Promise<void>((done) => {
    if (!stream) return done();
    let held = "";
    const rest = () => {
      if (held) output.line(held);
      held = "";
    };
    partial.push(rest);
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      const lines = (held + chunk).split("\n");
      held = lines.pop()!;
      for (const line of lines) output.line(line.replace(/\r$/, ""));
      if (held.length > MAX_LINE) {
        output.line(held);
        held = "";
      }
    });
    stream.on("error", () => {});
    stream.once("close", () => {
      rest();
      done();
    });
  })));

  /** The whole group, so that a script's own children go with it. */
  const kill = (signal: NodeJS.Signals) => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // Already gone.
      }
    }
  };
  let ended: "timeout" | "stopped" | null = null;
  let force: ReturnType<typeof setTimeout> | undefined;
  const stop = (why: "timeout" | "stopped") => {
    if (ended) return;
    ended = why;
    kill("SIGTERM");
    force = setTimeout(() => kill("SIGKILL"), i.graceMs ?? AFTER_GRACE_MS);
  };
  const limit = setTimeout(() => stop("timeout"), i.timeoutMs);
  const onAbort = () => stop("stopped");
  i.signal?.addEventListener("abort", onAbort, { once: true });
  // A second Ctrl-C exits croft at once; the group, out of the terminal's reach, must not outlive it.
  const onExit = () => kill("SIGKILL");
  process.on("exit", onExit);

  try {
    const end = await new Promise<{ error: Error } | { code: number | null; signal: NodeJS.Signals | null }>((done) => {
      child.once("error", (error) => done({ error }));
      child.once("exit", (code, signal) => done({ code, signal }));
    });
    // What it left behind after being stopped goes too.
    if (ended) kill("SIGKILL");
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([drained, new Promise<void>((r) => (timer = setTimeout(r, DRAIN_MS)))]);
    clearTimeout(timer);
    for (const rest of partial) rest();
    output.end();
    child.stdout?.destroy();
    child.stderr?.destroy();

    if ("error" in end) return notStarted(end.error.message);
    if (ended === "timeout") return { ok: false, reason: "timeout", what: `did not finish within ${span(i.timeoutMs)} and was stopped` };
    if (ended === "stopped") return stopped;
    if (end.code === 0) return { ok: true };
    if (end.code === null) return { ok: false, reason: "signal", what: `was stopped by ${end.signal}` };
    return { ok: false, reason: "exit", what: `exited with status ${end.code}`, status: end.code };
  } finally {
    clearTimeout(limit);
    clearTimeout(force);
    i.signal?.removeEventListener("abort", onAbort);
    process.off("exit", onExit);
  }
}

function span(ms: number): string {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000} h`;
  if (ms % 60_000 === 0) return `${ms / 60_000} min`;
  return `${ms / 1000} s`;
}
