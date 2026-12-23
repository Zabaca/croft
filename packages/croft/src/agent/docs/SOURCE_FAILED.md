# SOURCE_FAILED: a source failed, and its last good data is in use (warning)

An ingest with allowFailure: true failed, its retries included, and its table is its last good load. The run
went on: what reads the table was built from that data, everything else ran as usual, and nothing was removed. The
step is recorded as failed, but this failure alone does not fail the run: it exits 0, so a command that follows (a
publish, a deploy) runs. Any other failure still exits non-zero.

details: cause (the failure's own code: HTTP_ERROR, HTTP_BUDGET_SPENT, TIMEOUT or SOURCE_UNAVAILABLE), loadedAt
(the last load that ended well), ageSeconds (how old that is). data.steps[].usingLastGood has loadedAt and
ageSeconds on the failed step. A later run that builds from the table without loading it, such as croft run of
another ingest a shared report reads, gives the same warning.

It stays on show until the source loads again: croft status lists it under problems (the asset stays failed,
healthy is false), croft logs --runs and croft logs <asset> --failed keep the run, and a scheduled run sends a
notification. A run that is not at a terminal posts it to notify.webhook too, since its exit code says nothing.

What to do: tell the user which source is down and how old the data in use is, also when the run succeeded. Then
croft logs <asset> --failed for the cause (HTTP_ERROR's page says what each status means; 401 or 403 means the key
in .env needs replacing). Once the source answers, croft run <asset> loads it and rebuilds what reads it. Nothing
built in the meantime has to be rebuilt by hand. croft does not escalate with time: read the age.

Not covered, so the run fails as it would without allowFailure: a failed check, a shrink (SHRINK_GUARD), a type or
key problem (the data is wrong, not late); an error in the asset's code, a missing secret, croft.json, and a 4xx
that says the request is wrong, such as 400 or 404 (the project has to change); a backfill or a rebuild that a
person asked for (it did not happen); and a table that is not a good load, because it holds part of a load that did
not finish or no good load of it is on record: its readers are skipped (croft docs NO_GOOD_LOAD).
