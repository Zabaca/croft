# AFTER_FAILED: the after command of an unattended run failed

croft.json's "after" (or a job's own, croft docs unattended) runs after a good croft run --unattended, and this time
it did not finish well. The run is not good: it exits 1, an alert goes out, no ping is sent, and croft does not try
the command again. The run's data is committed and stays. The message says how:
- could not start: the program is not on PATH, a secret after.secrets names is not set, or the file is not executable;
- exited with a status, or was stopped by a signal;
- did not finish within its time limit (after.timeout, 30m by default), and was stopped with everything it started.

details: command, reason, status (of an exit), log (the file with what it printed, under .croft/logs/<runId>/).
What it printed is on the machine only, never in the alert. croft logs <runId> shows it, and croft status says that the
last after command failed until one finishes. Both also report one that never finished as far as croft saw
(details.reason "never_finished"): croft was killed or the machine went down while it ran, and no alert went out.

It works by hand and fails here? By hand it has your shell's variables. Here it gets only what a program needs to run
and the names in after.secrets (croft docs unattended), and the log of a failed one names what was left out (the first
20, .env's names and the SSH, git and proxy variables first).

What to do: read it, fix the command or what it needs, then run the job again (croft run --unattended, with
--job if it has one), or run the command by hand from the project folder. A command that publishes should be safe to
run twice.
