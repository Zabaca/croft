// A file of a lake that is not there (D220), told apart from every other failure. By itself, so that what
// @zabaca/croft/read bundles can use it (node: modules only).
import { CroftError } from "../core/errors.ts";

/** DuckLake names each file `ducklake-<uuid>.parquet`, with `-delete` for the rows deleted from one. */
const LAKE_FILE = /[^'"\s]*ducklake-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:-delete)?\.parquet/;
/** DuckDB's words for a file that is not there: the disk's, and the store's. */
const NOT_THERE = /No such file or directory|HTTP 404\b|NoSuchKey/;

/** A statement that could not read a file of the lake because there is none, as an error that names it; else null. */
export function lakeFileMissing(e: unknown): CroftError | null {
  const text = String((e as { message?: unknown } | null)?.message ?? "");
  const file = NOT_THERE.test(text) ? LAKE_FILE.exec(text)?.[0] : undefined;
  if (!file) return null;
  return new CroftError("LAKE_FILE_MISSING", {
    message: `a file of the lake is not there: ${file}`,
    hint: "check with croft doctor that this is the lake's own store and that it is reached. If it is, the file is lost and waiting does not bring it back: put it back at the same path from an earlier backup or the bucket's versions (croft docs LAKE_FILE_MISSING)",
    retryable: false, details: { file },
    fix: { kind: "manual", description: "put the file back at the same path from the lake-data/ of an earlier backup or the bucket's versions", requiresHuman: true },
  });
}
