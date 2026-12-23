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
  "jobs": {"nightly": {}, "hourly": {"after": null}}

Addresses that carry a token are secrets: the value of ALERT_URL comes from .env, the shell or secretsFrom (croft docs
secrets), and croft never prints it. notify.webhook still takes an address written in croft.json. Without these keys an
unattended run sends nothing and runs nothing after.

On a server, croft.server.json (CROFT_ENV=server, croft docs config) may hold its own addresses, "after" and "jobs". There
null removes a key, as everywhere in that file: "after": null turns croft.json's command off, while
"jobs": {"x": {"after": null}} only removes that job's own entry, which leaves it the command above it.

## The alert

One per run that was not good, also when it stopped before it had a run id: a croft.json that does not validate, a
missing secret, an unreachable lake, a lock that stayed busy, a flag croft refuses. A good run with every source up
sends none.

A good run that went on with older data, because an allowFailure source was down (croft docs SOURCE_FAILED), posts one
notice instead, to the same address. It is not an alert: the run succeeded, pinged and ran "after". Its title begins
"croft OK, old data:" (an alert's begins "croft:"), and its line says which source is old and since when. In JSON,
"outcome" is "old_data" (an alert's is "failed") and "oldSources" is [{"asset", "loadedAt", "ageSeconds"}]. croft does
not remember that it told you: while the source stays down, every run posts it again.

- "webhookFormat": "json" (the default) posts what croft run --json prints, with "text" (one line), "title",
  "project" and, with --job, "job". data.runId is null when there was no run.
- "webhookFormat": "text" posts the title and one line of message as plain text, for services such as ntfy.
- Up to 3 tries of 10 s each. One that cannot be sent is said on stderr and in .croft/logs/notify.log; the run keeps its
  own exit code.

## The ping

"pingSecret" names a secret holding an address that croft requests (an empty POST) after each good run. Point it at a
service that alerts when no request arrives. That is the only way to hear of what croft cannot report: the machine
never started, the job was killed, croft.json cannot be read as JSON, or the address itself cannot be read.

## The after command

One command, run from the project folder without a shell (name a script for anything longer), after a good run: exit 0,
which includes a run that went on without an allowFailure source. It runs with no lock held, so it may read the data
(croft query). It is told:

  CROFT_RUN_ID         the run
  CROFT_JOB            --job's name, when there is one
  CROFT_OLD_SOURCES    JSON: [{"asset", "loadedAt", "ageSeconds"}] of the sources that are old; [] when none

Check CROFT_OLD_SOURCES before publishing what must not be old.

It gets the environment croft was started with, less every secret croft knows the name of (the lake's logins and keys,
the alert addresses, what assets declare, .env's names); after.secrets lists the ones it is handed. A bun script loads
the project's .env by itself: add --no-env-file to the command to stop that.

It has 30 minutes (after.timeout). Past that, or on Ctrl-C or SIGTERM, it is stopped with everything it started. One
that fails makes the run not good (AFTER_FAILED): the data stays, exit 1, an alert, no ping, no retry.

--job <name> takes the "after" of jobs.<name> in place of croft.json's (null: none). --no-after runs none, for a run
you start by hand.

## A cron line

  17 * * * * cd /srv/pipeline && bunx croft run --unattended --job nightly >> run.log 2>&1
