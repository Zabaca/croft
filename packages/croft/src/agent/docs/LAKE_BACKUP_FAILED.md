# LAKE_BACKUP_FAILED: croft backup of a lake could not copy the catalog or the bucket

A backup of a lake is a dump of its catalog (pg_dump, as the read-only login) and a copy of its bucket folder (read with
the read-only bucket key), taken as one moment (croft docs backup). One of the two failed: the message says which and
holds the tool's or the store's first line, with every password and key taken out. The backup folder was removed: no
partial backup is left, and nothing in the lake was changed.

The usual causes, and what the hint says for them:
- pg_dump is older than the catalog's server ("server version mismatch"): install the client tools of the server's
  version or newer, and name that pg_dump in CROFT_PG_DUMP.
- The read-only login cannot read every table of the catalog ("permission denied"). croft newer than 0.7.0 gives it
  the writer's catalog tables before the dump, and again if a run made one meanwhile, so a table of the lake's that is
  still refused (`retryable: true`) is one a run made after the last of those, or one another login owns: run croft
  backup again when no run is going, and if it is refused again, ask whoever runs the Postgres for the grant the hint
  names. A table that is not the lake's is refused too (pg_dump dumps the whole database: give the lake one of its
  own). croft 0.7.0 needs the grants of croft docs lake.
- The store refused the read-only key, or could not be reached (the message names the HTTP status and the store's
  error code, or says that the connection failed): the key must list and read the lake's folder.
- The store answered with a redirect, which croft does not follow: lake.bucket.endpoint or lake.bucket.region is not
  where the bucket is.
- A listed file came to a different size than the listing said, which a store that is changing underneath shows.
- Files the catalog named were removed while they were copied, by another machine's maintenance (details.missing
  and details.tables name them; retryable). Run croft backup again.
- A listing of the bucket was not whole, or the store's answers about a file did not agree, or none of the lake's
  files is in the folder: the store, the bucket or the folder is not as croft.json says, or is in trouble. Nothing is
  called lost on such an answer.
- The lake's folder lacks a file its catalog names, or holds it cut short (details.lost is true, not retryable; the
  message names each file by its path, and its table). Something other than croft removed or changed it, and every
  backup of this lake fails until it is back. Tell the user which files and tables, and ask them to restore each: find
  it at that path in the lake-data/ of an earlier backup, or in the bucket's own versions, put it back at the same path
  under the lake's folder, and run croft backup again. With no copy, what the file holds is gone, and backups go on
  failing for as long as a version croft keeps names it (30 days, and each table's 5 newest versions; for a file of the
  table as it is now, for good). Do not delete rows of the catalog by hand. So that the rest of the lake is not without
  a backup meanwhile, croft backup --allow-missing keeps one marked incomplete (croft docs LAKE_BACKUP_INCOMPLETE): ask
  the user first, and keep the backup failing where it runs unattended, so that the loss is not forgotten.

What to do:
- Check that the catalog and the bucket are reachable (croft doctor), fix what the message names, and run
  croft backup again. A backup that fails is safe to run again.
- Do not copy the bucket or dump the catalog by hand to "get a backup" while this fails without telling the user: a
  hand copy made while croft writes can be torn.
