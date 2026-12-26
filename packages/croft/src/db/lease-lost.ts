// What a process does once it has lost a lake's lease (db/lake-lease.ts, DESIGN.md D215). Nothing of croft is imported, so
// that cli/main.ts can reach it without loading anything of the lake.
import { realpathSync } from "node:fs";

/** The state folders whose lease this command lost. It does not take the lake again, whoever in it asks: what it has
 *  read, and what a person said yes to, are from before another machine could write. */
export const lostLeases = new Map<string, Error>();

/** Set once a command stopped waiting for a lake that did not answer its stop (db/warehouse.ts, run/runner.ts): what it
 *  waited for is left running, and only the process's end ends it. */
export const leftBehind = { lake: false };

/** One commit of a write: its name ("ingest orders"), and the asset whose rows a second run would add again. */
export interface Written { label: string; again: string | null }

/**
 * The commits of this command the lake has, and those sent and never confirmed, by project (the state folder). Once
 * either holds anything, nothing croft says may claim that nothing was written. A commit not found is still not
 * confirmed: the catalog may be working on it, so only an answer takes it out (db/warehouse.ts).
 */
const commits = new Map<string, { landed: Written[]; pending: Set<Written> }>();
function commitsOf(stateDir: string): { landed: Written[]; pending: Set<Written> } {
  // The warehouse names the folder by its real path, the lease as the project does: through a link they differ.
  let key = stateDir;
  try {
    key = realpathSync.native(stateDir);
  } catch {
    // Not made yet: nothing was written from it.
  }
  let of = commits.get(key);
  if (!of) commits.set(key, of = { landed: [], pending: new Set() });
  return of;
}

export function commitSent(stateDir: string, label: string, again: string | null): Written {
  const sent = { label, again };
  commitsOf(stateDir).pending.add(sent);
  return sent;
}

/** Answered with a refusal or a conflict: this one did not land. */
export function commitRefused(stateDir: string, sent: Written): void {
  commitsOf(stateDir).pending.delete(sent);
}

/** The write is in the lake, so an earlier try of it that was never answered no longer leaves it unknown. That earlier try
 *  may have landed as well: db/warehouse.ts tries again only where a second copy adds nothing. */
export function commitLanded(stateDir: string, write: Written): void {
  const of = commitsOf(stateDir);
  for (const p of of.pending) if (p.label === write.label) of.pending.delete(p);
  of.landed.push({ label: write.label, again: write.again });
}

export interface WrittenSoFar {
  /** `unknown` where a commit was sent and never confirmed. */
  written: "no" | "yes" | "unknown";
  writes: string[];
  /** The assets among them that a second run loads again: appends with no saved position. */
  loadsAgain?: string[];
}

export function writtenSoFar(stateDir: string): WrittenSoFar {
  const { landed, pending } = commitsOf(stateDir);
  const all = [...landed, ...pending];
  const again = [...new Set(all.flatMap((w) => w.again ?? []))];
  return {
    written: pending.size ? "unknown" : landed.length ? "yes" : "no", writes: [...new Set(all.map((w) => w.label))],
    ...(again.length ? { loadsAgain: again } : {}),
  };
}

/** What a command that wrote, or may have, says first: an alert cuts its message short. */
export function writtenWords({ written, writes }: Pick<WrittenSoFar, "written" | "writes">): string {
  const named = writes.length > 3 ? `${writes.slice(0, 2).join(", ")} and ${writes.length - 2} more` : writes.join(", ");
  return `${written === "unknown" ? "may have been written" : "already written"} (${named}): look with croft status before running again`;
}

/** Why running again is not always right after a write: what a load remembers is committed with its rows. */
export const RUN_AGAIN = "croft status shows what each asset holds. Running again adds nothing twice where an asset has a saved position (incremental), merges by key, replaces its table or is a SQL transform; an append with no saved position loads its rows again, so run it only if its load is not there";

/** The hint of an error that follows such a write: the assets a second run doubles first, by name. */
export function runAgainHint(loadsAgain: readonly string[] | undefined): string {
  if (!loadsAgain?.length) return RUN_AGAIN;
  return `the next run of ${loadsAgain.join(", ")} loads its rows again (an append with no saved position). ${RUN_AGAIN}`;
}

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
