// The command `croft run --unattended` runs after a good run (croft.json "after", DESIGN.md §8 "Unattended runs", D213):
// an argv from the project folder, no shell, no input. It runs in a process group of its own, so that whatever it starts
// is stopped with it: at its time limit, or when croft is told to stop, the group gets SIGTERM, then SIGKILL after a
// grace. Its output comes back line by line (stdout and stderr as they arrive) for the caller to redact and show, up
// to AFTER_OUTPUT: a flood must neither fill the disk nor keep croft from its time limit.
import { type ChildProcess, spawn } from "node:child_process";
import { resolve } from "node:path";
import type { Problem } from "../core/types.ts";

/** The after command's output in the run's log folder. Its name starts with "_", which no asset name can. */
export const AFTER_LOG_FILE = "_after.log";

/** How much output is passed on as it comes. Past it only the last lines are, when the command ends. */
export const AFTER_OUTPUT = { lines: 10_000, chars: 1024 * 1024 };
const LAST_OUTPUT = { lines: 200, chars: 64 * 1024 };

/** The problem a run's after command left on the run's record (runs.sqlite's summary), or null. */
export function afterProblem(summary: unknown): Problem | null {
  const problems = (summary as { problems?: unknown } | null | undefined)?.problems;
  if (!Array.isArray(problems)) return null;
  return (problems as Problem[]).find((p) => (p.code === "AFTER_FAILED" || p.code === "INTERRUPTED") && Array.isArray(p.details?.command)) ?? null;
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
