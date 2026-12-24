// Apart from the code that uses it, so that code which opens no warehouse can name the tables without loading DuckDB.
/** The name DuckLake gives the catalog's own tables once the lake is attached (`__ducklake_metadata_<alias>`): the
 *  alias is db/modes.ts LAKE_ALIAS. */
export const METADATA_ALIAS = "__ducklake_metadata_lake";
