# INPUT_NOT_BUILT: an input has never been built, so its readers' bind check waits (info)

croft validate checks every SQL asset against the columns of what it reads, without touching any data. It knows
an input's columns once the input has run (or been previewed). Until then it cannot tell whether the SQL's
column names are right, so it skips the bind check of the assets that read that input, and of the assets that
read those, and says so as info. This is not an error: nothing is known to be wrong.

    info  INPUT_NOT_BUILT  assets/daily_revenue.sql
          columns of stripe_charges are unknown until it has run or been previewed; bind check skipped

An ingest or transform that declares `columns` is checked against those before it has run, and so is the SQL over
that. `columns` is not the whole table (a source may send more), so there:
- a missing name that reads as a misspelling of a declared column is an UNKNOWN_COLUMN warning;
- any other missing name is this info, naming it: add it to `columns` to have it checked without a run;
- what reads an SQL asset that names its output columns is checked in full, errors included. After `SELECT *`, or
  an unnest of a whole row, it is checked as the input is.

What to do: build or preview the input the problem names (its fix is the croft preview command; croft run
<input> works as well), then croft validate --json again. When the input's own file has errors, the message
names that file: fix those first.
