# STATE_DIR_RESERVED: croft.json keeps the state in a folder croft uses for something else (warning)

"stateDir" in croft.json is in a folder croft makes inside .croft/ for its own purposes: preview, trash, staging, logs,
backups, types and the like. croft empties and deletes some of those: `croft rename`, run by settings whose state folder
is .croft/ (the project without the line, or a server file), deletes .croft/preview whole, and the run history,
schedules and trash in it go with it. The project runs as before; `croft run`, `croft status` and `croft doctor` warn.

What to do (moving state is the user's call):
1. With nothing of croft running, move the folder first: mkdir -p .croft/env && mv .croft/preview .croft/env/default
   (with your folder's name). Where it is a mount, mount the same storage at the new path instead.
2. Then set "stateDir" in croft.json to the new place, ".croft/env/default".

Changing the line alone starts the project empty: every asset is "never run" and is built again though nothing changed,
and the run history and the trash stay behind.

In a file that CROFT_ENV lays over croft.json such a "stateDir" is refused (CONFIG_INVALID).
