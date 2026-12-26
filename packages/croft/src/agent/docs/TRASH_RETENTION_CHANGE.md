# TRASH_RETENTION_CHANGE: something is 30 days old, and will go for the first time (warning)

croft keeps what was deleted or replaced for 30 days, however few versions there are. croft 0.7.0 and older also kept
each table's 5 newest versions whatever their age. The first time the 30 days would remove something on this machine
or in this lake, nothing is removed for 7 days, and this warning says meanwhile what goes and from when. It comes
once; after that, what is 30 days old goes without a word. details has `from`, the versions of each asset, and
`history`: whether a lake's history older than 30 days goes too.

This is a warning. Nothing was changed.

What to do:
- Tell the user what goes and when. It does not come back after that.
- `croft restore` lists the versions; restore the ones that are wanted before the date.
- What must be kept longer than 30 days goes into a table of its own, or into a `croft backup`.
