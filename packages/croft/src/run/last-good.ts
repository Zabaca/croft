// `allowFailure: true` on an ingest (DESIGN.md §8 "A source that may fail"): which failures it covers, what the
// warning says, and whether the ingest's table is a whole load its readers may use.
//
// The warehouse remembers that, since it travels with the data and runs.sqlite may not: `_croft.meta`, one row
// `last_good:<asset>` (Mark), written in the transaction of a load's commits, kept in the trash with the table and
// restored from there. A table is good to read when nothing was written to it after the last load that ended well
// (_croft.assets.last_loaded_at against that load): rows a load saved in parts before it failed are never mixed in,
// whichever attempt or run saved them.
import { problem } from "../core/errors.ts";
import { formatInstant, parseInstant, spanText } from "../core/time.ts";
import type { Problem, Sql, UsingLastGood, Warehouse } from "../core/types.ts";
import { bookkeepingOf } from "../db/bookkeeping.ts";
import { hasState } from "../db/state.ts";
import type { RunsDb, StepRecord } from "../history/runs-db.ts";
import { readTableSchema } from "../load/evolve.ts";

/**
 * Whether a failure is the source's, which waiting or the source's owner fixes: no answer, a 5xx or 429, a refused
 * credential, a body that is not the JSON it should be, or the asset's own code saying so
 * (fail("SOURCE_UNAVAILABLE")). Never hidden: the data's (CHECK_FAILED, SHRINK_GUARD, a type that changed), and what
 * a change to the project fixes (its code, a missing secret, croft.json, and the 4xx answers that say the request
 * itself is wrong, such as a 404 or a 400). Nor a load whose rows came out of order before the source failed
 * (details.lateRows): it lost rows the next run does not fetch.
 */
export function isSourceFailure(p: Problem): boolean {
  if (p.details?.lateRows !== undefined) return false;
  if (p.code === "HTTP_BUDGET_SPENT" || p.code === "TIMEOUT" || p.code === "SOURCE_UNAVAILABLE") return true;
  if (p.code !== "HTTP_ERROR") return false;
  const { reason, status } = (p.details ?? {}) as { reason?: unknown; status?: unknown };
  if (reason === "network" || reason === "timeout" || reason === "invalid_json") return true;
  return reason === "status" && typeof status === "number" && (SOURCE_STATUSES.has(status) || status >= 500);
}

/** The 4xx answers that are about the account or the moment, not the request: a revoked key, a lapsed plan, a wait. */
const SOURCE_STATUSES = new Set([401, 402, 403, 408, 429]);

/** The prefix of the `_croft.meta` rows (croft move-to-lake takes them along, db/lake-move.ts). */
export const LAST_GOOD_KEY = "last_good:";
const keyOf = (asset: string) => `${LAST_GOOD_KEY}${asset}`;

/** A row's value, as JSON. */
export interface Mark {
  /** The stamp of the last commit of a load that ended well. */
  good?: string;
  /** The table was removed, began again or was put back then: run history from before it says nothing of it. */
  since?: string;
  /** The ingest had allowFailure when it last wrote the table. */
  mayFail?: true;
}

export function parseMark(value: string | null | undefined): Mark | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as Mark;
  } catch {
    return null;
  }
}

async function readMark(db: Sql, asset: string): Promise<Mark | null> {
  const [m] = await db.all<{ v: string | null }>(`SELECT value AS v FROM _croft.meta WHERE key = $1`, [keyOf(asset)]);
  return parseMark(m?.v);
}

async function writeMark(tx: Sql, asset: string, mark: Mark): Promise<void> {
  await (await bookkeepingOf(tx)).upsert("meta", { key: "$1", value: "$2" }, [keyOf(asset), JSON.stringify(mark)]);
}

/**
 * A commit of the asset's load, stamped `at`. `unfinished`: a part of a load that goes on, so the last good load stays
 * the one before. An ingest that never had allowFailure gets no row.
 */
export async function markLoad(tx: Sql, asset: string, at: string, o: { mayFail: boolean; unfinished: boolean }): Promise<void> {
  const prev = await readMark(tx, asset);
  if (!o.mayFail && !prev) return;
  const kept: Mark = o.unfinished ? { ...prev } : { good: at };
  delete kept.mayFail;
  await writeMark(tx, asset, o.mayFail ? { ...kept, mayFail: true } : kept);
}

/** The asset's table was removed or is being built from scratch: no load before now is one to fall back on. */
export async function resetLastGood(tx: Sql, asset: string, at: string): Promise<void> {
  const prev = await readMark(tx, asset);
  await writeMark(tx, asset, { since: at, ...(prev?.mayFail ? { mayFail: true } : {}) });
}

/** A whole table put back from the trash, with the row the trash kept of it; null when it kept none, so whether
 *  its load had ended is not known. */
export async function restoreLastGood(tx: Sql, asset: string, kept: Mark | null, at: string): Promise<void> {
  const mayFail = kept?.mayFail ?? (await readMark(tx, asset))?.mayFail;
  await writeMark(tx, asset, { ...(kept?.good ? { good: kept.good } : {}), since: at, ...(mayFail ? { mayFail: true } : {}) });
}

/** `croft rename`: the record goes with the table, and the old name starts over. */
export async function renameLastGood(tx: Sql, from: string, to: string, at: string): Promise<void> {
  const mark = await readMark(tx, from);
  if (mark === null) return;
  await writeMark(tx, to, mark);
  await writeMark(tx, from, { since: at });
}

const later = (a: string | null | undefined, b: string | null | undefined): string | null =>
  !a ? b ?? null : !b ? a : parseInstant(a) >= parseInstant(b) ? a : b;

/** The finish of the asset's latest successful step later than `after`, from runs.sqlite; null without one.
 *  `croft delete` and `restore` record ok steps that load nothing, and reconcile records a killed load that saved
 *  only part of its rows as ok. */
function lastLoadStep(runs: Pick<RunsDb, "sqlite">, asset: string, after: string | null): string | null {
  const steps = runs.sqlite
    .query(`SELECT reason, finished_at FROM steps WHERE asset = ? AND status IN ('ok', 'unchanged') AND finished_at IS NOT NULL
            ORDER BY finished_at DESC`)
    .all(asset) as { reason: string | null; finished_at: string }[];
  for (const s of steps) {
    if (after !== null && Date.parse(s.finished_at) <= Date.parse(after)) return null;
    if (s.reason === "deleted") return null;
    if (s.reason === "deleted rows" || s.reason === "restored" || s.reason?.includes("did not finish")) continue;
    return s.finished_at;
  }
  return null;
}

/**
 * What the ingest's table is to whatever reads it.
 * - absent: there is no table.
 * - none: no load of it that ended well is on record.
 * - partial: one is, and the table was written after it by a load that did not finish.
 * - good: the table is the load of `loadedAt`.
 */
export type LoadState = { mayFail: boolean } & ({ kind: "absent" | "none" } | { kind: "partial" | "good"; loadedAt: string });

/** Read under a short read lease. */
export async function loadState(warehouse: Warehouse, runs: Pick<RunsDb, "sqlite">, asset: string, signal?: AbortSignal): Promise<LoadState> {
  return warehouse.read(async (db): Promise<LoadState> => {
    if (!(await hasState(db))) return { kind: "absent", mayFail: false };
    const mark = await readMark(db, asset);
    const mayFail = mark?.mayFail === true;
    const [recorded] = await db.all<{ us: number | bigint | null }>(`SELECT epoch_us(last_loaded_at) AS us FROM _croft.assets WHERE name = $1`, [asset]);
    if (!recorded || !(await readTableSchema(db, asset))) return { kind: "absent", mayFail };
    // A successful step later than the record (a check that found no new file, a load of an ingest with no record) is newer news.
    const loadedAt = later(mark?.good, lastLoadStep(runs, asset, later(mark?.good, mark?.since)));
    if (loadedAt === null) return { kind: "none", mayFail };
    // To the millisecond, as run history keeps a step's finish.
    const written = recorded.us === null ? null : BigInt(recorded.us) / 1000n;
    return { kind: written !== null && written > parseInstant(loadedAt) / 1000n ? "partial" : "good", loadedAt, mayFail };
  }, { purpose: `find the last good load of ${asset}`, ...(signal ? { signal } : {}) });
}

/** The asset's latest step that says how a load of it ended (not a skip, a restore or a delete of rows). */
export function latestLoad(runs: RunsDb, asset: string): StepRecord | null {
  const row = runs.sqlite
    .query(`SELECT run_id, attempt FROM steps WHERE asset = ? AND status != 'skipped' AND coalesce(reason, '') NOT IN ('restored', 'deleted rows')
            ORDER BY started_at DESC, attempt DESC LIMIT 1`)
    .get(asset) as { run_id: string; attempt: number } | null;
  return row ? runs.stepsFor(row.run_id).find((s) => s.asset === asset && s.attempt === row.attempt) ?? null : null;
}

/** `details.usingLastGood` of a failed step's error (run/runner.ts records it), null for every other error. */
export function usingLastGoodOf(error: Problem | null | undefined): UsingLastGood | null {
  const u = error?.details?.usingLastGood as Partial<UsingLastGood> | undefined;
  return typeof u?.loadedAt === "string" && typeof u.ageSeconds === "number" ? { loadedAt: u.loadedAt, ageSeconds: u.ageSeconds } : null;
}

/** NO_GOOD_LOAD: the table is not one to build from, so what reads it keeps what it was built on. */
export function noGoodLoad(o: { asset: string; file?: string; runId?: string; state: LoadState; timezone: string; now: Date }): Problem {
  const { asset, state } = o;
  const used = state.kind === "partial" ? lastGoodAt(state.loadedAt, o.timezone, o.now) : null;
  const what = used
    ? `${asset}'s table holds part of a newer load that was saved only in part (its last good load is from ${used.loadedAt}, ${spanText(used.ageSeconds * 1000)} old)`
    : `${asset} has no good load on record, so its table may hold only part of one`;
  return problem("NO_GOOD_LOAD", {
    asset, ...(o.file ? { file: o.file } : {}), ...(o.runId ? { runId: o.runId } : {}),
    message: `${what}; what reads it is not rebuilt and keeps what it was built on`,
    hint: `croft run ${asset} once its source answers; a source gone for good: croft docs NO_GOOD_LOAD (accept the table, or restore an older one)`,
    effect: "what reads it was not rebuilt",
    fix: { kind: "manual", description: `finish a load of ${asset}, or croft docs NO_GOOD_LOAD` },
    ...(used ? { details: { loadedAt: used.loadedAt, ageSeconds: used.ageSeconds } } : {}),
  });
}

/** How old the data is, at `now`. */
export function lastGoodAt(loadedAt: string, timezone: string, now: Date): UsingLastGood {
  const ms = Number(parseInstant(loadedAt) / 1000n);
  return { loadedAt: formatInstant(loadedAt, timezone), ageSeconds: Math.max(0, Math.round((now.getTime() - ms) / 1000)) };
}

/** SOURCE_FAILED, the warning of a failure that was allowed: the source, why, and how old the data in use is. */
export function sourceFailed(o: { asset: string; file?: string; runId?: string; error: Problem; used: UsingLastGood }): Problem {
  const { asset, error, used } = o;
  const why = error.message.replace(/\s+/g, " ").trim();
  return problem("SOURCE_FAILED", {
    asset, ...(o.file ? { file: o.file } : {}), ...(o.runId ? { runId: o.runId } : {}),
    message: `${asset} failed (${error.code}: ${why}); it may fail, so what reads it uses its data from ${used.loadedAt} (${spanText(used.ageSeconds * 1000)} old)`,
    hint: `croft logs ${asset} --failed shows why; once the source answers, croft run ${asset} loads it and updates what reads it`,
    effect: error.effect ?? `${asset}'s table holds what its last good load saved`,
    fix: { kind: "manual", description: `check the source of ${asset}, then croft run ${asset}` },
    details: {
      cause: error.code, loadedAt: used.loadedAt, ageSeconds: used.ageSeconds,
      ...(error.details?.savedRows !== undefined ? { savedRows: error.details.savedRows } : {}),
    },
  });
}
