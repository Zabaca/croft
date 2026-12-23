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
