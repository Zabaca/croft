# croft is a CLI over one DuckDB file for people who build with agents

Status: accepted. Decided 2026-09-22 (DESIGN.md "Thesis", `c9a51cc`). Recorded after the fact, 2026-12-13.

The design panel fixed four requirements before any code: the audience is people who are not data engineers and who build with Claude Code, and setup must simply work; there is no compatibility with dlt, SQLMesh or Dagster formats; it is a command-line tool with no UI; DuckDB is the only target. croft replaces that stack's jobs (ingest, transform, schedule) with TypeScript, SQL and one local file, and does not read those tools' projects. A warehouse in a DuckLake (ADR 0009) is still DuckDB, so the last requirement stands.

Considered and rejected: importing dbt or dlt projects, a web UI, other warehouses as targets, and named environments with promotion (D8: preview, all-or-nothing writes, the trash and the scheduler hold cover the need for one person whose rebuilds take seconds).

## Consequences

- Everything croft offers a person it offers an agent: every command takes `--json`, and every problem has a stable code and a fix (ADR 0010).
- A team that already runs a warehouse with dbt has no reason to adopt croft, and the README says so.
- Concepts stay few (seven, DESIGN.md section 1), because each new one is something an agent can get wrong.
