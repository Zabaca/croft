// What a process does once it has lost a lake's lease (db/lake-lease.ts, DESIGN.md D215). No imports, so that cli/main.ts
// can reach it without loading anything of the lake.

/** The state folders whose lease this command lost. It does not take the lake again, whoever in it asks: what it has
 *  read, and what a person said yes to, are from before another machine could write. */
export const lostLeases = new Map<string, Error>();

/** Set once a command stopped waiting for a lake that did not answer its stop (db/warehouse.ts, run/runner.ts): what it
 *  waited for is left running, and only the process's end ends it. */
export const leftBehind = { lake: false };

/** The writes of this command that the lake has (`landed`), and those whose commit was sent and not answered (`pending`), by
 *  their names ("ingest orders"). From either on, nothing croft says may claim that nothing was written (db/warehouse.ts). */
const commits = new Map<string, { landed: Set<string>; pending: Set<string> }>();

/** The record of one project's writes, by its state folder. */
export function commitsOf(stateDir: string): { landed: Set<string>; pending: Set<string> } {
  let of = commits.get(stateDir);
  if (!of) commits.set(stateDir, of = { landed: new Set(), pending: new Set() });
  return of;
}

/** `unknown` where a commit was not answered. A record of a run or of the lease is not a write of the command's. */
export function writtenSoFar(stateDir: string): { written: "no" | "yes" | "unknown"; writes: string[] } {
  const { landed, pending } = commitsOf(stateDir);
  const writes = [...new Set([...landed, ...pending])];
  return { written: pending.size ? "unknown" : landed.size ? "yes" : "no", writes };
}

/** What a command that wrote, or may have, says first: an alert cuts its message short. */
export function writtenWords({ written, writes }: ReturnType<typeof writtenSoFar>): string {
  const named = writes.length > 3 ? `${writes.slice(0, 2).join(", ")} and ${writes.length - 2} more` : writes.join(", ");
  return `${written === "unknown" ? "may have been written" : "already written"} (${named}): look with croft status before running again`;
}

/** Why running again is not always right after a write: what a load remembers is committed with its rows. */
export const RUN_AGAIN = "croft status shows what each asset holds. Running again adds nothing twice to an asset with a saved position (incremental) or a key, to a replace or to a SQL transform; an append with neither loads its rows again, so run it only if its load is not there";

/** A process that runs one command after another (croft's tests) forgets them as the next one starts. */
export const forgetLostLeases = (): void => {
  lostLeases.clear();
  leftBehind.lake = false;
  commits.clear();
};

/**
 * What ends this process when a command that lost the lake has not ended by itself: a database step whose packets are
 * dropped never returns, and nothing in the process can stop it. Armed by the croft bin only, so a program that embeds
 * croft is never ended. The keeper is the second way, for a process too busy to run a timer: it kills this one after
 * twice as long (lake-lease-keeper.ts).
 */
export interface Ender {
  end(error: Error): void;
}

let ender: Ender | null = null;
export const armEnder = (e: Ender | null): void => { ender = e; };
export const armedEnder = (): Ender | null => ender;
