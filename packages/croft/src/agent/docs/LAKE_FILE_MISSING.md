# LAKE_FILE_MISSING: a command needed a file of the lake, and it is not there

The lake's catalog names a data file, and its folder (the bucket, or a local lake's data folder) has none at that path.
details.file and the message give the path. Something other than croft removed or moved it, or croft.json points at
another store: croft doctor says whether the lake's store is reached. croft changed nothing in the step that met it.

What still works: everything that does not read the file. A count of rows may still answer as if nothing were gone,
so a count proves nothing about the data.

What to do:
- Tell the user which table is affected, and ask them to put the file back at the same path, from the lake-data/ of an
  earlier backup or from the bucket's own versions. croft backup (without a flag) names every file the lake lacks.
- Waiting does not help when the file is part of the table as it is now, and croft cannot yet rebuild or drop such a
  table without reading it: croft run, run --rebuild, delete and restore all fail with this error.
- Meanwhile croft backup --allow-missing keeps a backup of everything else, marked incomplete
  (croft docs LAKE_BACKUP_INCOMPLETE). Ask the user first.
