// What a failed statement of a lake is said to be (db/lake-file-missing.ts), from DuckDB's own words [V: 2.0.0].
import { describe, expect, test } from "bun:test";
import { lakeFileMissing } from "./lake-file-missing.ts";

const FILE = "main/t/ducklake-01a2ab6f-2826-747b-97da-888813ee5e51.parquet";
const IN_BUCKET = `s3://lakeb/proj/${FILE}`;
const made = (message: string) => {
  const e = lakeFileMissing(new Error(message));
  return e && { code: e.code, message: e.problem.message, ...(e.problem.details ? { details: e.problem.details } : {}), retryable: e.problem.retryable };
};

describe("a file of a lake that cannot be had", () => {
  test("not there", () => {
    for (const message of [`IO Error: Cannot open file "/x/${FILE}": No such file or directory`, `HTTP Error: HTTP GET error reading '${IN_BUCKET}' (HTTP 404 Not Found)`]) {
      expect(made(message)).toMatchObject({ code: "LAKE_FILE_MISSING", message: expect.stringContaining("is not there"), retryable: false });
    }
  });

  test("cut short or damaged, named when DuckDB names it", () => {
    for (const message of [`Invalid Input Error: No magic bytes found at end of file '${IN_BUCKET}'`, `Invalid Input Error: File '${IN_BUCKET}' too small to be a Parquet file`,
      `HTTP Error: HTTP GET error reading '${IN_BUCKET}' (HTTP 416 Requested Range Not Satisfiable)`]) {
      expect(made(message)).toMatchObject({ code: "LAKE_FILE_MISSING", details: { damaged: true, file: IN_BUCKET } });
    }
    const short = made("HTTP Error: Content-Length from server mismatches requested range, server may not support range requests. You can try to resolve this by enabling `SET force_download=true`")!;
    expect(short).toMatchObject({ code: "LAKE_FILE_MISSING", details: { damaged: true } });
    expect(short.message).toBe("a file of the lake is cut short: its store sent less of it than the lake's catalog says there is");
  });

  test("refused by the store, with the path and the status and nothing of the key", () => {
    const said = made(`HTTP Error: HTTP GET error reading '${IN_BUCKET}' (HTTP 403 Forbidden)\n\nInvalidAccessKeyId: no such key\nInvalid Access Key: "AKIAEXAMPLE"`)!;
    expect(said).toEqual({ code: "LAKE_STORE_REFUSED", message: `the lake's store refused a request for ${IN_BUCKET} (HTTP 403)`, details: { path: IN_BUCKET, status: 403 }, retryable: false });
    for (const message of [`HTTP Error: HTTP PUT error uploading to '${IN_BUCKET}' (HTTP 403 Forbidden)`, "HTTP Error: Failed to get files: HTTP GET error listing 's3://lakeb/proj/' (HTTP 401 Unauthorized)",
      `HTTP Error: Request returned HTTP 403 for HTTP POST to '${IN_BUCKET}'`]) {
      expect(made(message)?.code).toBe("LAKE_STORE_REFUSED");
    }
    expect(made(`IO Error: Cannot open file "/x/${FILE}": Permission denied`)).toMatchObject({ code: "LAKE_STORE_REFUSED", message: expect.stringContaining("may not open") });
  });

  test("anything else is left as it is", () => {
    for (const message of [
      // A commit that failed keeps its words, by which it is checked whether it landed (db/lake.ts).
      `TransactionContext Error: Failed to commit DuckLake transaction: HTTP Error: HTTP PUT error uploading to '${IN_BUCKET}' (HTTP 403 Forbidden)`,
      `HTTP Error: HTTP GET error reading '${IN_BUCKET}' (HTTP 500 Internal Server Error)`,
      'IO Error: Cannot open file "/x/files/sales.csv": Permission denied',
      "Invalid Input Error: No magic bytes found at end of file '/x/files/broken.parquet'",
      "Conversion Error: Could not convert string 'HTTP 403' to INT32",
    ]) {
      expect(lakeFileMissing(new Error(message)), message).toBeNull();
    }
  });
});
