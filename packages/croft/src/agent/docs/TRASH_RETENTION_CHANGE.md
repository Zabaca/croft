# TRASH_RETENTION_CHANGE: croft keeps 30 days now, and something older will go (warning)

croft keeps what was deleted or replaced for 30 days, however few versions there are. Before, it also kept each
table's 5 newest versions whatever their age. Where the 30 days would remove something on this machine or in this
lake, nothing is removed for 7 days from the first time croft looked, and this warning says what goes and from when.
details has `from`, the versions of each asset, and `history`: whether a lake's history older than 30 days goes too.

This is a warning. Nothing was changed.

What to do:
- Tell the user what goes and when. It does not come back after that.
- `croft restore` lists the versions; restore the ones that are wanted before the date.
- What must be kept longer than 30 days goes into a table of its own, or into a `croft backup`.
