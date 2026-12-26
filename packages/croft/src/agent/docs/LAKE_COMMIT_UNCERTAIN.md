# LAKE_COMMIT_UNCERTAIN: a write was committing when the connection dropped, and it is not known if it landed

A write step to a lake ends with one commit to the catalog (a Postgres). If the connection drops during that commit, the
step may have landed without the answer reaching croft. croft marks every commit with a tag and, after a drop, asks
the lake whether that tag is there: if it is, the step is done; if not, it runs the step again. This code means the
question itself could not be answered, because the catalog stayed unreachable. An append with no saved position whose
tag is not there yet ends as LAKE_CONNECTION_LOST instead, not retryable: the commit may still land, so croft does not
try it again. details.step names the step and
details.database the lake. details.written is "unknown", or "yes" where the commit was found and only its answer was
lost (details.landed). retryable is true, and a run tries the step again by itself, except for an append with no saved
position: a second load would add its rows twice, so it is false there and details.loadsAgain names the asset.

Nothing is half written: the commit is atomic, so the step is either all there or not there at all.

What to do:
- Make sure the catalog is reachable, then look before you run again: `croft status` shows the last write of each
  asset. A step that did not land is safe to run again. One that did land is safe too where the asset has a saved
  position (incremental), merges by key, replaces its table, or is a SQL transform: what a load remembers is committed
  with its rows. An append with no saved position (a key does not help an append) would load its rows a second time, so
  run it only if its load is not there. Its next scheduled run does load it: that is what the asset does every time.
- Do not delete anything in the lake or its catalog by hand to "reset" it.
