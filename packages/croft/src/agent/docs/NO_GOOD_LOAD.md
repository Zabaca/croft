# NO_GOOD_LOAD: an ingest's table is not a whole load, so nothing is built from it

An ingest with allowFailure: true, whose readers would use its last good load while its source is down, has a
table that is not one to use. Either it holds part of a newer load that did not finish (a cursor ingest saves a
long load in parts, and the source failed before the last one), or no load of it that ended well is on record.
croft does not mix a part of a load into reports: what reads the table is skipped and keeps what it was built on,
everything else runs, and the run fails (exit 1). This holds in every later run until a load finishes, also in a
run that does not load the ingest and while a wait the source asked for is not over.

details, when there is an earlier good load: loadedAt and ageSeconds.

No good load is on record after a first load that stopped part way; after a restore of a version that was such a
table, or that was trashed by a croft that kept no record of its load; or on a machine without the run history, for
a table loaded before allowFailure was added. The next load that finishes records one.

What to do: croft logs <asset> --failed for why the load stopped, then croft run <asset> once the source answers.
The load resumes from the last part saved. Until then, tell the user which reports were not rebuilt.

A source that is gone for good never finishes that load. There are two ways out, and both decide what the reports
are built from, so ask the user first:
- Accept the table as it is: put return; at the top of rows(), so it yields nothing, croft run <asset>, and take the
  return out again. That load finishes, so the table, part load and all, counts as a good one. Its age is then
  counted from that run, not from when the rows were fetched, so tell the user how old they really are.
- Go back to an older version: croft restore lists what the trash keeps, and croft restore <asset> [--at <time>]
  puts one back after a confirmation. A version helps only if its own load had finished. The trash has one only if
  something replaced or removed the table (--rebuild, --allow-shrink, croft delete); a part load alone puts none
  there.

Removing allowFailure is not a safe way out. A run that tries to load the ingest still fails, and skips what
reads it. But a run of only the report, or any run while a wait the source asked for is not over, then builds the
report from the part-loaded table and exits 0 without saying so, as for any ingest without allowFailure.
