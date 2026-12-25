// A file of a lake that cannot be had (D220): it is not there, it is not the file the catalog names (cut short or
// overwritten), or the store refuses it. Each is told apart from a fault of the statement that met it. By itself, so that
// what @zabaca/croft/read bundles can use it (node: modules only).
//
// DuckDB quotes values in its messages (a cast that fails, say), and a value may hold any words. So a phrase counts only
// where DuckDB's own message begins, and only about a path in the folder of a lake this process has opened.
import { CroftError } from "../core/errors.ts";

const folders = new Set<string>();

/** The folder a lake's files are in (`s3://<bucket>/<folder>/`, or a local one), noted as each instance of a lake is made
 *  (db/connect.ts). A process that has noted none has no lake, and nothing it meets is said to be a lake's. */
export function noteLakeFolder(folder: string): void {
  folders.add(folder);
}

/** How a message of DuckDB's begins: the kind of error, and DuckLake's words where it puts them before the store's. */
const HEAD = /^(?:Failed to [a-z ]+: )?(HTTP|IO|Invalid Input) Error: (?:Failed to [^:'"\n]* DuckLake: (?:(?:HTTP|IO|Invalid Input) Error: )?)?/;
const STORE_ANSWERED = /^HTTP [A-Z]+ error [A-Za-z -]*'(s3:\/\/[^'\n]*)' \(HTTP (\d{3})\b/;
const REQUEST_ANSWERED = /^Request returned HTTP (\d{3}) for HTTP [A-Z]+ to '(s3:\/\/[^'\n]*)'/;
const SHORT_ANSWER = /^Content-Length from server mismatches requested range/;
const CANNOT_OPEN = /^Cannot open file "([^"\n]*)": (No such file or directory|Permission denied)/;
const NOT_PARQUET = /^(?:No magic bytes found at end of file '([^'\n]*)'|File '([^'\n]*)' too small to be a Parquet file)/;
/** In the lines the store's answer adds under DuckDB's first one. */
const EXPIRED = /^ExpiredToken\b|<Code>ExpiredToken</m;
/** DuckLake names each file `ducklake-<uuid>.parquet`, with `-delete` for the rows deleted from one. */
const LAKE_FILE = /\/ducklake-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:-delete)?\.parquet$/;

const RESTORE = "put it back at the same path from the lake-data/ of an earlier backup or the bucket's versions";
const RESTORE_FILE = RESTORE.replace("put it back", "put the file back");
/** Before anything is called lost or damaged that a store sent: an outage answers in the same words. */
const STORE_FIRST = "the store may not be answering properly (an outage, or something between croft and it): check with croft doctor, and try again once the store answers as it should. If this stays, ";

const manual = (description: string) => ({ kind: "manual" as const, description, requiresHuman: true });

/** `lakeFolders` is what this process has noted, and a test's own. */
export function lakeFileMissing(e: unknown, lakeFolders: Iterable<string> = folders): CroftError | null {
  const text = String((e as { message?: unknown } | null)?.message ?? "");
  if (/Failed to commit/i.test(text)) return null;
  const head = HEAD.exec(text);
  const mine = [...lakeFolders];
  if (!head || !mine.length) return null;
  const kind = head[1];
  const said = text.slice(head[0].length);
  const inLake = (path: string) => mine.some((folder) => path.startsWith(folder));
  const lakeFile = (path: string | undefined) => (path && inLake(path) && LAKE_FILE.test(path) ? path : null);

  if (kind === "HTTP") {
    // The message names no file, so only that the process has a lake says it was the lake's: croft refuses every other
    // remote source before it is asked.
    if (SHORT_ANSWER.test(said)) return short();
    const stored = STORE_ANSWERED.exec(said);
    const requested = stored ? null : REQUEST_ANSWERED.exec(said);
    // Never a query string: a signed address carries its signature there.
    const path = (stored?.[1] ?? requested?.[2])?.split("?")[0];
    if (!path || !inLake(path)) return null;
    const status = Number(stored?.[2] ?? requested![1]);
    const expired = status === 400 && EXPIRED.test(text);
    if (status === 401 || status === 403 || expired) return refused(path, status, expired);
    if (!lakeFile(path)) return null;
    return status === 404 ? missing(path) : status === 416 ? damaged(path) : null;
  }
  if (kind === "IO") {
    const open = CANNOT_OPEN.exec(said);
    const file = lakeFile(open?.[1]);
    if (!file) return null;
    return open![2] === "Permission denied" ? denied(file) : missing(file);
  }
  const bytes = NOT_PARQUET.exec(said);
  const file = lakeFile(bytes?.[1] ?? bytes?.[2]);
  return file ? damaged(file) : null;
}

function missing(file: string): CroftError {
  return new CroftError("LAKE_FILE_MISSING", {
    message: `a file of the lake is not there: ${file}`,
    hint: `check with croft doctor that this is the lake's own store and that it is reached. If it is, the file is lost and waiting does not bring it back: ${RESTORE} (croft docs LAKE_FILE_MISSING)`,
    retryable: false, details: { file }, fix: manual(RESTORE_FILE),
  });
}

function damaged(file: string): CroftError {
  const stored = file.startsWith("s3://");
  return new CroftError("LAKE_FILE_MISSING", {
    message: stored ? `a file of the lake did not come back whole: ${file}` : `a file of the lake is cut short or damaged: ${file}`,
    hint: stored
      ? `${STORE_FIRST}the file is cut short or damaged and waiting does not mend it: put the whole file back at the same path from the lake-data/ of an earlier backup or the bucket's versions (croft docs LAKE_FILE_MISSING)`
      : "waiting does not mend it: put the whole file back at the same path from the lake-data/ of an earlier backup or the bucket's versions (croft docs LAKE_FILE_MISSING)",
    retryable: false, details: { damaged: true, file }, fix: manual(stored ? `check with croft doctor that the store answers properly, and if it does, ${RESTORE_FILE}` : RESTORE_FILE),
  });
}

function short(): CroftError {
  return new CroftError("LAKE_FILE_MISSING", {
    message: "a file of the lake came back short: its store sent less of it than the lake's catalog says there is",
    hint: `${STORE_FIRST}the file is cut short and waiting does not mend it: croft backup names every file that is missing or cut short; put each back at the same path from the lake-data/ of an earlier backup or the bucket's versions. Should croft backup find every file whole, something between croft and the store does not serve a part of a file (croft docs LAKE_FILE_MISSING)`,
    retryable: false, details: { damaged: true }, fix: manual(`check with croft doctor that the store answers properly, and if it does, ${RESTORE_FILE}`),
  });
}

function refused(path: string, status: number, expired: boolean): CroftError {
  return new CroftError("LAKE_STORE_REFUSED", {
    message: `the lake's store refused a request for ${path} (HTTP ${status}${expired ? ", the session token has expired" : ""})`,
    hint: "ask the user to check the bucket key this command uses (the writer's for one that writes, the read-only key otherwise): that it has not expired or been revoked and may list and read the lake's folder, and the writer's write and delete there too. A machine whose clock is far off is refused as well. Trying again will not help (croft docs LAKE_STORE_REFUSED)",
    retryable: false, details: { path, status }, fix: manual("ask the user to check the bucket key and what it may do in the lake's folder"),
  });
}

function denied(path: string): CroftError {
  return new CroftError("LAKE_STORE_REFUSED", {
    message: `this user may not open a file of the lake: ${path}`,
    hint: "give the user croft runs as the right to read and write the lake's data folder; trying again will not help",
    retryable: false, details: { path }, fix: manual("ask the user to give this user the right to read and write the lake's data folder"),
  });
}
