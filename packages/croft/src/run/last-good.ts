// `allowFailure: true` on an ingest (DESIGN.md §8 "A source that may fail"): which failures it covers, what the
// warning says, and when the ingest last loaded well, which is how old the data its readers use is.
//
// The warehouse remembers that instant, since it travels with the data and runs.sqlite may not: `_croft.meta`, one
// row `last_good:<asset>`, written in the transaction of a load's last commit. A table that was removed or built
// from scratch since holds `reset:<instant>` there instead, and only a load after that instant counts: rows a first
// load saved in parts before it failed are no good load. An ingest that had no allowFailure while it loaded has no
// row, and its successful steps in runs.sqlite say when.
import { problem } from "../core/errors.ts";
import { formatInstant, parseInstant, spanWords } from "../core/time.ts";
import type { Problem, Sql, StepResult, Warehouse } from "../core/types.ts";
import { bookkeepingOf } from "../db/bookkeeping.ts";
import { hasState } from "../db/state.ts";
import type { RunsDb } from "../history/runs-db.ts";
import { readTableSchema } from "../load/evolve.ts";

export type LastGood = NonNullable<StepResult["usingLastGood"]>;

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

/** The prefix of the `_croft.meta` rows that hold it (croft move-to-lake takes them along, db/lake-move.ts). */
export const LAST_GOOD_KEY = "last_good:";
const keyOf = (asset: string) => `${LAST_GOOD_KEY}${asset}`;
const GOOD = "good:";
const RESET = "reset:";

async function readMark(db: Sql, asset: string): Promise<string | null> {
  const [m] = await db.all<{ v: string | null }>(`SELECT value AS v FROM _croft.meta WHERE key = $1`, [keyOf(asset)]);
  return m?.v ?? null;
}

async function writeMark(tx: Sql, asset: string, value: string): Promise<void> {
  await (await bookkeepingOf(tx)).upsert("meta", { key: "$1", value: "$2" }, [keyOf(asset), value]);
}

/** A load of the asset ended well at `at`: written with its last commit. */
export async function markLastGood(tx: Sql, asset: string, at: string): Promise<void> {
  await writeMark(tx, asset, `${GOOD}${at}`);
}

/** The asset's table was removed or is being built from scratch: no load before now is one to fall back on. */
export async function resetLastGood(tx: Sql, asset: string, at: string): Promise<void> {
  await writeMark(tx, asset, `${RESET}${at}`);
}

/** `croft rename`: the record goes with the table, and the old name starts over. */
export async function renameLastGood(tx: Sql, from: string, to: string, at: string): Promise<void> {
  const mark = await readMark(tx, from);
  if (mark === null) return;
  await writeMark(tx, to, mark);
  await resetLastGood(tx, from, at);
}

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
 * When the asset last loaded well, as an ISO instant; null when its table has no good load to fall back on (never
 * loaded, deleted, or only partly built). Read under a short read lease.
 */
export async function lastGoodLoad(warehouse: Warehouse, runs: Pick<RunsDb, "sqlite">, asset: string): Promise<string | null> {
  return warehouse.read(async (db) => {
    if (!(await hasState(db))) return null;
    const [recorded] = await db.all<{ n: number }>(`SELECT 1 AS n FROM _croft.assets WHERE name = $1`, [asset]);
    if (!recorded || !(await readTableSchema(db, asset))) return null;
    const mark = await readMark(db, asset);
    const good = mark?.startsWith(GOOD) ? mark.slice(GOOD.length) : null;
    const reset = mark?.startsWith(RESET) ? mark.slice(RESET.length) : null;
    // A later successful step (a check that found no new file, a load while allowFailure was off) is newer news.
    return lastLoadStep(runs, asset, good ?? reset) ?? good;
  }, { purpose: `find the last good load of ${asset}` });
}

/** How old the data is, at `now`. */
export function lastGoodAt(loadedAt: string, timezone: string, now: Date): LastGood {
  const ms = Number(parseInstant(loadedAt) / 1000n);
  return { loadedAt: formatInstant(loadedAt, timezone), ageSeconds: Math.max(0, Math.round((now.getTime() - ms) / 1000)) };
}

/** SOURCE_FAILED, the warning of a failure that was allowed: the source, why, and how old the data in use is. */
export function sourceFailed(o: { asset: string; file?: string; runId?: string; error: Problem; used: LastGood }): Problem {
  const { asset, error, used } = o;
  const why = error.message.replace(/\s+/g, " ").trim();
  return problem("SOURCE_FAILED", {
    asset, ...(o.file ? { file: o.file } : {}), ...(o.runId ? { runId: o.runId } : {}),
    message: `${asset} failed (${error.code}: ${why}); it may fail, so what reads it uses its data from ${used.loadedAt} (${spanWords(used.ageSeconds)} old)`,
    hint: `croft logs ${asset} --failed shows why; once the source answers, croft run ${asset} loads it and updates what reads it`,
    effect: error.effect ?? `${asset}'s table holds what its last good load saved`,
    fix: { kind: "manual", description: `check the source of ${asset}, then croft run ${asset}` },
    details: {
      cause: error.code, loadedAt: used.loadedAt, ageSeconds: used.ageSeconds,
      ...(error.details?.savedRows !== undefined ? { savedRows: error.details.savedRows } : {}),
    },
  });
}
