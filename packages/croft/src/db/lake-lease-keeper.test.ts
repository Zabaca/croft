import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
