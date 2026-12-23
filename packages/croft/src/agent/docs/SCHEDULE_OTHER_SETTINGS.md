# SCHEDULE_OTHER_SETTINGS: the scheduler's job runs the project on other settings than this command (warning)

CROFT_ENV is set here, so this command reads croft.json with croft.<CROFT_ENV>.json laid over it (croft docs config).
The per-user scheduler job (a LaunchAgent or a crontab line) is also on for this project, and it passes its runs no
CROFT_ENV: they read croft.json alone, so they may open another warehouse, reach a server by another address or look
for secrets the machine does not have. `croft schedule on` refuses to install such a job; this one was there before
the variable was set. A warning from `croft doctor` and `croft status`.

What to do (changing what is scheduled is the user's call):
- `croft schedule off`, then start `croft run` from the machine's own scheduler with CROFT_ENV set;
- or `croft schedule on --no-os-job` and `croft serve` with CROFT_ENV set, which passes it to its runs;
- or unset CROFT_ENV here, when scheduled runs are meant to use croft.json alone.
