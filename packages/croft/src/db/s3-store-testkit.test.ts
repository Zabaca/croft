// The test store itself (s3-store-testkit.ts): what it sends is what it was given, its ETag follows the content, and it
// does not outlive the process that started it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "../run/testkit.ts";
import { startS3, type TestS3 } from "./mode-testkit.ts";

let s3: TestS3;
beforeAll(async () => {
  s3 = await startS3({ buckets: ["b"], keys: { K: "rw" } });
});
afterAll(() => s3.stop());

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const call = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
  fetch(`http://${s3.endpoint}/b/${path}`, { ...init, headers: { authorization: "AWS4-HMAC-SHA256 Credential=K/x", ...init.headers } });
const tagOf = async (path: string) => (await call(path, { method: "HEAD" })).headers.get("etag");

describe("the test store", () => {
  test("an object comes back whole or in part, under one ETag that changes with its content", async () => {
    const put = await call("o", { method: "PUT", body: "0123456789" });
    const tag = put.headers.get("etag")!;
    expect(tag).toBe(`"781e5e245d69b566979b86e28d23f2c7"`);
    const head = await call("o", { method: "HEAD" });
    expect(head.headers.get("content-length")).toBe("10");
    expect(head.headers.get("etag")).toBe(tag);
    const whole = await call("o");
    expect([whole.status, await whole.text(), whole.headers.get("etag")]).toEqual([200, "0123456789", tag]);
    const part = await call("o", { headers: { range: "bytes=2-5" } });
    expect([part.status, await part.text(), part.headers.get("content-range")]).toEqual([206, "2345", "bytes 2-5/10"]);
    expect((await call("o", { headers: { range: "bytes=10-12" } })).status).toBe(416);

    await call("o", { method: "PUT", body: "9876543210" });
    expect(await tagOf("o")).not.toBe(tag);
    // A test that cuts an object short on the disk itself.
    const again = await tagOf("o");
    writeFileSync(join(s3.root, "b", "o"), "98");
    expect(await tagOf("o")).not.toBe(again);
    expect(await (await call("o")).text()).toBe("98");
  });

  test("an empty object is answered 200, and an upload cut off keeps the object that was there", async () => {
    await call("empty", { method: "PUT", body: "" });
    const got = await call("empty");
    expect([got.status, await got.text()]).toEqual([200, ""]);

    await call("kept", { method: "PUT", body: "x".repeat(100) });
    const [host, port] = s3.endpoint.split(":");
    await new Promise<void>((done, failed) => {
      const socket = connect(Number(port), host!, () => {
        socket.end(`PUT /b/kept HTTP/1.1\r\nHost: x\r\nAuthorization: AWS4-HMAC-SHA256 Credential=K/x\r\nContent-Length: 1000\r\n\r\n${"y".repeat(10)}`);
      });
      socket.on("error", failed).on("close", () => done()).resume();
    });
    // Nothing answers the one who left: wait for what the store received to be cleared away.
    await until(() => !readdirSync(join(s3.root, ".uploads")).some((f) => f.startsWith("arriving-")));
    expect(await (await call("kept")).text()).toBe("x".repeat(100));
  });

  test("a multipart upload is its parts in order", async () => {
    const id = /<UploadId>([^<]+)</.exec(await (await call("m?uploads", { method: "POST" })).text())![1]!;
    for (const [n, body] of [[2, "world"], [1, "hello "]] as const) await call(`m?uploadId=${id}&partNumber=${n}`, { method: "PUT", body });
    const done = await (await call(`m?uploadId=${id}`, { method: "POST" })).text();
    const got = await call("m");
    expect(await got.text()).toBe("hello world");
    expect(done).toContain(`<ETag>${got.headers.get("etag")}</ETag>`);
    expect(got.headers.get("etag")).toEndWith(`-2"`);
  });

  test("it ends when the process that started it is gone", async () => {
    const root = mkdtempSync(join(tmpdir(), "croft-s3-orphan-"));
    const script = `const c = Bun.spawn([process.execPath, ${JSON.stringify(join(import.meta.dir, "s3-store-testkit.ts"))}, "--root", ${JSON.stringify(root)}], { stdout: "pipe" });
      await c.stdout.getReader().read(); console.log(c.pid); await c.exited;`;
    const starter = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
    const pid = Number(new TextDecoder().decode((await starter.stdout.getReader().read()).value));
    try {
      expect(alive(pid)).toBe(true);
      starter.kill("SIGKILL");
      await starter.exited;
      await until(() => !alive(pid));
    } finally {
      if (alive(pid)) process.kill(pid, "SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
