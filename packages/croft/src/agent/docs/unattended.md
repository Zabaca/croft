# Unattended runs: croft run from cron or a container, with alerts and a command after it

For a machine nobody watches, which may start empty each time: your own cron line, a container job, CI. croft schedule
(croft docs scheduling) is for your own machine; this is one run, started by something else.

  croft run --unattended
  croft run --unattended --job nightly tag:nightly

It runs in this process (a run off a terminal otherwise detaches), asks nobody anything, waits up to 30 minutes for a
busy asset or database (90 s otherwise), and exits 0 only when the run was good. Nothing that needs a person happens:
a destructive step, or a paid transform past its cost guard, fails the run (and alerts) instead of asking. --due,
--dry-run, --rebuild, --allow-shrink and --follow do not go with it. It approves no code for the croft scheduler.

## croft.json

  "notify": {"webhookSecret": "ALERT_URL", "webhookFormat": "text", "pingSecret": "PING_URL"},
  "after": {"command": ["bun", "scripts/publish.ts"], "timeout": "10m", "secrets": ["DEPLOY_TOKEN"]},
  "jobs": {"nightly": {}, "hourly": {"after": false}}

Addresses that carry a token are secrets: the value of ALERT_URL comes from .env, the shell or secretsFrom (croft docs
secrets), and croft never prints it. notify.webhook still takes an address written in croft.json. Without these keys an
unattended run sends nothing and runs nothing after.

On a server, croft.server.json (CROFT_ENV=server, croft docs config) may hold its own addresses, "after" and "jobs". To
run nothing there, write "after": false, at the top or for a job. A job's "after": null is refused in both files: it
reads as "nothing", but removing a key would run the top-level command.

## The alert

One per run that was not good, also when it stopped before it had a run id: a croft.json that does not validate, a
missing secret, an unreachable lake, a lock that stayed busy, a flag croft refuses. A good run with every source up
sends none.

A good run that went on with older data posts one notice instead: an allowFailure source was down (croft docs
SOURCE_FAILED), or a source (with or without allowFailure) or a transform is held for a long Retry-After or a spent
request budget (croft docs HTTP_WAIT). It goes to the same address. It is not an alert: the run succeeded, pinged and
ran "after". Its title begins "croft OK, old data:" (an alert's begins "croft:"), and its line says which source or
transform is old and since when. In JSON, "outcome" is "old_data" (an alert's is "failed") and "oldSources" is
[{"asset", "kind", "loadedAt", "ageSeconds"}]. croft does not remember that it told you: while it stays down or held,
every run posts it again.

- "webhookFormat": "json" (the default) posts what croft run --json prints, with "text" (one line), "project" and,
  with --job, "job". data.runId is null when there was no run.
- "webhookFormat": "text" posts the title and one line of message as plain text, for services such as ntfy.
- A post that may have arrived is never sent twice. It gets 10 s; only one that could not connect, or was answered 429
  or 5xx (not 504), is tried again, up to 3 times. One that cannot be sent is said on stderr and in
  .croft/logs/notify.log; the run keeps its own exit code.

## Stopping

On Ctrl-C, SIGTERM or SIGHUP the run is stopped, recorded and alerted, and exits 130. A service manager that signals the
whole process group is fine: repeats are ignored, and only a second Ctrl-C two seconds or more after the first signal
ends croft at once, with no alert. A post sent after the stop gets one try of 5 s; one already on its way keeps its
10 s, since it may arrive. So croft is done well within a 30 s stop grace (a secretsFrom command that must run for the
address adds its own time). After SIGKILL nothing is sent, and a running after command is left running.

On a lake, a stop normally ends the run and frees the lake within a second or so. If the store or the catalog is slow
to answer, a run can take about 10 seconds to end and the lake can stay held for up to about 2 minutes, until its lease
runs out; another machine waits meanwhile, or gets DB_BUSY naming the run that holds it. croft interrupts the statement
under way, so the run still records how it ended. What has not answered 5 s after the stop is left behind and commits
nothing from then on, and the run's record then stays on this machine, with LAKE_HISTORY_UNSENT, until a later command
sends it. A stopped run starts no maintenance.

One stop outlasts the 30 s: one that arrives while a commit is on its way to a catalog that does not answer. croft waits
for that answer, since whether the commit landed is not to be guessed, and ends after about 3 minutes (161 s measured)
with exit 4 and LAKE_LEASE_LOST, whose message begins "may have been written". Under a 30 s grace it is killed first,
and no alert is sent. The next run starts from what landed, which is right for an asset with a saved position
(incremental) or a merge by key. An append with no saved position loads its rows again whether or not that commit
landed, and the alert of a run that lost the lake says so first.

A run killed while its after command runs (SIGKILL, that second Ctrl-C, the machine going down) stays "succeeded": only
the missing ping tells at once. croft status and croft logs <runId> then say that the command never finished, once
neither croft nor the command is running (the state folder has to have survived). After a restart of the machine, or
from another container on the same state folder, croft cannot look for the processes, so it says nothing until
after.timeout and 5 more minutes have passed. status also drops the failure of a command you have since taken out of the
settings; croft logs <runId> still shows it.

In a lake project other machines do not take such a run for a good one: until the after command has ended and the lake
has been told, it is `after_pending` there, and it stays so if nothing follows. At its end the run waits up to 10
minutes for a lake that another machine holds, after the alert is sent. It says on stderr that it waits and for whom, a
stop signal ends the wait (the run keeps its own result), and it says when the lake could not be told.

## The ping

"pingSecret" names a secret holding an address that croft requests (an empty POST) after each good run. Point it at a
service that alerts when no request arrives. That is the only way to hear of what croft cannot report: the machine
never started, the job was killed, croft.json cannot be read as JSON, or the address itself cannot be read.

## The after command

One command, run from the project folder without a shell (name a script for anything longer), after a good run: exit 0,
which includes a run that went on with older data. It runs with no lock held, so it may read the data (croft query). It
is told:

  CROFT_RUN_ID         the run
  CROFT_JOB            --job's name, when there is one
  CROFT_OLD_SOURCES    JSON: [{"asset", "kind", "loadedAt", "ageSeconds"}] of what is old; [] when none

Old are the allowFailure sources that failed, and every source and transform the run held (HTTP_WAIT). kind is
"ingest" for a source and "transform" for a transform, whose loadedAt is when it was last built. loadedAt and
ageSeconds are null when no whole load is on record: the table is missing, or holds none or only part of one. What the
run did not select is not listed. Check CROFT_OLD_SOURCES before publishing what must not be old.

### What it is handed

Not croft's environment. It gets what a program needs to run (PATH, HOME, USER, SHELL, the locale, TZ, TMPDIR, the XDG
folders, SSL_CERT_FILE and the like), CROFT_ENV and croft's other settings that are no secret, and the names after.secrets
lists, read from the shell, .env or secretsFrom. So a key croft cannot know by name (the one that opens your secret
store, such as SOPS_AGE_KEY, or a CI token) does not reach it unless you list it. List any other variable it needs the
same way, and each listed name must be set. Ones that are easy to miss:

  SSH_AUTH_SOCK, GIT_SSH_COMMAND                 a git push or a copy over SSH
  GIT_SSL_CAINFO                                 git with your own certificate authority
  HTTPS_PROXY, HTTP_PROXY, NO_PROXY              behind a proxy, in the case your machine sets them
  a shared lake's reader logins                  if it runs croft query

Or set a plain one in the command: ["env", "NODE_ENV=production", "bun", "scripts/publish.ts"]. Run by hand, the
command has your shell's variables, so it can work there and fail here: _after.log of a failed one names the first 20
of what was left out, .env's names and the ones above first.

This is no sandbox: it runs as you, in your folder, and can read the files there, and a bun script loads the project's
.env by itself. Add --no-env-file to the command to stop that.

### How it ends

It has 30 minutes (after.timeout). Past that, or on Ctrl-C or SIGTERM, it is stopped with everything it started. One
that fails makes the run not good (AFTER_FAILED): the data stays, exit 1, an alert, no ping, no retry.

Its output is on stderr and in .croft/logs/<runId>/_after.log, never in the alert. croft logs <runId> shows it after the
steps, and croft status says when the last one failed. Past 10,000 lines or 1 MB only the last lines are kept.

--job <name> takes the "after" of jobs.<name> in place of the top-level one; a job without "after" uses that one.
jobs.<name>.overdueAfterHours says how long that job can go without a good run before every run and croft status
call it overdue (croft docs JOB_OVERDUE).
"after": false runs nothing, at the top or for a job. --no-after runs none, for a run you start by hand.

## A cron line

  17 * * * * cd /srv/pipeline && bunx croft run --unattended --job nightly >> run.log 2>&1
