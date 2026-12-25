// The signals that stop `croft run --unattended` (DESIGN.md §8 "Unattended runs", D213). The first aborts the run; croft
// then records it, sends the alert and ends by itself.
//
// A service manager, a container runtime and `timeout` signal the whole process group, and the launcher passes what it
// got to the croft it started (cli/launcher.ts), so one stop often arrives twice, milliseconds apart. A repeat must not
// end the process before the alert is out. Only a SIGINT sent well after the first signal, a person pressing Ctrl-C
// again, does.
import { CroftError } from "../core/errors.ts";

export const FORCE_AFTER_MS = 2_000;

export interface Stop {
  /** Aborted by the first signal; its reason is the INTERRUPTED error. */
  signal: AbortSignal;
  dispose(): void;
}

export interface StopHooks {
  on(sig: NodeJS.Signals, handler: (sig: NodeJS.Signals) => void): unknown;
  off(sig: NodeJS.Signals, handler: (sig: NodeJS.Signals) => void): unknown;
  now(): number;
  exit(code: number): unknown;
}

const PROCESS: StopHooks = {
  on: (s, h) => process.on(s, h), off: (s, h) => process.off(s, h), now: () => performance.now(), exit: (c) => process.exit(c),
};

export function listenForStop(hooks: StopHooks = PROCESS): Stop {
  const ac = new AbortController();
  let first: number | null = null;
  const onSignal = (sig: NodeJS.Signals) => {
    if (first === null) {
      first = hooks.now();
      ac.abort(new CroftError("INTERRUPTED", {
        message: `the run was stopped by ${sig}`,
        hint: "steps that had not committed saved nothing and their cursors did not move; run again to finish",
      }));
    } else if (sig === "SIGINT" && hooks.now() - first >= FORCE_AFTER_MS) {
      hooks.exit(130);
    }
  };
  const listened = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const s of listened) hooks.on(s, onSignal);
  return { signal: ac.signal, dispose: () => { for (const s of listened) hooks.off(s, onSignal); } };
}

/** How long a stopped run gives the lake for all of its ending, so that the whole run ends within a 30 s stop grace. */
export const STOPPED_END_MS = 6_000;

/**
 * The pieces of a run's ending that ask something of the lake, one after another. Once a stop is `ms` old (or `ms` after
 * a piece began, where the stop came before the ending) nothing more is waited for: a piece that had not answered is left
 * running, and each later one is not started, unless it says to be (the lease is given up whether or not it is heard).
 * `left`: whether something is already left unanswered.
 */
export function stoppedEnding(stop: AbortSignal | undefined, o: { left?: () => boolean; onLeft?: () => void; ms?: number } = {}) {
  const ms = o.ms ?? STOPPED_END_MS;
  let left = false;
  let until: number | null = null;
  return async <T>(piece: () => Promise<T>, then: { anyway?: boolean } = {}): Promise<{ value: T } | null> => {
    if (left || (stop?.aborted && o.left?.())) {
      if (then.anyway) piece().catch(() => {});
      return null;
    }
    const work = piece();
    if (!stop) return { value: await work };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let begin = () => {};
    const late = new Promise<null>((resolve) => {
      begin = () => {
        until ??= performance.now() + ms;
        timer = setTimeout(resolve, Math.max(0, until - performance.now()), null);
      };
      if (stop.aborted) begin();
      else stop.addEventListener("abort", begin, { once: true });
    });
    try {
      const done = await Promise.race([work.then((value) => ({ value })), late]);
      if (!done) {
        left = true;
        work.catch(() => {});
        o.onLeft?.();
      }
      return done;
    } finally {
      clearTimeout(timer);
      stop.removeEventListener("abort", begin);
    }
  };
}
