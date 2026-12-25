// What a process does once it has lost a lake's lease (db/lake-lease.ts, DESIGN.md D215). No imports, so that cli/main.ts
// can reach it without loading anything of the lake.

/** The state folders whose lease this command lost. It does not take the lake again, whoever in it asks: what it has
 *  read, and what a person said yes to, are from before another machine could write. */
export const lostLeases = new Map<string, Error>();

/** Set once a command stopped waiting for a lake that did not answer its stop (db/warehouse.ts, run/runner.ts): what it
 *  waited for is left running, and only the process's end ends it. */
export const leftBehind = { lake: false };

/** A process that runs one command after another (croft's tests) forgets them as the next one starts. */
export const forgetLostLeases = (): void => {
  lostLeases.clear();
  leftBehind.lake = false;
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
