# LAKE_UNREAD: croft could not read what the lake records

In a lake project every machine decides what to build from what the lake records, not from its own copy of it: that
copy is empty on a new machine and old on one that takes turns with another, and a run that believed it would fetch or
rebuild what is already there, or leave behind what another machine loaded. So a run reads the lake first, and one that
cannot does nothing: no asset's code runs, nothing is fetched and nothing is written. The run is recorded as failed,
with a failed step for each ingest it was asked for and a skipped one for what reads them, and a scheduled run notifies
as any failed run does. `croft run --dry-run` answers with this code too: it cannot tell what a run would do.

A run has already tried again where trying can help (after 30 s and 2 min, as a failed step does; not with --no-wait),
so a catalog that restarts for a moment does not end up here.

What to do:
- The reason is the other error of the same result (LAKE_ATTACH_FAILED, SECRET_MISSING, LAKE_CATALOG_MISMATCH and so
  on), and details.cause names its code. Fix that one, then run the command again.
- Commands that only show what is built (`croft status`, `describe`, `context`, `validate`) do not fail: they show what
  this machine last saw, with a warning that says how old it is.
- As a warning with no other error, it says the state folder cannot be written: make it writable by this user.
