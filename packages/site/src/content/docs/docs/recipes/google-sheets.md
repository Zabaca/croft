---
title: Google Sheets
description: A Google Sheet that anyone with the link can view, read as CSV into a table that follows the sheet, and a count in SQL. Run as written on croft 0.5.1 against a public example sheet of Google's.
sidebar:
  label: Google Sheets
  order: 6
---

This recipe makes two tables: `class_data`, the rows of one tab of a Google Sheet, and `students_by_major`. The example reads the [sheet Google uses in its own Sheets examples](https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit).

croft reads the sheet as the CSV file Google exports for it, with no Google login. So the sheet has to be shared as "Anyone with the link" can view. You need a croft project (the [Quickstart](/docs/quickstart/) makes one).

## 1. The ingest

Create `assets/class_data.ts`:

```ts
// assets/class_data.ts
import { ingest } from "@zabaca/croft";

const SHEET = "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms";   // the long id in the sheet's URL
const TAB = 0;                                                    // the gid in the sheet's URL

export default ingest({
  description: "Students of the example class sheet",
  file: `https://docs.google.com/spreadsheets/d/${SHEET}/export?format=csv&gid=${TAB}`,
  format: "csv",                // the URL does not end in .csv, so say what it is
  csv: { header: true },        // row 1 holds the column names
  schedule: "every hour",
  key: "Student_Name",
});
```

Both values are in the address bar when the sheet is open: `https://docs.google.com/spreadsheets/d/<SHEET>/edit?gid=<TAB>`.

A column's name is the sheet's header with each space turned into `_`, so "Student Name" is `Student_Name`. With a `key` and no `incremental`, each run replaces the table with the sheet's current rows, so a row deleted from the sheet leaves the table too. When two rows have the same key, the one further down the sheet is kept.

## 2. The transform

Create `assets/students_by_major.sql`:

```sql
-- assets/students_by_major.sql
-- description: Students per major
-- key: major
SELECT
  Major     AS major,
  count(*)  AS students
FROM class_data
GROUP BY ALL
```

## 3. Run it

```sh
croft validate
croft preview class_data
croft run class_data
```

```text
run r_1212_2332_ya72 · 2 assets
ok       class_data         1 request, 30 rows (629 ms) · new table, 7 columns
                            added 30 · updated 0 · unchanged 0 · 30 rows now · checks 2/2 ok
                            CSV header: first line (as declared): Student_Name, Gender, Class_Level, Home_State, Major, Extracurricular_Activity
ok       students_by_major  4 rows (59 ms) · new table, 2 columns
                            added 4 · updated 0 · unchanged 0 · 4 rows now · checks 2/2 ok
                            never built
done 693 ms · 2 updated · 0 failed
next: croft query "from class_data limit 5"  # look at class_data
```

```sh
croft query "select major, students from students_by_major order by students desc, major"
```

```text
major     students
English   8
Math      8
Art       7
Physics   7
(4 rows, 101 ms)
```

A run that finds the sheet as it was writes nothing, and nothing that reads the table is rebuilt:

```sh
croft run class_data
```

```text
run r_1212_2332_ccle · 2 assets
ok       class_data         unchanged · requested; files unchanged
skipped  students_by_major  up to date: class_data did not change
done 496 ms · 0 updated · 0 failed
```

## Make it yours

- **Your sheet.** Change `SHEET` and `TAB`, and set `key` to a column that is different in every row. With no such column, remove `key`.
- **Another tab.** One file per tab, each with its own name and `gid`.
- **A private sheet.** This recipe cannot read one: the export address answers only for a sheet shared by link.

This page was run as written on croft 0.5.1 against the example sheet it names.
