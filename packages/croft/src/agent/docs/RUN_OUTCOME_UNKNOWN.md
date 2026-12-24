# RUN_OUTCOME_UNKNOWN: the lake was not told how a run ended

A lake project's run history holds every machine's runs (croft docs lake). Two of its statuses say that the machine that
ran never recorded the end, so the run is not counted as a good one, by croft status --check or by an overdue job:

- after_pending ("after command pending"): an unattended run loaded its data, and its after command had not ended when
  the lake last heard of it. The command may be running still. If it is not, it was killed, its machine stopped, or the
  outcome could not reach the lake and that machine has not written since.
- unrecorded ("end not recorded"): the run stopped holding the lake without saying how it ended. It may have finished
  and lost the lake just after its last commit, or have crashed part way.

What a step committed is in the lake either way, and croft status shows what each asset holds.

What to do:
- On the machine that ran it, croft logs --runs has its own record, and its next command that writes sends it.
- If that machine is gone (a container), check the tables, then run the job again. For after_pending, check whether what
  the after command does (a publish, a sync) was done before running it again.
