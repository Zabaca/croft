# LAKE_HISTORY_UNSENT: this machine's run history did not reach the lake (warning)

A lake project records its runs, confirmations and maintenance clock in the lake, so that every machine has them
(croft docs lake). A command could not write them, for a reason other than another machine holding the lake. The
command's own work is done and its result stands.

With details.runIds, the lake took everything except those runs' records; without, it took nothing this time.
details.reason is what the lake or croft said.

What to do: nothing at once. The next command here that writes the lake sends what is missing; a record the lake
refused while it took others is tried once a day, and the warning is repeated meanwhile. If the warning stays,
read the reason, run croft doctor, and report it with the reason: the records are in .croft/runs.sqlite on this
machine, where croft logs still shows them.
