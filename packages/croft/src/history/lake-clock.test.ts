// A time another machine wrote that is ahead of this one's clock (history/lake-history.ts, D216): a machine's clock can
// be wrong by months, and what it wrote stays in the lake.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { believable, maintenanceDue, mergeClock, readState, type SharedClock, writeState } from "../db/lake-maintenance-state.ts";
import { overdueJobs } from "../schedule/overdue.ts";
import { Confirmations, CONFIRMATION_TTL_MS } from "../safety/confirm.ts";
import { applyHistory, type LakeRun } from "./lake-history.ts";
import { RunsDb } from "./runs-db.ts";

const NOW = new Date("2026-06-30T12:00:00.000Z");
const FAR = new Date(NOW.getTime() + 400 * 86_400_000).toISOString();
const DAY_AGO = new Date(NOW.getTime() - 86_400_000).toISOString();

test("a clock written by a machine far ahead holds no pass back; a few minutes' difference is believed", () => {
  const ahead: SharedClock = { baselineAt: DAY_AGO, lastAttemptAt: FAR, lastOkAt: FAR, last: null, lastError: null };
  expect(believable(ahead, NOW)).toEqual({ baselineAt: DAY_AGO, lastAttemptAt: null, lastOkAt: null, last: null, lastError: null });
  const soon = new Date(NOW.getTime() + 60_000).toISOString();
  expect(believable({ ...ahead, lastAttemptAt: soon, lastOkAt: soon }, NOW).lastOkAt).toBe(soon);
  // A pass made here, by hand, is then the last one.
  const mine: SharedClock = { baselineAt: DAY_AGO, lastAttemptAt: NOW.toISOString(), lastOkAt: NOW.toISOString(), last: null, lastError: null };
  expect(mergeClock(believable(ahead, NOW), mine).lastOkAt).toBe(NOW.toISOString());
  const cfg = { enabled: true, everyHours: 24 };
  expect(maintenanceDue({ ...believable(ahead, NOW), running: null, spawnedAt: null }, cfg, NOW).due).toBe(true);
});

test("a run, its requests and a token from a machine far ahead count as of now", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "croft-clock-"));
  const db = RunsDb.open(stateDir, { now: () => NOW });
  try {
    writeState(db, { baselineAt: DAY_AGO, lastAttemptAt: FAR, lastOkAt: FAR, last: null, lastError: null, running: null, spawnedAt: null });
    const record: LakeRun = {
      run: { id: "r_1", job: "nightly", trigger: "unattended", human: false, argv: ["run"], pid: null, procStart: null, bootId: null, startedAt: FAR, finishedAt: FAR, status: "succeeded", summary: null },
      steps: [{ runId: "r_1", asset: "a", attempt: 1, status: "ok", reason: "requested", startedAt: FAR, finishedAt: FAR, rowsIn: 1, added: 1, updated: 0, error: null, codeHash: null, logPath: null }],
      logs: {}, requests: [["api.test", FAR.slice(0, 16), 2]],
    };
    const token = { token: "c_bbbbbb", command: "croft delete a", impact: "{}", impact_hash: "h", created_at: FAR, expires_at: FAR, used_at: null };
    applyHistory(db, stateDir, { runs: [{ rev: "x", record }], confirmations: [token], clock: { baselineAt: DAY_AGO, lastAttemptAt: FAR, lastOkAt: FAR, last: null, lastError: null } });
    expect(db.getRun("r_1")!.finishedAt).toBe(NOW.toISOString());
    // And a fresh machine takes none of the lake's future stamps.
    const fresh = mkdtempSync(join(tmpdir(), "croft-clock-"));
    const other = RunsDb.open(fresh, { now: () => NOW });
    applyHistory(other, fresh, { runs: [], confirmations: [], clock: { baselineAt: DAY_AGO, lastAttemptAt: FAR, lastOkAt: FAR, last: null, lastError: null } });
    expect([readState(other)!.lastOkAt, readState(other)!.lastAttemptAt]).toEqual([null, null]);
    other.close();
    rmSync(fresh, { recursive: true, force: true });
    expect(db.stepsFor("r_1")[0]!.finishedAt).toBe(NOW.toISOString());
    // An hour after it, the job is overdue by the hour croft.json allows it, not in 400 days.
    const later = new Date(NOW.getTime() + 2 * 3_600_000);
    expect(overdueJobs({ jobs: { nightly: { overdueAfterHours: 1 } }, timezone: "UTC" }, db, later)).toHaveLength(1);
    const requests = db.sqlite.query("SELECT at FROM http_requests").all() as { at: string }[];
    expect(requests.map((r) => r.at.slice(0, 16))).toEqual([NOW.toISOString().slice(0, 16), NOW.toISOString().slice(0, 16)]);
    expect(new Confirmations(db).get("c_bbbbbb")!.expiresAt).toBe(new Date(NOW.getTime() + CONFIRMATION_TTL_MS).toISOString());
    // This machine's own stamps stay; a pass is due all the same.
    expect(maintenanceDue(readState(db), { enabled: true, everyHours: 24 }, new Date(NOW.getTime() + 2 * 86_400_000)).due).toBe(true);
  } finally {
    db.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("what another machine wrote is read by this one's clock: a request and a token from the lake's, moved by how far this one is off", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "croft-clock-"));
  // This machine is two hours behind the lake.
  const mine = new Date(NOW.getTime() - 2 * 3_600_000);
  const db = RunsDb.open(stateDir, { now: () => mine });
  try {
    const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();
    const token = (name: string, minutes: number) => ({ token: name, command: `croft delete ${name}`, impact: "{}", impact_hash: "h", created_at: ago(minutes), expires_at: ago(minutes - 15), used_at: null });
    applyHistory(db, stateDir, { runs: [], confirmations: [token("c_01d01d", 20), token("c_0ee0ee", 5)], clock: null, skewMs: 2 * 3_600_000 });
    const left = (name: string) => Date.parse(new Confirmations(db).get(name)!.expiresAt) - mine.getTime();
    // timing-gap: minutes left on a token, computed from stamps.
    expect([left("c_01d01d") < 0, left("c_0ee0ee")]).toEqual([true, 10 * 60_000]);
  } finally {
    db.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});
