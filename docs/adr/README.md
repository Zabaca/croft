# Decision records

The decisions that are hard to reverse, surprising without context and the result of a real trade-off. [DESIGN.md](../../DESIGN.md) section 13 keeps the full decision log (D1 onward, every refinement the build made); an ADR here says the few that shape the product, and cites the D entries and the commit. How to write one: [docs/agents/domain.md](../agents/domain.md).

ADRs 0001 to 0010 were written on 2026-12-13 from the design, its decision log and `git log`, so each is marked "recorded after the fact" and carries the date the decision was made, not the date it was written down.

| ADR | Decision | Decided | DESIGN.md |
|---|---|---|---|
| [0001](0001-croft-is-a-cli-over-one-duckdb-file-for-people-who-build-with-agents.md) | croft is a CLI over one DuckDB file for people who build with agents | 2026-09-22 | Thesis, D8 |
| [0002](0002-nothing-croft-does-on-its-own-destroys-ingested-data.md) | Nothing croft does on its own destroys ingested data | 2026-09-22 | D10, D11, D22, D31, D56 |
| [0003](0003-writers-open-the-file-per-step-and-readers-go-through-one-server.md) | Writers open the file per step, and readers go through one server | 2026-09-22, amended 2026-11-01 | D1, D53, D119 |
| [0004](0004-the-scheduler-runs-only-code-a-person-has-run.md) | The scheduler runs only code a person has run | 2026-09-22 | D9, D77, D108 |
| [0005](0005-sql-transforms-are-rebuilt-in-full.md) | SQL transforms are rebuilt in full, and written as a diff | 2026-09-22 | D7, D38 |
| [0006](0006-row-types-are-generated-from-real-columns-and-augment-one-interface.md) | Row types are generated from the real columns and augment one interface | 2026-09-24 | D96, D100, D107 |
| [0007](0007-croft-runs-on-duckdb-2-0-and-only-2-0.md) | croft runs on DuckDB 2.0 and only 2.0 | 2026-10-28 | D111, D114 |
| [0008](0008-duckdb-extensions-are-pinned-checked-and-loaded-by-path.md) | DuckDB extensions are pinned, checked and loaded by path | 2026-11-01, files' source 2026-11-04 | D117, D118, D195 |
| [0009](0009-a-lake-is-a-warehouse-with-one-writing-machine.md) | A lake is a warehouse with one writing machine | 2026-11-02 | D138, D141, D143, D144 |
| [0010](0010-croft-writes-its-own-skill-and-agent-into-the-project.md) | croft writes its own skill and agent into the project | 2026-09-22, agent 2026-10-19 | Section 9, D59, D110 |
| [0011](0011-machines-take-turns-writing-a-lake-by-a-lease-its-commits-check.md) | Machines take turns writing a lake, by a lease its commits check | 2026-12-23 | D215 |
