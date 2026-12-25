// A file of a lake that cannot be had (D220): it is not there, it is not the file the catalog names (cut short or
// overwritten), or the store refuses it. Each is told apart from a fault of the statement that met it. By itself, so that
// what @zabaca/croft/read bundles can use it (node: modules only).
import { CroftError } from "../core/errors.ts";

/** DuckLake names each file `ducklake-<uuid>.parquet`, with `-delete` for the rows deleted from one. */
const LAKE_FILE = /[^'"\s]*ducklake-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:-delete)?\.parquet/;
/** DuckDB's words for a file that is not there: the disk's, and the store's. */
const NOT_THERE = /No such file or directory|HTTP 404\b|NoSuchKey/;
/** A file that is there and not whole: the Parquet reader's words, and the store's for a range that starts past its end. */
const NOT_WHOLE = /No magic bytes found|too small to be a Parquet file|HTTP 416\b/;
/** A range that ends past the end of a cut file: the store sends what there is, and DuckDB names no file [V: 2.0.0]. */
const SHORT_ANSWER = /Content-Length from server mismatches requested range/;
/** httpfs's words for a request of the store that was refused, with what it did and to which path. */
const REFUSED_REQUEST = /HTTP [A-Z]+ error (\w+)(?: to)? '(s3:\/\/[^']*)' \(HTTP (401|403)\b|Request returned HTTP (401|403) for HTTP ([A-Z]+) to '([^']*)'/;
/** A local lake's file or folder this user may not open. */
const REFUSED_FILE = /Cannot open file "[^"]*": Permission denied/;

const RESTORE = "put it back at the same path from the lake-data/ of an earlier backup or the bucket's versions";
const restore = { kind: "manual" as const, description: `${RESTORE.replace("put it back", "put the file back")}`, requiresHuman: true };

/**
 * A statement that failed for a file of the lake, as an error that says why; else null. Only for errors of a lake's
 * instance, or ones that name a file as DuckLake does.
 */
export function lakeFileMissing(e: unknown): CroftError | null {
  const text = String((e as { message?: unknown } | null)?.message ?? "");
  // A commit that failed keeps its own words: whether it landed is checked by them (db/lake.ts isCommitFailure).
  if (/Failed to commit/i.test(text)) return null;
  const file = LAKE_FILE.exec(text)?.[0];
  if (file && NOT_THERE.test(text)) {
    return new CroftError("LAKE_FILE_MISSING", {
      message: `a file of the lake is not there: ${file}`,
      hint: `check with croft doctor that this is the lake's own store and that it is reached. If it is, the file is lost and waiting does not bring it back: ${RESTORE} (croft docs LAKE_FILE_MISSING)`,
      retryable: false, details: { file }, fix: restore,
    });
  }
  const short = SHORT_ANSWER.test(text);
  if (short || (file && NOT_WHOLE.test(text))) {
    return new CroftError("LAKE_FILE_MISSING", {
      message: short
        ? "a file of the lake is cut short: its store sent less of it than the lake's catalog says there is"
        : `a file of the lake is cut short or damaged: ${file}`,
      hint: `waiting does not mend it: ${short ? "croft backup names every file that is missing or cut short; put each" : "put the whole file"} back at the same path from the lake-data/ of an earlier backup or the bucket's versions (croft docs LAKE_FILE_MISSING)${short ? ". Should croft backup find every file whole, something between croft and the store does not serve a part of a file" : ""}`,
      retryable: false, details: { damaged: true, ...(file ? { file } : {}) }, fix: restore,
    });
  }
  const refused = REFUSED_REQUEST.exec(text);
  const denied = file && REFUSED_FILE.test(text) ? file : null;
  if (!refused && !denied) return null;
  const path = denied ?? refused![2] ?? refused![6]!;
  const status = refused?.[3] ?? refused?.[4];
  return new CroftError("LAKE_STORE_REFUSED", {
    message: denied
      ? `this user may not open a file of the lake: ${path}`
      : `the lake's store refused a request for ${path} (HTTP ${status})`,
    hint: denied
      ? "give the user croft runs as the right to read and write the lake's data folder; trying again will not help"
      : "ask the user to check the bucket key this command uses (the writer's for one that writes, the read-only key otherwise): that it has not expired or been revoked and may list and read the lake's folder, and the writer's write and delete there too. A machine whose clock is far off is refused as well. Trying again will not help (croft docs LAKE_STORE_REFUSED)",
    retryable: false, details: { path, ...(status ? { status: Number(status) } : {}) },
    fix: { kind: "manual", description: "ask the user to check the bucket key and what it may do in the lake's folder", requiresHuman: true },
  });
}
