# DB_NEWER_FORMAT: a newer croft or DuckDB wrote this database

The warehouse records the croft format it was written with, and DuckDB records its own storage version;
.croft/runs.sqlite records its schema too. This croft is older than what wrote one of them: another checkout of the
project, a global croft, or a teammate's machine ran a newer croft on the same files. An older version cannot read
a newer format safely, so croft refuses (retryable is false). The message names both versions (details.formatVersion,
details.croftVersion, details.duckdbVersion).

details.kind "storage" means DuckDB itself refused the file: a newer DuckDB made it (croft 0.4 runs DuckDB 2.0,
croft 0.3 ran 1.5.5). details.backup names the newest backup croft made before the upgrade, the warehouse as the
older DuckDB left it.

Nothing was opened for writing, and nothing was changed.

What to do: use the newer croft, never an older one, on these files. The project pins croft in package.json; ask
the user to upgrade it there (bun add @zabaca/croft@latest in the project), then croft doctor. croft keeps a backup
before a newer DuckDB first writes a warehouse (.croft/backups/), so going forward is safe; going back is not. To
go back anyway, ask the user: croft doctor names the backup, and croft 0.3 also refuses runs.sqlite once croft 0.4
has opened the project.

croft 0.6 also refuses runs.sqlite once croft 0.7 has opened the project. That change only added columns, so it can go
back. Ask the user first. In the project folder, in this order:

1. Stop what runs croft there: croft schedule pause (if scheduling is on), stop croft serve, and let a run that is
   going end (croft status).
2. Copy the history first, its -wal and -shm files with it:
     mkdir .croft/before-0.6 && cp .croft/runs.sqlite* .croft/before-0.6/
3. Pin the old version: bun add @zabaca/croft@0.6.0
4. Set the schema number back:
     bun -e 'try { new (require("bun:sqlite").Database)(".croft/runs.sqlite",
       {readwrite: true}).run("PRAGMA user_version = 4") }
       catch (e) { console.error(e.message); process.exit(1) }'
5. Start again what was stopped (croft schedule on).

If croft.json sets stateDir, or croft init moved the state folder out of a synced folder, use that folder in place of
.croft in steps 2 and 4.
