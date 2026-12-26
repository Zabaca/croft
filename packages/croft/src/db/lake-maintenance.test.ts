// A lake's maintenance (db/lake-maintenance.ts; DESIGN.md D149 to D152; option 07, slice 3). First the promise as a pure function over literal
// snapshots; then the steps against a real lake.
import { describe, expect, test } from "bun:test";
import { isTransientStorage, planExpiry, type SnapshotInfo, WINDOW_SKEW_MS } from "./lake-maintenance.ts";

const DAY = 86_400_000;
const NOW = new Date("2026-11-02T12:00:00Z");
const ago = (days: number): number => NOW.getTime() - days * DAY;

/** A snapshot with its changes written the way `to_json(changes)` prints them. */
const snap = (id: number, days: number): SnapshotInfo => ({ id, ms: ago(days) });

describe("the promise: 30 days, and no more", () => {
  test("every snapshot older than the window goes, but the newest before it and the newest of all", () => {
    const plan = planExpiry([snap(1, 90), snap(2, 60), snap(3, 45), snap(4, 31), snap(5, 10), snap(6, 1)], { now: NOW });
    expect(plan.expire).toEqual([1, 2, 3]);
    // 4 is the state of every table when the window began; 5 and 6 are the window.
    expect(plan.because).toEqual({ window: 2, windowStart: 1, pinned: 0, latest: 1 });
    expect([plan.total, plan.kept]).toEqual([6, 3]);
  });

  test("a lake nobody has written for months keeps its newest snapshot alone", () => {
    expect(planExpiry([snap(1, 200), snap(2, 150), snap(3, 90)], { now: NOW }).expire).toEqual([1, 2]);
    expect(planExpiry([], { now: NOW }).expire).toEqual([]);
  });

  test("a snapshot a trash file of this machine pins stays", () => {
    const snaps = [snap(1, 90), snap(2, 60), snap(3, 45), snap(4, 1)];
    expect(planExpiry(snaps, { now: NOW }).expire).toEqual([1, 2]);
    const pinned = planExpiry(snaps, { now: NOW, pins: [2, 99] });
    expect(pinned.expire).toEqual([1]);
    expect(pinned.because.pinned).toBe(1);
  });
});

describe("the edge of the window", () => {
  test("is an hour wider than 30 days, so a clock a little off does not move it", () => {
    expect(WINDOW_SKEW_MS).toBe(3_600_000);
    const inside = snap(2, 30 + 0.5 / 24); // 30 days and half an hour old
    const outside = snap(1, 30 + 2 / 24); // 30 days and two hours old
    const plan = planExpiry([outside, inside, snap(3, 1)], { now: NOW });
    expect(plan.because.window).toBe(2); // the half hour past 30 days is still the window
    expect(plan.expire).toEqual([]); // and the older one is the state when the window began
  });
});

describe("a failure worth trying again", () => {
  test("a server error, a slowdown and a dropped connection are; a refusal is not", () => {
    expect(isTransientStorage(new Error("HTTP Error: Request returned HTTP 500 for HTTP POST to 'http://127.0.0.1:1/lakeb/?delete='"))).toBe(true);
    expect(isTransientStorage(new Error("HTTP Error: Request returned HTTP 503 for HTTP DELETE to 'https://x/y'"))).toBe(true);
    expect(isTransientStorage(new Error("<Error><Code>SlowDown</Code>"))).toBe(true);
    expect(isTransientStorage(new Error("server closed the connection unexpectedly"))).toBe(true);
    expect(isTransientStorage(new Error("HTTP Error: Request returned HTTP 403 for HTTP POST to 'https://x/y'"))).toBe(false);
    expect(isTransientStorage(new Error("Catalog Error: Table with name x does not exist"))).toBe(false);
  });
});
