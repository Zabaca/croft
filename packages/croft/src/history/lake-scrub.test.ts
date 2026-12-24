// What a lake is not given (history/lake-scrub.ts, and the record lake-history.ts makes of a run): no .env value, and no
// password or signature a URL holds, though nothing told croft of it.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectEnv } from "../project/env.ts";
import type { Project } from "../project/root.ts";
import { recordOf } from "./lake-history.ts";
import { scrubUrls, staysHere } from "./lake-scrub.ts";
import { logDir, logPath } from "./logs.ts";
import { RunsDb } from "./runs-db.ts";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** A project folder whose .env holds `lines`. */
function withEnv(...lines: string[]): { root: string; env: ProjectEnv } {
  const root = mkdtempSync(join(tmpdir(), "croft-scrub-"));
  made.push(root);
  writeFileSync(join(root, ".env"), `${lines.join("\n")}\n`);
  return { root, env: ProjectEnv.load(root, {}) };
}

describe("URLs", () => {
  test("lose their user and password, and the value of a signature or token parameter; the rest stays", () => {
    expect(scrubUrls("HTTP 403 for https://bob:pa55@files.test/a/b.csv?X-Amz-Signature=deadbeef&X-Amz-Credential=AKIA%2F1&page=2 twice"))
      .toBe("HTTP 403 for https://[redacted]@files.test/a/b.csv?X-Amz-Signature=[redacted]&X-Amz-Credential=[redacted]&page=2 twice");
    expect(scrubUrls(`postgresql://admin:s3cret@db.test:5432/x?sslmode=require`)).toBe("postgresql://[redacted]@db.test:5432/x?sslmode=require");
    expect(scrubUrls(`'https://blob.test/c?sv=2024&sig=Zm9v%3D' and https://a.test/?access_token=abc#id_token=def`))
      .toBe("'https://blob.test/c?sv=2024&sig=[redacted]' and https://a.test/?access_token=[redacted]#id_token=[redacted]");
    // Outside a URL too, where the name can mean nothing else.
    expect(scrubUrls("GET /export?sig=abc123&limit=5 (host=db password='two words')")).toBe("GET /export?sig=[redacted]&limit=5 (host=db password=[redacted])");
    expect(scrubUrls("https://api.test/charges?limit=100&starting_after=ch_1 id=7 key=id")).toBe("https://api.test/charges?limit=100&starting_after=ch_1 id=7 key=id");
  });
});

describe("a confirmation token", () => {
  const { env } = withEnv("PIN=4417", "DATASET=orders");
  const at = (command: string) => staysHere({ command, impact: { asset: "orders", action: "delete", rows: 1, downstream: [] } }, env);

  test("stays on its machine when its command or impact holds a secret, however short; the asset's name is none", () => {
    expect(at("croft delete orders --where \"code = '4417'\"")).toBe(true);
    expect(at("croft delete orders --where \"url = 'https://u:p@x.test/'\"")).toBe(true);
    expect(at("croft delete orders")).toBe(false);
    expect(at("croft delete orders --where \"id > 3\"")).toBe(false);
    expect(staysHere({ command: "croft delete orders", impact: JSON.stringify({ asset: "orders", action: "4417", rows: 1, downstream: [] }) }, env)).toBe(true);
  });
});

describe("the record of a run", () => {
  // Written straight into runs.sqlite and the log, as a value croft learnt of after the run would be.
  test("holds no .env value and no URL's secret, in its argv, result, errors or log tails", () => {
    const { root, env } = withEnv("API_TOKEN=tok-7f3a9e21c4d5", "PIN=4417");
    const stateDir = join(root, ".croft");
    const runs = RunsDb.open(stateDir);
    try {
      const url = "https://bob:pa55word@files.test/x?signature=feedface";
      const said = `token tok-7f3a9e21c4d5 refused for ${url}`;
      const run = runs.createRun({ trigger: "manual", human: true, argv: ["delete", "a", "--where", "pin = '4417'"], timeZone: "UTC" });
      runs.startStep({ runId: run.id, asset: "a", attempt: 1, reason: "requested" });
      const error = { severity: "error" as const, code: "ASSET_CODE_ERROR" as const, message: said, hint: "pin 4417", docs: "croft docs ASSET_CODE_ERROR" };
      runs.finishStep(run.id, "a", 1, { status: "failed", error });
      runs.finishRun(run.id, "failed", {
        data: { runId: run.id, status: "failed", steps: [], note: said }, problems: [error],
        next: [{ command: "croft delete a --where \"pin = '4417'\"", reason: "again" }],
      });
      mkdirSync(logDir(stateDir, run.id), { recursive: true });
      writeFileSync(logPath(stateDir, run.id, "a"), `${said}\npin 4417\n`);
      const record = recordOf({ project: { paths: { stateDir } } as Project, env, runs }, runs.getRun(run.id)!);
      const sent = JSON.stringify(record);
      for (const secret of ["tok-7f3a9e21c4d5", "4417", "pa55word", "feedface"]) expect(sent).not.toContain(secret);
      // The log's lines are there, without them.
      expect(record.logs.a).toEqual(["token [redacted:API_TOKEN] refused for https://[redacted]@files.test/x?signature=[redacted]", "pin [redacted:PIN]"]);
    } finally {
      runs.close();
    }
  });
});
