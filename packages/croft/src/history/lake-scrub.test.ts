// What a lake is not given (history/lake-scrub.ts, and the record lake-history.ts makes of a run): no .env value, and no
// password or signature a URL holds, though nothing told croft of it.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectEnv } from "../project/env.ts";
import type { Project } from "../project/root.ts";
import { recordOf } from "./lake-history.ts";
import { scrubRecord, scrubText, staysHere } from "./lake-scrub.ts";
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
    expect(scrubText("HTTP 403 for https://bob:pa55@files.test/a/b.csv?X-Amz-Signature=deadbeef&X-Amz-Credential=AKIA%2F1&page=2 twice"))
      .toBe("HTTP 403 for https://[redacted]@files.test/a/b.csv?X-Amz-Signature=[redacted]&X-Amz-Credential=[redacted]&page=2 twice");
    expect(scrubText(`postgresql://admin:s3cret@db.test:5432/x?sslmode=require`)).toBe("postgresql://[redacted]@db.test:5432/x?sslmode=require");
    expect(scrubText(`'https://blob.test/c?sv=2024&sig=Zm9v%3D' and https://a.test/?access_token=abc#id_token=def`))
      .toBe("'https://blob.test/c?sv=2024&sig=[redacted]' and https://a.test/?access_token=[redacted]#id_token=[redacted]");
    // Outside a URL too, where the name can mean nothing else.
    expect(scrubText("GET /export?sig=abc123&limit=5 (host=db password='two words')")).toBe("GET /export?sig=[redacted]&limit=5 (host=db password=[redacted])");
    expect(scrubText("https://api.test/charges?limit=100&starting_after=ch_1 id=7 key=id")).toBe("https://api.test/charges?limit=100&starting_after=ch_1 id=7 key=id");
  });
});

describe("what croft was never told of", () => {
  // Key shapes are put together here, so that no scanner takes this file for a leak.
  const key = (prefix: string, rest: string) => `${prefix}${rest}`;
  const forms: [string, string][] = [
    ["host=db user=svc password=KVPASS11 dbname=x", "KVPASS11"],
    ["password = 'SPACEDPASS22'", "SPACEDPASS22"],
    ["sent Authorization: Bearer HDRTOKEN33aa today", "HDRTOKEN33aa"],
    ["header x-api-key: HDRKEY44bb", "HDRKEY44bb"],
    ["Authorization: Basic QkFTSUM1NWNj", "QkFTSUM1NWNj"],
    ['{"Authorization":"Token abcHDR55"}', "abcHDR55"],
    ["used Bearer eyHDR66xyz99 for it", "eyHDR66xyz99"],
    ['{"password":"JSONPASS66","api_key": "JSONKEY77"}', "JSONPASS66"],
    ['{"password":"JSONPASS66","api_key": "JSONKEY77"}', "JSONKEY77"],
    [JSON.stringify(JSON.stringify({ client_secret: "ESCJSON88" })), "ESCJSON88"],
    ["postgres://svc:SL/ASHPASS88@db.internal/x", "ASHPASS88"],
    ["postgres://svc:HA#SHPASS99@db.internal/x", "SHPASS99"],
    ["postgres://svc:AT@PASS10@db.internal/x", "PASS10"],
    ["https://h/cb?next=https%3A%2F%2Fsvc%3ANESTPASS12%40db%2Fx", "NESTPASS12"],
    ["https://h/x?X-Amz-Signature%3DENCSIG13&a=1", "ENCSIG13"],
    ["DB_PASSWORD=ENVPASS14 next", "ENVPASS14"],
    ["PGPASSWORD=PGPASS15", "PGPASS15"],
    ["aws_secret_access_key=AWSSEC16", "AWSSEC16"],
    ["AWS_SECRET_ACCESS_KEY=AWSSEC17", "AWSSEC17"],
    ["user=sa;password=JDBC21;", "JDBC21"],
    ["Pwd=ODBC22;Uid=sa", "ODBC22"],
    ['{"url":"https:\\/\\/svc:ESC24@h\\/x"}', "ESC24"],
    ["https://h/x;jsessionid=JSESS25?a=b", "JSESS25"],
    ["Set-Cookie: sid=COOKIE26; Path=/", "COOKIE26"],
    ["https://hooks.example.com/services/T0/B0/HOOK28", "HOOK28"],
    [`Incorrect API key provided: ${key("sk-proj-", "VENDOR18abcd")}`, "VENDOR18"],
    [`id ${key("AKIA", "ABCDEFGHIJKL1234")} is unknown`, "ABCDEFGHIJKL1234"],
    [`bad credentials ${key("ghp_", "abcdefghij0123456789ABCD")}`, "abcdefghij0123456789"],
    [`${key("sk_live_", "abcdefgh1234")} was revoked`, "abcdefgh1234"],
    [`token ${key("xoxb-", "1234567890-abcdef")} expired`, "1234567890-abcdef"],
    [`jwt ${key("eyJ", "hbGciOiJI.eyJzdWIiOiIx.SflKxwRJSMeKKF")} refused`, "SflKxwRJSMeKKF"],
    ["Conversion Error: Could not convert string 'CELLSECRET93' to INT32", "CELLSECRET93"],
    ['Conversion Error: invalid date field format: "CELLSECRET94", expected format is (YYYY-MM-DD)', "CELLSECRET94"],
  ];
  test("is taken out wherever an error says it", () => {
    for (const [said, secret] of forms) expect(scrubText(said), said).not.toContain(secret);
  });

  test("leaves the rest of a message as it was", () => {
    expect(scrubText("sent Authorization: Bearer HDRTOKEN33aa today")).toBe("sent Authorization: Bearer [redacted] today");
    expect(scrubText("(DB_PASSWORD=ENVPASS14) refused")).toBe("(DB_PASSWORD=[redacted]) refused");
    expect(scrubText("Conversion Error: Could not convert string 'CELLSECRET93' to INT32")).toBe("Conversion Error: Could not convert string '[redacted]' to INT32");
    for (const said of [
      "max_tokens=100 key=id primary_key=id token_type=bearer input_tokens=7", "Bearer authentication is required",
      "GET https://api.test:8443/v1/users/a@b.test?email=bob%40x.test", "task-1234567890abcdef risk-assessment-2026", "widen the pin's scale (e.g. DECIMAL(18,4))",
      "the password of the database is not set", "Could not convert the file to Parquet", "[redacted:API_TOKEN] was refused: token=[redacted:API_TOKEN]",
    ]) expect(scrubText(said)).toBe(said);
  });

  test("is taken out of a row's samples, and of the message and log lines that quote them", () => {
    const record = scrubRecord({
      message: 'column n is pinned INTEGER, but 1 value do not cast to it exactly (e.g. "ROWSECRET92")',
      details: { samples: [{ row: 1, value: "ROWSECRET92", typed: null }], password: "OBJPASS95", column: "n" },
      logs: ['TYPE_PIN_VIOLATION: column n is pinned INTEGER, but 1 value do not cast to it exactly (e.g. "ROWSECRET92")', "saw ROWSECRET92 twice"],
    });
    expect(JSON.stringify(record)).not.toMatch(/ROWSECRET92|OBJPASS95/);
    expect(record.details).toEqual({ samples: [{ row: 1, value: "[redacted]", typed: null }], password: "[redacted]", column: "n" });
    expect(record.message).toBe("column n is pinned INTEGER, but 1 value do not cast to it exactly (e.g. [redacted])");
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
