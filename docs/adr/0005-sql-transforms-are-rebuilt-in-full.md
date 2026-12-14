# SQL transforms are rebuilt in full, and written as a diff

Status: accepted. Decided 2026-09-22 (D7 and D38, `c9a51cc`). Recorded after the fact, 2026-12-13.

A SQL transform has no incremental mode. Each run recomputes the whole SELECT and writes only the difference against the table (a MERGE with `NOT MATCHED BY SOURCE THEN DELETE`), so unchanged rows keep their `_loaded_at`. The incremental designs considered, `$start/$end` time intervals and `new.<table>` views, went silently stale in common cases when verified: a joined input read without `new.`, a row that moved between groups, deleted rows, and keyless appends over updated inputs. Two reviewers independently recommended the cut. A local DuckDB rebuilds in seconds, and full recompute is always correct.

Restamping every row with DELETE plus INSERT was rejected because it would wake, and bill, every downstream incremental TypeScript transform.

## Consequences

- Incrementality exists only where the code can state its own position: an ingest's cursor and `newRows()` in a TypeScript transform.
- A SQL asset that becomes too slow to rebuild has no incremental form; the only incremental transform is TypeScript's `newRows()`.
- `new.<table>` can return only with pre-images of updated and deleted rows (DESIGN.md section 11, "Cut from v1").
