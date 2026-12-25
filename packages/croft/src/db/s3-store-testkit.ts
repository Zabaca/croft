// A minimal S3-compatible object store for croft's lake-mode tests (DESIGN.md D118). Run as a child process of the
// test (see mode-testkit.ts), never installed and never left running:
//
//   bun s3-store-testkit.ts --root <dir> --bucket <name> --key <id>:rw --key <id>:ro [--port 0] [--tls-cert <pem> --tls-key <pem>]
//
// With a certificate and key (PEM files) it serves HTTPS, as a real store does; without them, plain HTTP. It prints `LISTENING <port>` once it serves. It speaks the part of S3 that DuckDB's httpfs uses against a bucket
// in path style over plain HTTP: HEAD, GET (with Range), PUT, DELETE, the ListObjectsV2 listing, multipart upload and
// the multi-object delete. It checks only WHO is asking, not the request signature: an access key id it does not
// know gets 403 InvalidAccessKeyId, and a read-only key that writes gets 403 AccessDenied, each echoing the key id
// in the XML body the way a real store's refusal does (so a test can prove croft redacts it). A bucket it was not
// given is 404 NoSuchBucket. Objects are files under <root>/<bucket>/, and no object is held in memory: a GET is sent
// from the file, an upload's parts wait in files under <root>/.uploads/. The store ends when the process that started
// it is gone.
import { closeSync, existsSync, mkdirSync, openSync, readSync, readdirSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { createHash, randomUUID } from "node:crypto";

function arg(name: string): string[] {
  const out: string[] = [];
  const a = process.argv;
  for (let i = 0; i < a.length; i++) if (a[i] === `--${name}` && a[i + 1] !== undefined) out.push(a[i + 1]!);
  return out;
}

const root = arg("root")[0]!;
const buckets = new Set(arg("bucket"));
const keys = new Map(arg("key").map((k) => { const [id, mode] = k.split(":"); return [id!, mode === "ro" ? "ro" : "rw"] as const; }));
mkdirSync(root, { recursive: true });
for (const b of buckets) mkdirSync(join(root, b), { recursive: true });

const xml = (status: number, body: string, headers: Record<string, string> = {}) =>
  new Response(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`, { status, headers: { "content-type": "application/xml", ...headers } });
const err = (status: number, code: string, message: string, extra = "") =>
  xml(status, `<Error><Code>${code}</Code><Message>${message}</Message>${extra}</Error>`);
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const uploads = new Map<string, Map<number, { file: string; md5: Buffer }>>();

/** The ETag of each object stored over HTTP, from its content, worked out as it arrived; with what the file was then. */
const tags = new Map<string, { tag: string; size: number; mtime: number }>();

/** An object's ETag. A file a test wrote or cut short itself is not the one that arrived: its size and time name it, so that the tag
 *  still changes with the content and nothing is read to say it. */
function etag(file: string, st: { size: number; mtimeMs: number }): string {
  const t = tags.get(file);
  return t && t.size === st.size && t.mtime === st.mtimeMs ? t.tag : `"${st.size.toString(16)}-${Math.trunc(st.mtimeMs * 1000).toString(16)}"`;
}

function remember(file: string, tag: string): Response {
  const st = statSync(file);
  tags.set(file, { tag, size: st.size, mtime: st.mtimeMs });
  return new Response("", { status: 200, headers: { etag: tag } });
}

/** A request's body written beside as it arrives, and put at `file` only once it is all there: an upload cut off leaves
 *  what was there, as on S3. Its MD5, or null for one cut off. */
async function receive(req: Request, file: string): Promise<Buffer | null> {
  const arriving = join(root, ".uploads", `arriving-${randomUUID()}`);
  mkdirSync(dirname(arriving), { recursive: true });
  const hash = createHash("md5");
  let received = 0;
  const fd = openSync(arriving, "w");
  try {
    if (req.body) for await (const chunk of req.body) {
      hash.update(chunk);
      received += chunk.byteLength;
      for (let at = 0; at < chunk.byteLength;) at += writeSync(fd, chunk, at);
    }
    // A body that ends early ends like any other: its length tells.
    if (received < Number(req.headers.get("content-length") ?? 0)) return null;
    mkdirSync(dirname(file), { recursive: true });
    renameSync(arriving, file);
    return hash.digest();
  } finally {
    closeSync(fd);
    rmSync(arriving, { force: true });
  }
}
const cutOff = () => err(400, "IncompleteBody", "The request body ended early.");

/** One file of the parts, in their order. */
function assemble(parts: readonly string[], file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const buf = Buffer.alloc(1 << 20);
  const out = openSync(file, "w");
  try {
    for (const part of parts) {
      const fd = openSync(part, "r");
      try {
        for (let n = readSync(fd, buf); n > 0; n = readSync(fd, buf)) {
          for (let at = 0; at < n;) at += writeSync(out, buf, at, n - at);
        }
      } finally {
        closeSync(fd);
      }
    }
  } finally {
    closeSync(out);
  }
}

// A test process that is killed, or ends without its teardown, would leave this one serving for ever.
const parent = process.ppid;
setInterval(() => {
  try {
    process.kill(parent, 0);
  } catch {
    process.exit(0);
  }
}, 500);

// Faults a test asks for over HTTP (POST /__control?failDeletes=N&status=500, GET /__control for the counts; no key needed, the
// store is on 127.0.0.1 and a child of the test): the next N requests that delete objects (a bulk delete or a single one) answer
// `status` and delete nothing, as R2 answered HTTP 500 to bulk deletes on a real lake. Counts say how many deletes were asked for
// and how many objects went. POST /__control?denyLists=1 makes every listing 403 AccessDenied, as to a key that may read and write but
// not list, until denyLists=0; denyReads=1 does the same to every read of an object, as to a key whose right to read was taken away,
// and expired=1 answers every request as S3 answers a session token past its time, 400 ExpiredToken.
const faults = { failDeletes: 0, status: 500, denyLists: 0, denyReads: 0, expired: 0 };
const counts = { deleteRequests: 0, failedDeletes: 0, objectsDeleted: 0 };

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p));
    else out.push(p);
  }
  return out;
}

const tlsCert = arg("tls-cert")[0];
const tlsKey = arg("tls-key")[0];

const server = Bun.serve({
  port: Number(arg("port")[0] ?? 0),
  hostname: "127.0.0.1",
  ...(tlsCert && tlsKey ? { tls: { cert: Bun.file(tlsCert), key: Bun.file(tlsKey) } } : {}),
  async fetch(req) {
    const url = new URL(req.url);
    const m = req.method;
    if (url.pathname === "/__control") {
      if (m === "POST") {
        faults.failDeletes = Number(url.searchParams.get("failDeletes") ?? faults.failDeletes);
        faults.status = Number(url.searchParams.get("status") ?? faults.status);
        faults.denyLists = Number(url.searchParams.get("denyLists") ?? faults.denyLists);
        faults.denyReads = Number(url.searchParams.get("denyReads") ?? faults.denyReads);
        faults.expired = Number(url.searchParams.get("expired") ?? faults.expired);
      }
      return new Response(JSON.stringify({ ...faults, ...counts }), { headers: { "content-type": "application/json" } });
    }
    const deleting = (m === "POST" && url.searchParams.has("delete")) || m === "DELETE";
    if (deleting && !url.searchParams.has("uploadId")) {
      counts.deleteRequests++;
      if (faults.failDeletes > 0) {
        faults.failDeletes--;
        counts.failedDeletes++;
        return err(faults.status, faults.status >= 500 ? "InternalError" : "SlowDown", "We encountered an internal error. Please try again.");
      }
    }
    const credential = /Credential=([^/,\s]+)\//.exec(req.headers.get("authorization") ?? "")?.[1];
    if (!credential || !keys.has(credential)) {
      return err(403, "InvalidAccessKeyId", "The AWS Access Key Id you provided does not exist in our records.", `<AWSAccessKeyId>${esc(credential ?? "")}</AWSAccessKeyId>`);
    }
    if (faults.expired) return m === "HEAD" ? new Response(null, { status: 400 }) : err(400, "ExpiredToken", "The provided token has expired.");
    const writes = m === "PUT" || m === "DELETE" || (m === "POST");
    if (writes && keys.get(credential) === "ro") {
      return err(403, "AccessDenied", "Access Denied", `<AWSAccessKeyId>${esc(credential)}</AWSAccessKeyId>`);
    }
    const [, bucket, ...rest] = decodeURIComponent(url.pathname).split("/");
    if (!bucket || !buckets.has(bucket)) return err(404, "NoSuchBucket", "The specified bucket does not exist", `<BucketName>${esc(bucket ?? "")}</BucketName>`);
    const key = rest.join("/");
    const file = join(root, bucket, key);

    if (!key) {
      if (m === "GET") {
        if (faults.denyLists) return err(403, "AccessDenied", "Access Denied");
        const prefix = url.searchParams.get("prefix") ?? "";
        const delimiter = url.searchParams.get("delimiter");
        const maxKeys = Math.max(1, Number(url.searchParams.get("max-keys") ?? 1000));
        const after = url.searchParams.get("continuation-token") ?? url.searchParams.get("start-after") ?? "";
        const everything = listFiles(join(root, bucket)).map((f) => relative(join(root, bucket), f)).filter((k) => k.startsWith(prefix)).sort();
        // As S3 pages a listing: a key and a rolled-up folder (a common prefix) are one entry each, in order, `max-keys` entries to a page, and the
        // token names the last entry sent. Paging the keys first and rolling up after sends a folder of more than a page of keys once per page.
        const entries: { name: string; key: boolean }[] = [];
        for (const k of everything) {
          const rel = k.slice(prefix.length);
          const cut = delimiter ? rel.indexOf(delimiter) : -1;
          const name = cut >= 0 ? prefix + rel.slice(0, cut + delimiter!.length) : k;
          if (cut >= 0 && entries.at(-1)?.name === name) continue;
          entries.push({ name, key: cut < 0 });
        }
        const left = entries.filter((e) => e.name > after);
        const page = left.slice(0, maxKeys);
        const truncated = left.length > page.length;
        const contents = page.filter((e) => e.key).map((e) => {
          const st = statSync(join(root, bucket, e.name));
          return `<Contents><Key>${esc(e.name)}</Key><LastModified>${st.mtime.toISOString()}</LastModified><ETag>${etag(join(root, bucket, e.name), st)}</ETag><Size>${st.size}</Size><StorageClass>STANDARD</StorageClass></Contents>`;
        });
        const prefixes = page.filter((e) => !e.key).map((e) => e.name);
        const all = page.map((e) => e.name);
        return xml(200, `<ListBucketResult><Name>${bucket}</Name><Prefix>${esc(prefix)}</Prefix><KeyCount>${contents.length}</KeyCount><MaxKeys>${maxKeys}</MaxKeys><IsTruncated>${truncated}</IsTruncated>${truncated ? `<NextContinuationToken>${esc(all[all.length - 1]!)}</NextContinuationToken>` : ""}${contents.join("")}${[...prefixes].map((p) => `<CommonPrefixes><Prefix>${esc(p)}</Prefix></CommonPrefixes>`).join("")}</ListBucketResult>`);
      }
      if (m === "POST" && url.searchParams.has("delete")) {
        const body = await req.text();
        const gone = [...body.matchAll(/<Key>([^<]*)<\/Key>/g)].map((x) => x[1]!);
        for (const k of gone) rmSync(join(root, bucket, k), { force: true });
        counts.objectsDeleted += gone.length;
        return xml(200, `<DeleteResult>${gone.map((k) => `<Deleted><Key>${k}</Key></Deleted>`).join("")}</DeleteResult>`);
      }
      return err(400, "InvalidRequest", "unsupported bucket request");
    }

    if (m === "POST" && url.searchParams.has("uploads")) {
      const id = randomUUID();
      uploads.set(id, new Map());
      return xml(200, `<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${esc(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (m === "PUT" && url.searchParams.has("uploadId")) {
      const id = url.searchParams.get("uploadId")!;
      const parts = uploads.get(id);
      if (!parts) return err(404, "NoSuchUpload", "no such upload");
      const n = Number(url.searchParams.get("partNumber"));
      const part = join(root, ".uploads", id, String(n));
      const md5 = await receive(req, part);
      if (!md5) return cutOff();
      parts.set(n, { file: part, md5 });
      return new Response("", { status: 200, headers: { etag: `"${md5.toString("hex")}"` } });
    }
    if (m === "POST" && url.searchParams.has("uploadId")) {
      const id = url.searchParams.get("uploadId")!;
      const parts = uploads.get(id);
      if (!parts) return err(404, "NoSuchUpload", "no such upload");
      const ordered = [...parts.entries()].sort((a, b) => a[0] - b[0]).map(([, p]) => p);
      assemble(ordered.map((p) => p.file), file);
      uploads.delete(id);
      rmSync(join(root, ".uploads", id), { recursive: true, force: true });
      // As S3 names a multipart object: the MD5 of the parts' MD5s, and how many there were.
      const tag = `"${createHash("md5").update(Buffer.concat(ordered.map((p) => p.md5))).digest("hex")}-${ordered.length}"`;
      remember(file, tag);
      return xml(200, `<CompleteMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${esc(key)}</Key><ETag>${tag}</ETag></CompleteMultipartUploadResult>`);
    }
    if (m === "PUT") {
      const md5 = await receive(req, file);
      return md5 ? remember(file, `"${md5.toString("hex")}"`) : cutOff();
    }
    if (m === "DELETE") {
      counts.objectsDeleted++;
      rmSync(file, { force: true });
      return new Response(null, { status: 204 });
    }
    if (m === "GET" || m === "HEAD") {
      if (faults.denyReads) return m === "HEAD" ? new Response(null, { status: 403 }) : err(403, "AccessDenied", "Access Denied");
      if (!existsSync(file) || statSync(file).isDirectory()) return m === "HEAD" ? new Response(null, { status: 404 }) : err(404, "NoSuchKey", "The specified key does not exist.", `<Key>${esc(key)}</Key>`);
      const st = statSync(file);
      const headers = { "last-modified": st.mtime.toUTCString(), etag: etag(file, st), "accept-ranges": "bytes" };
      if (m === "HEAD") return new Response(null, { status: 200, headers: { ...headers, "content-length": String(st.size) } });
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("range") ?? "");
      if (range) {
        const from = Number(range[1]);
        // A range that starts past the end has nothing to send, and S3 says so.
        if (from >= st.size) return err(416, "InvalidRange", "The requested range is not satisfiable");
        const to = range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
        return new Response(Bun.file(file).slice(from, to + 1), { status: 206, headers: { ...headers, "content-range": `bytes ${from}-${to}/${st.size}` } });
      }
      // Bun answers an empty file with 204, and S3 an empty object with 200.
      return new Response(st.size ? Bun.file(file) : "", { status: 200, headers });
    }
    return err(405, "MethodNotAllowed", "method not allowed");
  },
});
console.log(`LISTENING ${server.port}`);
