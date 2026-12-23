// The public types of @zabaca/croft/test. A declaration file of its own, so a project's tsc checks a test against
// these and not against croft's sources (testing/index.ts implements them).
import type { Problem } from "../core/types.ts";
import type { ColumnPin, Row } from "../types.ts";

export type { ColumnPin, Problem, Row };

/**
 * The made-up rows of one asset: what its rows() would yield (an ingest or a TypeScript transform), or what its
 * SELECT would return (an SQL asset). croft loads them as it loads a real run's rows.
 *
 * A column's type is the asset's `columns` where it declares one (for an SQL asset, what its SELECT gives over the
 * declared columns of what it reads), else the one given in `columns` here, else inferred from the values by the
 * rules a run uses. Give the type wherever the values could mislead: an amount the API sends as text, a timestamp
 * that is NULL in every made-up row.
 */
export type GivenRows = readonly object[] | { rows: readonly object[]; columns?: Record<string, ColumnPin> };

/** One request the code made: ctx.http and fetch. `url` carries the query. */
export interface TestRequest {
  method: string;
  url: string;
  headers: Headers;
  body: string | null;
}

export interface BuildOptions {
  /** A folder in the project (the one with croft.json, or any under it). Default: the current folder. */
  root?: string;
  /** Assets to take as given: their code does not run. Every ingest the build reads is listed here. */
  given?: Record<string, GivenRows>;
  /**
   * Answers each request. Return a Response, or any other value to send it as a JSON body with status 200.
   * undefined, like no `http` at all, means the request was not expected: the build fails and nothing is sent.
   */
  http?: (request: TestRequest) => unknown;
  /** What ctx.secret() returns, by name, and what process.env holds for that name in asset code. The secrets the
   *  project declares and the names in its .env files read as unset unless given here; secretsFrom is not run. */
  secrets?: Record<string, string>;
  /** ctx.since of an ingest the build runs, by asset, handed over as written. */
  since?: Record<string, string | number>;
  /** The time: `new Date()` and `Date.now()` in the asset's code, and the _loaded_at of what is built. SQL's now()
   *  and current_date are DuckDB's clock, not this one. */
  now?: Date | string;
}

export interface TestCheck {
  /** As written: "unique(id)", "amount >= 0". */
  check: string;
  ok: boolean;
  /** false for a warning. */
  blocking: boolean;
  /** Rows that fail it (min_rows: rows missing). */
  failing?: number;
  sample?: Row[];
}

export interface TestColumn {
  name: string;
  /** DuckDB's type name. */
  type: string;
  /** Where a given asset's type came from; "built" for an asset the build made. */
  from: "declared" | "given" | "inferred" | "built";
}

/** What a build made. Each method takes the name of an asset that was built or given. */
export interface Built {
  /** The table's rows in the order written, without croft's _loaded_at and _file, with values as
   *  `croft query --json` gives them. Throws for an asset a failed check kept from being built. */
  rows<T extends object = Row>(asset: string): T[];
  /** Every check and warning, passed or failed. A failed blocking check keeps what reads the asset from being
   *  built, as in a run; min_rows is reported and keeps nothing back. */
  checks(asset: string): TestCheck[];
  columns(asset: string): TestColumn[];
  /** croft's warnings from loading it (MIXED_TYPES, ...). */
  warnings(asset: string): Problem[];
  /** What the asset printed: ctx.log, console. */
  log(asset: string): string;
}

/**
 * Build the named assets, and the transforms between them and what is `given`, in a warehouse of their own that
 * is deleted before this returns. The project's warehouse, lake and run state are not touched, and no request
 * leaves the machine through ctx.http or fetch.
 *
 * A named ingest that is not given runs its own code. Rejects when a build fails for any reason but a check: the
 * error's message starts with croft's code, and `problem` holds the rest.
 */
export declare function build(assets: string | readonly string[], options?: BuildOptions): Promise<Built>;
