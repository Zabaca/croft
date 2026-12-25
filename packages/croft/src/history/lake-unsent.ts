// What a command has to say about history it could not put into its lake (history/lake-history.ts, D216). Sends are
// made from many places, some with no result of their own to add a warning to, so they are gathered here and the
// command's result takes them (cli/main.ts, run/runner.ts). No imports of the lake, so that cli/main.ts can reach it.
import { problem } from "../core/errors.ts";
import type { Problem } from "../core/types.ts";

const said: Problem[] = [];

/** `runIds`: the records the lake would not take; none when nothing at all was sent. */
export function sayUnsent(why: string, runIds: readonly string[] = []): void {
  const one = runIds.length === 1;
  said.push(problem("LAKE_HISTORY_UNSENT", {
    message: runIds.length
      ? `${one ? `run ${runIds[0]}` : `${runIds.length} runs`} could not be written into the lake's history, so other machines do not see ${one ? "it" : "them"}; nothing else is held back: ${why}`
      : `this machine's history did not reach the lake, so other machines do not see what it did here: ${why}`,
    hint: runIds.length
      ? "croft tries again once a day while the lake takes its other records; if this stays, croft doctor, and report it with the reason"
      : "the next croft command here that writes the lake tries again; if this stays, croft doctor, and report it with the reason",
    fix: { kind: "manual", description: "read the reason; croft doctor checks the lake" },
    details: runIds.length ? { runIds: runIds.slice(0, 20), count: runIds.length, reason: why } : { reason: why },
  }));
}

export const takeUnsent = (): Problem[] => said.splice(0);
