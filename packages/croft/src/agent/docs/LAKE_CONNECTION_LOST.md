# LAKE_CONNECTION_LOST: croft lost its connection to the lake and could not get it back

croft talks to a lake's catalog (a Postgres) and its bucket for as long as a command runs. A dropped connection comes
back by itself when the next statement runs, so croft tries a read again, and a whole write step again, a few times
with a pause. This is what is left when that did not help: the catalog or the store stayed unreachable, or went away
again at once. details.database names the lake; the message holds DuckDB's first line, with every password and key
taken out.

A store that answers with an error instead (503 in an outage, 301 or 400 for a wrong lake.bucket.region) is not told
apart yet: the command ends with INTERNAL_ERROR or QUERY_FAILED, whose message holds the store's status.

The lake is consistent. A write step either committed completely or not at all: if a commit may have landed when the
connection dropped, croft checked for it by a tag the commit carries before it ran the step again, and it never runs a
step again after its commit landed. If that check could not be made either, the code is LAKE_COMMIT_UNCERTAIN.

Where the command had written, or sent a commit that was never confirmed, the message begins "already written" or "may
have been written" and details.written says "yes" or "unknown". retryable is false only for an append with no saved
position whose own commit was never confirmed (details.loadsAgain): a second load would add its rows twice.

What to do:
- Check that the Postgres and the bucket are up and reachable from this machine (a restart, a network change or a
  firewall are the usual causes), then run the command again. `croft status` shows what the last run wrote: where
  details.loadsAgain names an asset, run it only if its load is not there.
- This is not fixed by changing settings or secrets. If the login or key were wrong, the lake would not have attached
  at all (LAKE_ATTACH_FAILED), and a login that is refused a table is LAKE_ATTACH_FAILED with `details.denied` (croft
  0.7.0 gives it as this code, with Postgres's "permission denied" in the message).
