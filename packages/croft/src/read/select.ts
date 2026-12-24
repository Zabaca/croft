// One user SELECT on an open connection, for @zabaca/croft/read's direct and in-process paths.
// Rows use the §4.3 json rendering (db/values.ts), exactly what croft serve puts on the wire, so both
// modes return identical rows. It uses no Bun-only APIs: this file ships in the Node build.
import { blobValue, type DuckDBConnection, type DuckDBValue, listValue } from "@duckdb/node-api";
import { CroftError } from "../core/errors.ts";
import type { Row } from "../types.ts";
import { mapSandboxError, type Profile } from "../db/connect.ts";
import { lakeFileMissing } from "../db/lake-file-missing.ts";
import { storeTlsError } from "../db/store-tls.ts";
import { renderRows } from "../db/values.ts";
import { assertOneSelect } from "../sql/gate.ts";
import { type SelectRequest, stringifyLossless, tooManyRows } from "./wire.ts";

/** JS parameter → DuckDB value, as db/warehouse.ts binds them: plain objects as JSON text, Dates as ISO instants. */
export function toDuck(v: unknown): DuckDBValue {
  if (v === undefined || v === null) return null;
  if (typeof v === "string" || typeof v === "number" || typeof v === "bigint" || typeof v === "boolean") return v;
  if (v instanceof Date) return v.toISOString();
  if (v instanceof Uint8Array) return blobValue(v);
  if (Array.isArray(v)) return listValue(v.map(toDuck));
  if (typeof v === "object" && v.constructor !== Object) return v as DuckDBValue; // DuckDB value classes
  return stringifyLossless(v);
}

/**
 * Map a DuckDB error from a user's query to a coded CroftError. Errors that are not DuckDB's ("<Kind> Error:
 * ...") are returned unchanged: they are croft bugs, not problems with the query.
 */
export function mapQueryError(err: unknown, profile: Profile): unknown {
  if (err instanceof CroftError) return err;
  // A file of a lake that is not there is no fault of the query (D220).
  const lost = lakeFileMissing(err);
  if (lost) return lost;
  const mapped = mapSandboxError(err, profile);
  if (mapped !== err) return mapped;
  // A store whose certificate cannot be checked is not a problem with the query (D160).
  const tls = storeTlsError(err);
  if (tls) return tls;
  if (!(err instanceof Error)) return err;
  const first = err.message.split("\n")[0]!;
  // "Failed to bind value: Invalid Input Error: ..." comes from binding params; the kind follows the prefix.
  const kind = first.match(/^(?:Failed to bind value: )?([A-Z][A-Za-z ]*?) Error: /)?.[1] ?? null;
  if (kind === null) return err;
  const details = { duckdb: first, duckdbErrorType: kind };
  const table = first.match(/Table with name (\S+?) does not exist/)?.[1];
  if (kind === "Catalog" && table) {
    return new CroftError("UNKNOWN_TABLE", { message: `no table named ${table}`, hint: "list the tables with: croft status", details });
  }
  const column = first.match(/Referenced column "?(.+?)"? not found/)?.[1];
  if (kind === "Binder" && column) {
    return new CroftError("UNKNOWN_COLUMN", { message: first.replace(/^Binder Error: /, ""), hint: "check the column name (croft describe <table> lists them)", details });
  }
  if (kind === "Binder" && /Deprecated lambda arrow \(->\)/.test(first)) {
    return new CroftError("LAMBDA_ARROW", {
      message: "the query writes a lambda with an arrow (x -> …), which DuckDB 2.0 no longer reads",
      hint: "write lambdas with the lambda keyword: list_transform(l, lambda x: x + 1), list_reduce(l, lambda a, b: a + b)",
      details,
    });
  }
  if (kind === "Parser") {
    return new CroftError("SQL_SYNTAX", { message: first, hint: "fix the SQL near the reported position", details });
  }
  // Everything else went wrong while DuckDB bound or ran the query (Binder, Catalog, Conversion, Invalid
  // Input, Out of Range, IO, ...); details.duckdbErrorType says which.
  return new CroftError("QUERY_FAILED", { message: first, hint: jsonArrowHint(first) ?? "fix the query; DuckDB's message says what went wrong", details });
}

/**
 * DuckDB's `->` takes everything to its left as the JSON it reads, and what follows it up to a comparison as the
 * path: it binds more loosely than AND, OR, NOT, = and || [V: select.test.ts]. So `j->'k' = 2` runs as
 * `j->('k' = 2)` ("json_extract(JSON, BOOLEAN)"), and `a AND j->'k'` as `(a AND j)->'k'`, which fails casting a whole
 * JSON value ("Conversion Error: Failed to cast value to numerical: {...}"). DuckDB's message then names the data,
 * not the precedence, so these two shapes get a hint that does (D102). `->>` bound as loosely before DuckDB 2.0; it
 * now binds tightly and compares as written. null for any other message.
 */
export function jsonArrowHint(first: string): string | null {
  if (!/^Conversion Error: .*Failed to cast value[^:]*: [[{]/.test(first) && !/'json_extract(?:_string)?\([^)]*BOOLEAN/.test(first)) return null;
  return "DuckDB's -> takes everything to its left as the JSON it reads, and what follows as the path, so j->'k' = 2 runs as "
    + "j->('k' = 2); parenthesise it, (j->'k') = 2, or write json_extract(j, 'k')";
}

/**
 * Gate, bind and run one SELECT, reading at most limit + 1 rows: more than `limit` is QUERY_TOO_MANY_ROWS,
 * never a truncated result. runAndReadUntil converts only the chunks it needs into JS, and a partly read
 * materialized result did not keep the file locked once the statement, connection and instance were closed.
 * The gate always protects the connection's own database files; `protect` adds more (the state folder).
 */
export async function runSelect(conn: DuckDBConnection, req: SelectRequest, o: { timezone: string; profile: Profile; protect?: string[] }): Promise<Row[]> {
  await assertOneSelect(conn, req.sql, { profile: o.profile, protect: o.protect });
  let stmt;
  try {
    stmt = await conn.prepare(req.sql);
  } catch (e) {
    throw mapQueryError(e, o.profile);
  }
  try {
    if (req.params.length) stmt.bind(req.params.map(toDuck));
    const reader = await stmt.runAndReadUntil(req.limit + 1);
    if (reader.currentRowCount > req.limit) throw tooManyRows(req.limit);
    const rows = renderRows(reader, { mode: "json", timezone: o.timezone });
    for (const r of rows) wireSafe(r);
    return rows;
  } catch (e) {
    throw mapQueryError(e, o.profile);
  } finally {
    stmt.destroySync();
  }
}

/**
 * Make an in-process value equal to what JSON.parse(JSON.stringify(value)) yields, so direct mode returns
 * exactly what reading through croft serve does: -0 becomes 0, and any bigint (json mode renders none) becomes its digits.
 * Everything else json mode renders already survives a JSON round trip unchanged. Rendered rows are fresh
 * objects, so they are fixed in place rather than copied.
 */
export function wireSafe(v: unknown): unknown {
  if (typeof v === "number") return Object.is(v, -0) ? 0 : v;
  if (typeof v === "bigint") return v.toString();
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    for (const k of Object.keys(o)) {
      const x = o[k];
      if (typeof x === "number" ? Object.is(x, -0) : typeof x === "bigint" || (x !== null && typeof x === "object")) o[k] = wireSafe(x);
    }
  }
  return v;
}
