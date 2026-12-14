# Row types are generated from the real columns and augment one interface

Status: accepted. Decided 2026-09-24 (D96, `37f6742`); extended 2026-10-18 to `@zabaca/croft/read` (D100, `004e167`). Recorded after the fact, 2026-12-13.

After every run croft writes a TypeScript type for each table from its real columns, into `.croft/types`, and `croft validate --types` reports a read of a column that no longer exists as `UNKNOWN_INPUT_COLUMN` before anything runs. The types reach user code by augmenting an empty `CroftAssets` interface exported by `@zabaca/croft`: `rows()`, `newRows()` and `query<"table">()` gain a first overload keyed by `keyof CroftAssets`, and any explicit row type or other name falls back to the old signature. The row types carry no index signature, because one would make a renamed column read as `unknown` with no error, which is the one thing the types exist to catch. With the interface empty, a project without the folder types every row as before.

Considered: generated `rows()` overloads per asset and a global interface.

## Consequences

- `row[name]` with a computed name needs `rows<Row>()` or a cast, and `validate --types` says so.
- `tsconfig.json` must include `.croft/types/**/*.d.ts` by that exact path: TypeScript wildcards never enter a folder whose name starts with a dot, and the folder cannot move with the state folder. `croft init` writes the include.
- A blocking `not_null` check narrows its columns from `T | null` to `T` (D107).
