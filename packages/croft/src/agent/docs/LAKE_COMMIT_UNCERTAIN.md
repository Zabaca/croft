# LAKE_COMMIT_UNCERTAIN: a write was committing when the connection dropped, and it is not known if it landed

A write step to a lake ends with one commit to the catalog (a Postgres). If the connection drops during that commit, the
step may have landed without the answer reaching croft. croft marks every commit with a tag and, after a drop, asks
the lake whether that tag is there: if it is, the step is done; if not, it runs the step again. This code means the
question itself could not be answered, because the catalog stayed unreachable. details.step names the step and
details.database the lake. details.written is "unknown", or "yes" where the commit was found and only its answer was
lost (details.landed). retryable is false: croft does not run the step again by itself, and neither should you before
looking.

Nothing is half written: the commit is atomic, so the step is either all there or not there at all.

What to do:
- Make sure the catalog is reachable, then look before you run again: `croft status` shows the last write of each
  asset. A step that did not land is safe to run again. One that did land is safe too where the asset has a saved
  position (incremental) or a key, replaces its table, or is a SQL transform: what a load remembers is committed with
  its rows. An append with neither would load its rows a second time, so run it only if its load is not there.
- Do not delete anything in the lake or its catalog by hand to "reset" it.
