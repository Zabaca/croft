// What a failed statement of a lake is said to be (db/lake-file-missing.ts), from DuckDB's own words [V: 2.0.0].
import { describe, expect, test } from "bun:test";
import { lakeFileMissing } from "./lake-file-missing.ts";

const UUID = "01a2ab6f-2826-747b-97da-888813ee5e51";
const FILE = `main/t/ducklake-${UUID}.parquet`;
const IN_BUCKET = `s3://lakeb/proj/${FILE}`;
const ON_DISK = `/x/data/${FILE}`;
const LAKE = ["s3://lakeb/proj/", "/x/data/"];
const made = (message: string) => {
  const e = lakeFileMissing(new Error(message), LAKE);
  return e && { code: e.code, message: e.problem.message, hint: e.problem.hint, ...(e.problem.details ? { details: e.problem.details } : {}), retryable: e.problem.retryable };
};
const SHORT = "HTTP Error: Content-Length from server mismatches requested range, server may not support range requests. You can try to resolve this by enabling `SET force_download=true`";

describe("a file of a lake that cannot be had", () => {
  test("not there", () => {
    for (const message of [`IO Error: Cannot open file "${ON_DISK}": No such file or directory`, `HTTP Error: HTTP GET error reading '${IN_BUCKET}' (HTTP 404 Not Found)`]) {
      expect(made(message)).toMatchObject({ code: "LAKE_FILE_MISSING", message: expect.stringContaining("is not there"), retryable: false });
    }
  });

  test("cut short or damaged, named when DuckDB names it; what a store sent may be an outage, and it says so", () => {
    for (const message of [`Invalid Input Error: No magic bytes found at end of file '${IN_BUCKET}'`, `Invalid Input Error: File '${IN_BUCKET}' too small to be a Parquet file`,
      `HTTP Error: HTTP GET error reading '${IN_BUCKET}' (HTTP 416 Requested Range Not Satisfiable)`]) {
      expect(made(message)).toMatchObject({ code: "LAKE_FILE_MISSING", details: { damaged: true, file: IN_BUCKET }, hint: expect.stringMatching(/^the store may not be answering properly.*croft doctor/) });
    }
    const local = made(`Invalid Input Error: No magic bytes found at end of file '${ON_DISK}'`)!;
    expect(local.hint).toStartWith("waiting does not mend it");
    const short = made(SHORT)!;
    expect(short).toMatchObject({ code: "LAKE_FILE_MISSING", details: { damaged: true }, hint: expect.stringMatching(/^the store may not be answering properly.*croft doctor/) });
    expect(short.message).toBe("a file of the lake came back short: its store sent less of it than the lake's catalog says there is");
  });

  test("refused by the store, with the path and the status and nothing of the key", () => {
    const said = made(`HTTP Error: HTTP GET error reading '${IN_BUCKET}' (HTTP 403 Forbidden)\n\nInvalidAccessKeyId: no such key\nInvalid Access Key: "AKIAEXAMPLE"`)!;
    expect(said).toMatchObject({ code: "LAKE_STORE_REFUSED", message: `the lake's store refused a request for ${IN_BUCKET} (HTTP 403)`, details: { path: IN_BUCKET, status: 403 }, retryable: false });
    for (const message of [`HTTP Error: HTTP PUT error uploading to '${IN_BUCKET}' (HTTP 403 Forbidden)`,
      "HTTP Error: Failed to get files scheduled for deletion from DuckLake: HTTP GET error listing 's3://lakeb/proj/' (HTTP 401 Unauthorized)",
      `HTTP Error: Request returned HTTP 403 for HTTP POST to '${IN_BUCKET}'`]) {
      expect(made(message)?.code).toBe("LAKE_STORE_REFUSED");
    }
    expect(made(`IO Error: Cannot open file "${ON_DISK}": Permission denied`)).toMatchObject({ code: "LAKE_STORE_REFUSED", message: expect.stringContaining("may not open") });
  });

  test("an expired session token is a refusal, though S3 answers it 400", () => {
    const said = made(`HTTP Error: HTTP GET error reading '${IN_BUCKET}' (HTTP 400 Bad Request)\n\nExpiredToken: The provided token has expired.\n\nBad Request - this can be caused by the S3 region being set incorrectly.`)!;
    expect(said).toMatchObject({ code: "LAKE_STORE_REFUSED", message: expect.stringContaining("the session token has expired"), details: { status: 400 } });
    expect(made(`HTTP Error: HTTP GET error reading '${IN_BUCKET}' (HTTP 400 Bad Request)\n\nAuthorizationHeaderMalformed: the region is wrong`)).toBeNull();
  });

  test("a query string is in neither the message nor the details", () => {
    const said = made("HTTP Error: HTTP GET error reading 's3://lakeb/proj/x?X-Amz-Signature=SECRETSIG' (HTTP 403 Forbidden)")!;
    expect(said).toMatchObject({ details: { path: "s3://lakeb/proj/x" } });
    expect(JSON.stringify(said)).not.toContain("SECRETSIG");
  });

  test("a phrase counts only where DuckDB's message begins: quoted further in, it is a value of somebody's", () => {
    for (const quoted of [SHORT, `HTTP Error: HTTP GET error reading '${IN_BUCKET}' (HTTP 403 Forbidden)`, `IO Error: Cannot open file "${ON_DISK}": No such file or directory`,
      `Invalid Input Error: No magic bytes found at end of file '${IN_BUCKET}'`, "Request returned HTTP 403 for HTTP GET to 's3://lakeb/proj/x'"]) {
      for (const message of [`Conversion Error: Could not convert string "${quoted}" to INT32`, `Conversion Error: Could not convert string '${quoted}' to INT32`, `Binder Error: ${quoted}`,
        `Invalid Input Error: CSV Error on Line: 2\nOriginal Line: ${quoted}`, `Invalid Input Error: ${quoted}`]) {
        expect(lakeFileMissing(new Error(message), LAKE), message).toBeNull();
      }
    }
  });

  test("a path outside the lake's own folder is not the lake's", () => {
    for (const elsewhere of [`s3://lakeb/other/${FILE}`, `s3://somebody/proj/${FILE}`, `s3://lakeb/proj-old/${FILE}`, `https://example.com/proj/${FILE}`]) {
      for (const message of [`HTTP Error: HTTP GET error reading '${elsewhere}' (HTTP 403 Forbidden)`, `HTTP Error: HTTP GET error reading '${elsewhere}' (HTTP 404 Not Found)`,
        `Invalid Input Error: No magic bytes found at end of file '${elsewhere}'`]) {
        expect(lakeFileMissing(new Error(message), LAKE), message).toBeNull();
      }
    }
    for (const message of [`IO Error: Cannot open file "/x/files/ducklake-${UUID}.parquet": Permission denied`, `Invalid Input Error: No magic bytes found at end of file 'files/ducklake-${UUID}.parquet'`]) {
      expect(lakeFileMissing(new Error(message), LAKE), message).toBeNull();
    }
  });

  test("a process with no lake says nothing is a lake's", () => {
    for (const message of [SHORT, `HTTP Error: HTTP GET error reading '${IN_BUCKET}' (HTTP 403 Forbidden)`, `IO Error: Cannot open file "${ON_DISK}": No such file or directory`]) {
      expect(lakeFileMissing(new Error(message), []), message).toBeNull();
    }
  });

  test("anything else is left as it is", () => {
    for (const message of [
      // A commit that failed keeps its words, by which it is checked whether it landed (db/lake.ts).
      `TransactionContext Error: Failed to commit DuckLake transaction: HTTP Error: HTTP PUT error uploading to '${IN_BUCKET}' (HTTP 403 Forbidden)`,
      `HTTP Error: HTTP GET error reading '${IN_BUCKET}' (HTTP 500 Internal Server Error)`,
      'IO Error: Cannot open file "/x/data/files/sales.csv": Permission denied',
      "Invalid Input Error: No magic bytes found at end of file '/x/data/broken.parquet'",
      "Conversion Error: Could not convert string 'HTTP 403' to INT32",
    ]) {
      expect(lakeFileMissing(new Error(message), LAKE), message).toBeNull();
    }
  });
});
