// Jobs that are overdue (DESIGN.md D216): a job of croft.json with "overdueAfterHours" that has had no good run for longer.
// Nothing runs by itself to notice a job that stopped running, so every run and croft status say it, from the run
// history, which in a lake project holds every machine's runs.
import { problem } from "../core/errors.ts";
import { formatInstant, spanText } from "../core/time.ts";
import type { Problem } from "../core/types.ts";
import type { RunsDb } from "../history/runs-db.ts";
import type { CroftConfig } from "../project/root.ts";

const HOUR_MS = 3_600_000;

/** One warning per overdue job. A job that never ran is not overdue: there is nothing to measure from. */
export function overdueJobs(config: Pick<CroftConfig, "jobs" | "timezone">, runs: Pick<RunsDb, "jobTimes">, now: Date): Problem[] {
  const out: Problem[] = [];
  for (const [job, { overdueAfterHours: hours }] of Object.entries(config.jobs)) {
    if (hours === undefined) continue;
    const times = runs.jobTimes(job);
    if (!times) continue;
    const since = times.lastGood ?? times.first;
    const age = now.getTime() - Date.parse(since);
    if (!(age > hours * HOUR_MS)) continue;
    const at = formatInstant(new Date(since), config.timezone);
    out.push({
      ...problem("JOB_OVERDUE", {
        message: times.lastGood !== null ? `job ${job} last had a good run ${spanText(age)} ago (${at}); croft.json expects one every ${hours} h`
          : `job ${job} has had no good run since it first ran ${spanText(age)} ago (${at}); croft.json expects one every ${hours} h`,
        hint: `croft logs --runs lists the runs; check that whatever starts croft run --unattended --job ${job} still does`,
        fix: { kind: "command", description: "list recent runs", command: "croft logs --runs" },
        details: { job, lastGoodAt: times.lastGood === null ? null : at, overdueAfterHours: hours },
      }),
      severity: "warning",
    });
  }
  return out;
}
