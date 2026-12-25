# LAKE_FILE_MISSING: a command needed a file of the lake, and it is not there or not whole

The lake's catalog names a data file, and its folder (the bucket, or a local lake's data folder) has none at that path,
or one that is cut short or is not what was written (details.damaged is true then). details.file and the message give
the path. Where the store sends less of a file than the catalog says there is, DuckDB names no file: croft backup does.
Something other than croft removed or changed it, or croft.json points at another store: croft doctor says whether the
lake's store is reached. croft changed nothing in the step that met it.

A store that is not answering properly (an outage that sends a web page or nothing, something between croft and it) can
look like a damaged file. Check with croft doctor that the store answers as it should before treating a file as damaged.

What still works: everything that does not read the file. A count of rows may still answer as if nothing were gone,
so a count proves nothing about the data.

What to do:
- Tell the user which table is affected, and ask them to put the whole file back at the same path, from the lake-data/
  of an earlier backup or from the bucket's own versions. croft backup (without a flag) names every file the lake lacks
  or holds cut short. It compares sizes only: damage that keeps a file's size passes it, so take the file from a backup
  made before the damage.
- Waiting does not help when the file is part of the table as it is now, and croft cannot yet rebuild or drop such a
  table without reading it: croft run, run --rebuild, delete and restore all fail with this error.
- A maintenance pass that has to read the file stops with it, as a warning, until the file is back.
- Meanwhile croft backup --allow-missing keeps a backup of everything else, marked incomplete
  (croft docs LAKE_BACKUP_INCOMPLETE). Ask the user first.
