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

croft 0.6 also refuses runs.sqlite once croft 0.7 has opened the project. That change only added columns, so going
back to 0.6 needs one command, run in the project folder with nothing running croft there (ask the user first):

  bun -e 'new (require("bun:sqlite").Database)(".croft/runs.sqlite").run("PRAGMA user_version = 4")'

Name the runs.sqlite of the state folder croft.json sets, if it sets one.
