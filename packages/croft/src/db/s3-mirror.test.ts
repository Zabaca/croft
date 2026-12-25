// The read-only S3 client a lake's backup uses (db/s3-mirror.ts; DESIGN.md D151): the signature against AWS's published example, and a listing
// and a download against the test store (which pages its listings at the size it is asked for).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startS3, type TestS3 } from "./mode-testkit.ts";
import { downloadObject, listObjects, objectSize, type S3Access, S3Failure, signV4 } from "./s3-mirror.ts";

describe("AWS signature version 4", () => {
  test("is AWS's own worked example (IAM ListUsers, 2015-08-30)", () => {
    const h = signV4({
      method: "GET", host: "iam.amazonaws.com", path: "/", query: { Action: "ListUsers", Version: "2010-05-08" },
      headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
      payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      keyId: "AKIDEXAMPLE", secretKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", region: "us-east-1", service: "iam", amzDate: "20150830T123600Z",
    });
    expect(h.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7",
    );
  });
});

let s3: TestS3;
let dir: string;
beforeAll(async () => {
  s3 = await startS3({ buckets: ["lakeb"], keys: { RKEY: "ro", WKEY: "rw" } });
  dir = mkdtempSync(join(tmpdir(), "croft-s3mirror-"));
  for (let i = 0; i < 25; i++) {
    const f = join(s3.root, "lakeb", "proj", "main", "t", `f${String(i).padStart(2, "0")} & more.parquet`);
    mkdirSync(join(f, ".."), { recursive: true });
    writeFileSync(f, "x".repeat(10 + i));
  }
  writeFileSync(join(s3.root, "lakeb", "other.txt"), "not this lake's");
});
afterAll(async () => {
  await s3.stop();
  rmSync(dir, { recursive: true, force: true });
});

const access = (over: Partial<S3Access> = {}): S3Access => ({ endpoint: s3.endpoint, region: "us-east-1", useSsl: false, urlStyle: "path", bucket: "lakeb", keyId: "RKEY", secretKey: "secret", ...over });

describe("a folder of a bucket", () => {
  test("is listed across pages, only under the prefix, with sizes", async () => {
    const seen: { key: string; size: number }[] = [];
    for await (const o of listObjects(access(), "proj/", 10)) seen.push(o);
    expect(seen.length).toBe(25);
    expect(seen[0]).toEqual({ key: "proj/main/t/f00 & more.parquet", size: 10 });
    expect(seen.every((o) => o.key.startsWith("proj/"))).toBe(true);
  });

  test("is downloaded byte for byte, and a size that is not the listing's is a failure that leaves no file", async () => {
    const to = join(dir, "out", "f03.parquet");
    await downloadObject(access(), "proj/main/t/f03 & more.parquet", to, 13);
    expect(readFileSync(to, "utf8")).toBe("x".repeat(13));
    await expect(downloadObject(access(), "proj/main/t/f04 & more.parquet", join(dir, "out", "f04.parquet"), 999)).rejects.toThrow(/came to 14 bytes/);
    expect(readdirSync(join(dir, "out"))).toEqual(["f03.parquet"]);
  });

  test("a key the store does not know is refused, and the error does not carry the key", async () => {
    const err = await (async () => {
      for await (const _ of listObjects(access({ keyId: "UNKNOWNKEYID1234" }), "proj/")) void _;
    })().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(S3Failure);
    expect((err as S3Failure).status).toBe(403);
    expect((err as Error).message).toContain("InvalidAccessKeyId");
    expect((err as Error).message).not.toContain("UNKNOWNKEYID1234");
  });
});

describe("an answer that is not the store's whole listing", () => {
  const answering = async (body: string, status = 200): Promise<unknown> => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(body, { status }) });
    try {
      const seen: string[] = [];
      for await (const o of listObjects(access({ endpoint: `127.0.0.1:${server.port}` }), "proj/")) seen.push(o.key);
      return seen;
    } catch (e) {
      return e;
    } finally {
      await server.stop(true);
    }
  };
  const item = "<Contents><Key>proj/a</Key><Size>1</Size></Contents>";
  const listing = (more: string) => `<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${more}</ListBucketResult>`;

  test("is refused, never read as a folder with less in it", async () => {
    for (const body of ["", "<html><body>Down for maintenance</body></html>", listing(`<IsTruncated>false</IsTruncated>${item}`).slice(0, 120),
      listing(item), listing(`<IsTruncated>true</IsTruncated>${item}`), listing(`<IsTruncated>false</IsTruncated><Contents><Key>proj/a</Key></Contents>`)]) {
      const got = await answering(body);
      expect(got, body).toBeInstanceOf(S3Failure);
    }
    expect(await answering(listing(`<IsTruncated>false</IsTruncated>${item}`))).toEqual(["proj/a"]);
    expect(await answering(listing("<IsTruncated>false</IsTruncated>"))).toEqual([]);
  });

  test("a file is asked for by its key: its size, or that the store has none, and anything else is a failure", async () => {
    expect(await objectSize(access(), "proj/main/t/f03 & more.parquet")).toBe(13);
    expect(await objectSize(access(), "proj/main/t/gone.parquet")).toBeNull();
    await expect(objectSize(access({ bucket: "nosuchbucket" }), "proj/main/t/gone.parquet")).rejects.toBeInstanceOf(S3Failure);
    await expect(objectSize(access({ keyId: "UNKNOWNKEYID1234" }), "proj/main/t/gone.parquet")).rejects.toBeInstanceOf(S3Failure);
  });
});

describe("a store that does not answer", () => {
  /** What downloadObject, a listing and a size make of a server that says `answer` to whatever is asked, and hangs up. */
  async function against(answer: string): Promise<unknown[]> {
    const { createServer } = await import("node:net");
    const server = createServer((c) => { c.once("data", () => c.end(answer)); });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const a = access({ endpoint: `127.0.0.1:${(server.address() as { port: number }).port}` });
    // A download makes its folder once an answer begins, and a dropped connection may be told before that (Bun 1.3.14).
    mkdirSync(join(dir, "cut"), { recursive: true });
    const failure = (p: Promise<unknown>) => p.then(() => "it was taken for an answer", (e: unknown) => e);
    try {
      return [
        await failure(downloadObject(a, "proj/x", join(dir, "cut", "x"), 1000)),
        await failure((async () => { for await (const o of listObjects(a, "proj/")) void o; })()),
        await failure(objectSize(a, "proj/x")),
      ];
    } finally {
      server.close();
    }
  }

  // Not an error of the folder the copy goes into, which is what a bare TypeError of fetch was taken for.
  test("a connection dropped before the answer, or in its middle, is the store's failure", async () => {
    for (const answer of ["", "HTTP/1.1 200 OK\r\ncontent-length: 1000\r\n\r\n<ListBucketResult>"]) {
      for (const e of await against(answer)) {
        expect(e).toBeInstanceOf(S3Failure);
        expect((e as S3Failure).message).toContain("the connection to the store failed during a read of");
      }
    }
    expect(readdirSync(join(dir, "cut"))).toEqual([]);
  });

  test("a redirect is not followed, and is the store's failure", async () => {
    for (const e of await against("HTTP/1.1 307 Temporary Redirect\r\nlocation: http://127.0.0.1:1/x\r\ncontent-length: 0\r\n\r\n")) {
      expect(e).toMatchObject({ code: "UnexpectedRedirect", message: expect.stringContaining("check lake.bucket.endpoint and lake.bucket.region") });
      expect(e).toBeInstanceOf(S3Failure);
    }
  });
});
