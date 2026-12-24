# LAKE_LEASE_LOST: this command no longer holds the lake, and committed nothing after that

One machine at a time writes a lake with a Postgres catalog (croft docs lake, "One writing machine at a time"). A
command that writes holds the lake while it runs, renewing its hold every 20 s, and a hold lasts 120 s past its last
renewal. This code means the hold ended under the command:

- its machine slept or was frozen past the 120 s, and another machine took the lake;
- it could not reach the catalog's Postgres for about 100 s, so it stopped before another machine could start;
- the small process croft starts to keep the hold was killed.

The message says which, and names the holder when there is one (details.lease: what holds it, on which host, since
when by the database's clock). The command stops fetching, no write of it commits from then on and it does not take the
lake again: the lake carries the number of the newest holder, and every commit is checked against it. What it had
committed before stays. exit 4.

A command waiting on a database step that never returns (packets dropped on the way) is ended by croft itself 60 s
after it lost the lake, with this code; its run then shows as crashed in croft status, and croft wait <run id> says it
lost the lake. Where even that cannot happen, the process is killed after 120 s (exit 137, with nothing printed: croft
wait says why).

What to do:
- croft status shows what each asset holds. Running the command again is safe: it starts from what was committed.
  A delete, restore or other confirmed change shows its impact again: ask the user again, the tables may have changed.
- If another machine holds the lake, wait for it to end, or stop it there.
- A laptop that sleeps in the middle of long runs should not be the machine that writes: keep it awake, or run the
  project on a machine that stays up.
- A request the lost run had in flight may have reached a paid API, and the next holder asks again. croft cannot take
  back a request.
