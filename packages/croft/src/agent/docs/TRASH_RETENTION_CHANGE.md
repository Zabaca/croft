# TRASH_RETENTION_CHANGE: something is 30 days old, and will go for the first time (warning)

croft keeps what was deleted or replaced for 30 days, however few versions there are. croft 0.7.0 and older also kept
each table's 5 newest versions whatever their age. The first time the 30 days would remove something on this machine
or in this lake, nothing is removed for 7 days, and this warning says meanwhile what goes and from when. It comes
once; after that, what is 30 days old goes without a word. details has `from`, the versions of each asset, and
`history`: whether a lake's history older than 30 days goes too.

It comes back in three cases:
- A file warehouse's clock is more than 30 days past where croft last pruned the trash, or was put back after that
  (a clock that jumped, or a machine left unused that long): nothing is removed for 7 days again. Check the clock. A
  wait started for such a gap, once run out, covers only what it named, so in a warehouse used that seldom each version
  goes at the first use after its own wait, and the warning comes again for what is new since.
- A lake was restored from a backup into another folder: it waits 7 days again before it removes anything.
- A lake took versions in from a machine's trash files (a move into the lake, or a machine that came later). Older
  croft kept those however old, so while the lake holds them the warning says when they go: 30 days after they came
  in. details.imported has that `from` and the versions of each asset.

This is a warning. Nothing was changed.

What to do:
- Tell the user what goes and when. It does not come back after that.
- `croft restore` lists the versions; restore the ones that are wanted before the date.
- What must be kept longer than 30 days goes into a table of its own, or into a `croft backup`.
