# JOB_OVERDUE: a job has had no good run for too long (warning)

A job of croft.json with "overdueAfterHours" (croft docs config) has had no good run for longer than that. A run is
good when it succeeded, its after command included. Only runs made with croft run --unattended --job <name> count, on
any machine of a lake project, on this one otherwise. It is a warning, so the run that says it does not fail for it;
croft status --check, which asks whether all is well, exits 1. A job that has never run is not reported, since there is
nothing to measure from.

details: job, lastGoodAt (null when it has run but never well), overdueAfterHours.

What to do: croft logs --runs lists the runs. If the job's runs fail, croft logs <runId> --failed says why. If there
are none since then, whatever starts the job (cron, CI, a timer on some machine) no longer does.
