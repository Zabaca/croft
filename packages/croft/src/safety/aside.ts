// The names of the tables a lake's trash sets aside (D221): `_croft_trash__<asset>__<n>`, in the schema the table was in.
// No asset has such a name (names start with a letter). Nothing is imported here: the SQL gate (sql/gate-core.ts) reads
// these too, and read.ts loads the gate.

/** The schema of what the trash copies: the rows a change takes out of a table, and croft's records of each version. */
export const KEPT_SCHEMA = "_croft_trash";
export const ASIDE_PREFIX = "_croft_trash__";
export const asideName = (asset: string, n: number): string => `${ASIDE_PREFIX}${asset}__${n}`;
/** The asset a table set aside was, or null for any other table. */
export const assetOfAside = (table: string): string | null => /^_croft_trash__(.+)__\d+$/.exec(table)?.[1] ?? null;
