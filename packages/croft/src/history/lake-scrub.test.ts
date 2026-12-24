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

describe("ordinary text", () => {
  test("is left alone: a name is matched whole, a key by its length and alphabet", () => {
    for (const said of [
      "GET https://api.test/v1/orders?author=bob&design=1&keyword=shoes&sort_key=name&monkey=2 404",
      "Error in assets/sk-learning-data.ts:12:3", "Error in assets/task-sk-12345678.ts", "assets/sk-metrics-collector-for-orders.ts failed",
      "/srv/tokens/signature=v4/file.csv", "s3://bucket/in/secret=1/part-0.parquet not found",
      `syntax error at or near "token" LINE 3: WHERE token = 5 AND a = 1`,
      "cookie: expired, log in again at https://x.test/login?next=a", "authorization: failed for user x on host y", "x-api-key: missing",
      "add API_KEY=... to .env", "secret_santa=hat api_key_hint=spelled author: bob", `{"token_count": "12", "secretary": "Ann"}`,
    ]) expect(scrubText(said)).toBe(said);
  });

  test("and what is named for a secret still goes", () => {
    for (const [said, secret] of [
      ["?key=AIzaKEY11 refused", "AIzaKEY11"], ["?authToken=TOK22abc", "TOK22abc"], ["?session=SESS33", "SESS33"], ["?code=CODE44x", "CODE44x"],
      ["apiKey=CAMEL55", "CAMEL55"], ["x.password=DOT66pw", "DOT66pw"], ["token=1234567", "1234567"], ["password = 1234", "1234"],
      ["Cookie: sid=COOKIE77", "COOKIE77"], ["authorization: abcDEF8812", "abcDEF8812"],
      [`Incorrect key ${["sk-", "Ab3".repeat(12)].join("")}`, "Ab3Ab3"],
    ] as const) expect(scrubText(said), said).not.toContain(secret);
  });
});

// A sampled value is looked for in the words an error says, never in what the record is found and ordered by.
describe("a record's own fields", () => {
  test("keep their times, ids, statuses and names whatever a sampled row held", () => {
    const run = { id: "r_20261224_1200_abcd", job: "nightly", status: "failed", startedAt: "2026-12-24T12:00:00.000Z", finishedAt: "2026-12-24T12:00:01.000Z", argv: ["run", "orders"] };
    const step = { runId: run.id, asset: "orders", status: "failed", reason: "requested", startedAt: run.startedAt, finishedAt: run.finishedAt };
    const message = 'column v is pinned DATE, but 1 value do not cast to it exactly (e.g. "2026-12")';
    const samples = [{ row: 1, value: "2026-12" }, { row: 2, value: "failed" }, { row: 3, value: "orders" }, { row: 4, value: "nightly" }];
    const record = scrubRecord({
      run, steps: [{ ...step, error: { severity: "error", code: "TYPE_PIN_VIOLATION", message, hint: "h", details: { samples } } }],
      logs: { orders: ["got 2026-12", "nightly failed", "2026-12-24T21:26:03Z read 40 rows of 2026-12, to 2026-12-31"] }, requests: [["2026-12.test", "2026-12-24T12:00", 1]],
    });
    expect(record.run).toEqual(run);
    expect({ ...record.steps[0]!, error: null }).toEqual({ ...step, error: null });
    expect(record.requests).toEqual([["2026-12.test", "2026-12-24T12:00", 1]]);
    expect(Object.keys(record.logs)).toEqual(["orders"]);
    expect(record.steps[0]!.error.code).toBe("TYPE_PIN_VIOLATION");
    expect(record.steps[0]!.error.message).not.toContain("2026-12");
    expect(record.logs.orders).toEqual(["got [redacted]", "[redacted] [redacted]", "2026-12-24T21:26:03Z read 40 rows of [redacted], to 2026-12-31"]);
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
        data: { runId: run.id, status: "failed", steps: [] }, problems: [error, { ...error, severity: "warning" }],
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
