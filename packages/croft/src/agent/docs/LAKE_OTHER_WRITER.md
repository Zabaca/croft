# LAKE_OTHER_WRITER: a different machine has written to this lake (warning)

Machines take turns writing a lake with a Postgres catalog: each holds the lake while it writes, so the others wait
(croft docs lake, "One writing machine at a time"). A croft older than that does not take turns: it writes whenever it
runs, also while another machine holds the lake. Every machine that writes keeps a record of its last write in the lake,
and `croft doctor` found that one without turns has written since this machine's last write (or, at this machine's last
write, found that one had written in between): details.machine and details.host name it, details.at says when it wrote
by its own clock, details.run the run. The order is the lake's own (a counter in each record), not the machines' clocks,
so a machine whose clock is behind is still seen.

A lake with a SQLite catalog (one machine's folder) has no turns at all: any second machine that writes it is named.

This is a warning, not an error. Reading is not affected, and nothing was changed.

What to do:
- Upgrade croft on the machine it names to the version the others run. Until then, stop it writing: ask the user before
  stopping anything, since a scheduler on that machine is theirs to turn off (`croft schedule off` there).
- If that machine wrote its last time before the upgrade and will not write again, nothing is wrong.
- The warning stays for 7 days after the other machine's write (or after this machine's write that found it), and a
  clean write of this machine's own does not clear it. After that it goes by itself.
