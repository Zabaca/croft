import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import type { CroftError } from "../core/errors.ts";
import { holdLease, LEASE_TIMES } from "./lake-lease.ts";

const KEEPER = join(import.meta.dir, "lake-lease-keeper.ts");

/** A croft that holds a keeper and answers no signal, as one too busy to: it prints the keeper's pid once it listens. */
const PARENT = `
const keeper = Bun.spawn([process.execPath, "--no-env-file", ${JSON.stringify(KEEPER)}], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
keeper.stdin.write(JSON.stringify({ urls: ["postgres://u:p@127.0.0.1:1/x"], statementMs: 1000, ttlMs: 60000, renewMs: 60000, readers: [] }) + "\\n");
keeper.stdin.write(JSON.stringify({ id: 1, cmd: "release", clean: true }) + "\\n");
keeper.stdin.flush();
await keeper.stdout.getReader().read();
console.log(keeper.pid);
setInterval(() => {}, 1000);
`;

test("presses of Ctrl-C close together never end the croft the keeper serves; one 2 s or more after the first does", async () => {
  const dir = mkdtempSync(join(tmpdir(), "croft-keeper-"));
  const script = join(dir, "parent.ts");
  writeFileSync(script, PARENT);
  const parent = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "inherit", env: {} });
  try {
    const keeper = Number(new TextDecoder().decode((await parent.stdout.getReader().read()).value));
    expect(keeper).toBeGreaterThan(0);
    const press = () => process.kill(keeper, "SIGINT");
    const first = performance.now();
    // As a launcher or a runtime repeats one stop, over a slow link or not.
    for (const at of [0, 120, 420]) {
      // timing-gap: the presses are this far apart, all well inside the 2 s
      await Bun.sleep(Math.max(0, first + at - performance.now()));
      press();
    }
    // timing-gap: past the second a keeper would wait before ending its parent
    await Bun.sleep(1_800);
    expect(parent.killed || parent.exitCode !== null || parent.signalCode !== null).toBe(false);
    // timing-gap: past the 2 s after the first press
    await Bun.sleep(Math.max(0, first + 2_500 - performance.now()));
    press();
    await parent.exited;
    expect(parent.signalCode).toBe("SIGKILL");
  } finally {
    parent.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

// No Postgres in what follows: port 1 refuses, and a server of the test's own hangs up. The names Bun's client gives
// these differ between Bun versions, so CI runs this file on the newest too (D217).
async function hangsUp(): Promise<{ port: number; stop(): void }> {
  const server = createServer((socket: Socket) => socket.on("error", () => {}).destroy());
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { port: (server.address() as AddressInfo).port, stop: () => server.close() };
}

for (const how of ["refuses the connection", "hangs up"]) {
  test(`a take from a catalog that ${how} says the catalog was not reached, and may be tried again`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "croft-lease-"));
    const server = how === "hangs up" ? await hangsUp() : null;
    try {
      const spec = {
        stateDir: dir, label: "the lake", writer: "w", readers: [], times: { ...LEASE_TIMES, statementMs: 2_000 },
        client: { urls: [`postgres://u:p@127.0.0.1:${server?.port ?? 1}/d?sslmode=disable`] },
      };
      const { problem } = await holdLease(spec, { what: "a test", runId: null, waitMs: 0 })
        .then(() => { throw new Error("the lease was taken"); }, (e: unknown) => e as CroftError);
      expect(problem).toMatchObject({
        code: "LAKE_ATTACH_FAILED", message: "croft could not reach the catalog of the lake to take its hold on the lake",
        retryable: true, details: { unreached: true },
      });
    } finally {
      server?.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
}
