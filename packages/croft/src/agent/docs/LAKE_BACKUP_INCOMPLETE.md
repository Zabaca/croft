# LAKE_BACKUP_INCOMPLETE: a backup of a lake was kept without files the lake has lost (warning)

croft backup --allow-missing was asked for, and the lake's catalog names data files that its folder no longer holds, or
holds cut short. The backup was kept with everything else, and it is marked incomplete: its folder ends in -incomplete,
backup.json and INCOMPLETE.txt in it name each missing file and its table, and croft doctor does not count it as a
backup of this project.

details: missing (file, table, bytes; the first 20), count. `file` is the path under the lake's folder.

What to do: a restore of it works, and a query that needs a missing file fails (croft docs LAKE_FILE_MISSING); a count
of rows may still answer as if nothing were gone. Keep every whole backup made before: they may hold the files. Tell
the user which tables are affected, and ask them to put each file back at the same path under the lake's folder, from
the lake-data/ of an earlier backup or the bucket's own versions; then croft backup (without the flag) makes a whole one
again. With no copy, what the file held is gone: waiting does not help when the file is part of the table as it is now,
and croft cannot yet rebuild or drop such a table. Do not delete rows of the catalog by hand.
