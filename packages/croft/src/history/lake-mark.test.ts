// The probe's process (history/lake-mark.ts askLake): what it says when that process is of no use. No Postgres: port 1
// refuses.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askLake } from "./lake-mark.ts";

const dir = mkdtempSync(join(tmpdir(), "croft-lake-ask-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const noise = join(dir, "noise.ts");
writeFileSync(noise, 'console.log("noise");\n');

const question = { urls: ["postgres://u:p@127.0.0.1:1/d?sslmode=disable"], query: "SELECT 1", timeoutMs: 5000 };

describe("asking the lake in a process of its own", () => {
  test("a Bun that is no longer there is no answer, not an error", async () => {
    expect(await askLake(question, join(dir, "moved", "bun"))).toEqual({ code: null });
  });

  test("output that is not the answer is no answer, not an error", async () => {
    expect(await askLake(question, process.execPath, noise)).toEqual({ code: null });
  });

  test("BUN_OPTIONS does not reach it: a preload that prints does not hide the answer", async () => {
    const before = process.env.BUN_OPTIONS;
    process.env.BUN_OPTIONS = `--preload ${noise}`;
    try {
      expect(await askLake(question)).toEqual({ code: "ERR_POSTGRES_CONNECTION_CLOSED" });
    } finally {
      if (before === undefined) delete process.env.BUN_OPTIONS;
      else process.env.BUN_OPTIONS = before;
    }
  });
});
