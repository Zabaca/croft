// Finding the project and reading croft.json (DESIGN.md §2). croft.json is data, not code (D3), so
// the launcher and `croft tick` read it without running user code. The validator is hand-written so
// every message names the key, what was expected and what was found.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, statSync, statfsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CroftError, problem } from "../core/errors.ts";
import { checkTimeZone, parseDuration, systemTimeZone } from "../core/time.ts";
import type { Fix, Problem } from "../core/types.ts";
import { joinPath, scanJson, type JsonPosition } from "./json-locate.ts";
import { type LakeConfig, lakeLabel, lakeLocationIssues, validateLake } from "./lake-config.ts";
import { ENV_VAR, mergeSettings, otherWarehouse, type Overlay, selectOverlay, unknownRemovals } from "./overlay.ts";
import { didYouMean } from "./suggest.ts";

export { type LakeConfig } from "./lake-config.ts";
export { ENV_VAR, type Overlay } from "./overlay.ts";

export const CONFIG_FILE = "croft.json";

/** Where a failure is told. `webhook` is a literal address; `webhookSecret` and `pingSecret` are the NAMES of secrets that
 *  hold one (D213), never both of the first two. */
export interface NotifyConfig { desktop: boolean; webhook: string | null; webhookSecret: string | null; webhookFormat: WebhookFormat; pingSecret: string | null }
export type WebhookFormat = "json" | "text";
/** The command `croft run --unattended` runs after a good run (D213): an argv, no shell; its time limit; and the secrets
 *  it is handed, which it gets none of otherwise. */
export interface AfterConfig { command: string[]; timeoutMs: number; secrets: string[] }
/** One named job (`croft run --unattended --job <name>`). `after`: absent means croft.json's own, null means none.
 *  `overdueAfterHours`: with no good run of it for longer, runs and status say so (D216). */
export interface JobConfig { after?: AfterConfig | null; overdueAfterHours?: number }
export interface ServeConfig {
  port: number; host: string; queryTimeoutMs: number; maxConcurrent: number; maxBytes: number; maxRows: number; allowOrigins: string[];
  /** The tables a key may read (D122), by name; none by default, and with none every key query is refused. */
  sharedTables: string[];
}
/** Server mode (option 06, D119): croft serve answers from a readers' process on the read copy and never opens the live
 *  file. `enabled` turns the read copy on too. `acceptFullCopyCost` accepts a plain copy of a warehouse over 1 GB at every
 *  refresh on a filesystem that cannot clone (db/copy-policy.ts); without it, server mode refuses that combination. */
export interface ServerModeConfig {
  enabled: boolean;
  acceptFullCopyCost: boolean;
  /** Where croft serve listens for DuckDB clients over Quack (D125): an address of this machine, 127.0.0.1 by default;
   *  anything but loopback must sit behind an HTTPS reverse proxy. */
  quackHost: string;
  /** 0 picks a free port; croft serve's banner, `croft status` and serve.json say which. */
  quackPort: number;
  /** Accept that an address other than loopback carries keys and queries in plaintext (D131): croft turns Quack's own TLS off
   *  there and expects an HTTPS reverse proxy in front. Without it croft serve refuses to start with such an address. */
  quackPlaintextOnNetwork: boolean;
  /** Quack queries running at once, over all sessions (D130); past it a query is refused with a retryable answer. */
  quackMaxConcurrent: number;
}
/** Where secrets come from besides the shell and .env (§9.8 "Secrets", D108): a command whose output is dotenv. */
export interface SecretsFrom { command: string[] }
/** A request budget for one host (http.budgets, D104): at most this many requests ctx.http sends to it in any
 *  rolling minute, hour or day, counted across runs and previews in runs.sqlite. At least one is set. */
export interface HostBudget { perMinute?: number; perHour?: number; perDay?: number }
export interface HttpConfig {
  /** By host as ctx.http sees it in a URL ("api.example.com", or "127.0.0.1:8080" with a port), lower case. */
  budgets: Record<string, HostBudget>;
}
/** DuckDB's limits while croft builds (`run` in croft.json): `croft run`, `croft preview`, read-copy refreshes and a
 *  lake's maintenance. Null: DuckDB's own default. croft serve's queries have limits of their own (db/connect.ts
 *  serveResources). */
export interface RunConfig { memoryLimit: string | null; threads: number | null }
export interface CroftConfig {
  database: string;                  // as written: relative to the root, or absolute after relocation
  timezone: string;
  /** The read copy is kept: `readCopy` in croft.json, or on whenever server mode is (the copy is what it serves). Never with a lake: its
   *  readers attach the lake itself and see its last snapshot, so server mode over a lake makes no copy (D183). */
  readCopy: boolean;
  serverMode: ServerModeConfig;
  /** Lake mode (option 07, D138): the warehouse is a DuckLake, not `database`. Null: the file, as ever. */
  lake: LakeConfig | null;
  /** A `lake` block with `"enabled": false` (D167): a lake the project is not in. The warehouse is still the file, which `croft move-to-lake`
   *  moves into this lake. Null when the block is absent or on. */
  idleLake: LakeConfig | null;
  notify: NotifyConfig;
  concurrency: number;               // parallel extractions in one run
  run: RunConfig;
  http: HttpConfig;
  serve: ServeConfig;
  stateDir: string | null;           // set when .croft/ was relocated off a synced folder
  secretsFrom: SecretsFrom | null;   // run only when a secret is needed and not set in the shell or .env
  after: AfterConfig | null;         // `croft run --unattended` only
  jobs: Record<string, JobConfig>;
}

export const DEFAULTS = {
  database: "warehouse.duckdb",
  readCopy: false,
  serverMode: { enabled: false, acceptFullCopyCost: false, quackHost: "127.0.0.1", quackPort: 9494, quackPlaintextOnNetwork: false, quackMaxConcurrent: 4 },
  notify: { desktop: true, webhook: null, webhookSecret: null, webhookFormat: "json", pingSecret: null },
  after: { timeout: "30m" },
  concurrency: 4,
  http: { budgets: {} },
  serve: { port: 7447, host: "127.0.0.1", queryTimeoutMs: 30_000, maxConcurrent: 4, maxBytes: 64 * 1024 * 1024, maxRows: 100_000, allowOrigins: [], sharedTables: [] },
} as const;

/** One line per key, for `croft docs config`. */
export const CONFIG_KEYS: { key: string; type: string; default: string; description: string }[] = [
  { key: "database", type: "string", default: `"${DEFAULTS.database}"`, description: "the DuckDB file, relative to the project folder (absolute after relocation)" },
  { key: "timezone", type: "string", default: "(required)", description: "IANA zone for schedules, ::DATE and JSON timestamps, e.g. \"America/Los_Angeles\"; changing it rebuilds every transform" },
  { key: "readCopy", type: "boolean", default: "false", description: "keep warehouse.read.duckdb, a copy for GUIs and notebooks, refreshed after runs" },
  { key: "serverMode.enabled", type: "boolean", default: "false", description: "server mode: croft serve answers apps and each person's key from a readers' process on the read copy and never opens the warehouse file; turns the read copy on, read-only on disk. With a lake there is no copy: the process attaches the lake read-only (croft docs server-mode)" },
  { key: "serverMode.acceptFullCopyCost", type: "boolean", default: "false", description: "accept that every refresh of the read copy is a full copy of a warehouse over 1 GB (the filesystem cannot clone it); without this, server mode refuses to start there" },
  { key: "serverMode.quackHost", type: "string", default: `"${DEFAULTS.serverMode.quackHost}"`, description: "the address croft serve listens on for DuckDB 2.0 clients over Quack (croft docs quack); anything but loopback must sit behind an HTTPS reverse proxy" },
  { key: "serverMode.quackPort", type: "integer", default: String(DEFAULTS.serverMode.quackPort), description: "the port for Quack; 0 picks a free one and the banner says which" },
  { key: "serverMode.quackPlaintextOnNetwork", type: "boolean", default: "false", description: "accept that a quackHost other than loopback carries keys and queries in plaintext, behind an HTTPS reverse proxy of your own; without this croft serve refuses to start with such an address (ask the user first)" },
  { key: "serverMode.quackMaxConcurrent", type: "integer", default: String(DEFAULTS.serverMode.quackMaxConcurrent), description: "Quack queries running at once, over all sessions; past it a query is refused with a retryable answer (1-64)" },
  { key: "lake.enabled", type: "boolean", default: "true", description: "lake mode: false names a lake the project is not in yet; the warehouse stays the file until croft move-to-lake copies it into the lake and sets this to true. Setting it back to false returns to the untouched file (writes made in the lake since are not carried back)" },
  { key: "lake.catalog.kind", type: "\"postgres\" | \"sqlite\"", default: "(none: no lake)", description: "lake mode: keep the warehouse in a DuckLake. \"postgres\" is a shared lake (a Postgres catalog and a bucket); \"sqlite\" is a local one for development (croft docs lake)" },
  { key: "lake.catalog.host", type: "string", default: "(required, postgres)", description: "the Postgres server that holds the lake's catalog, e.g. \"db.example.com\"" },
  { key: "lake.catalog.port", type: "integer", default: "5432", description: "the Postgres server's port" },
  { key: "lake.catalog.database", type: "string", default: "(required, postgres)", description: "the Postgres database that holds the lake's catalog and nothing else" },
  { key: "lake.catalog.sslMode", type: "\"verify-full\" | \"require\" | \"prefer\" | \"disable\"", default: "\"verify-full\" (\"prefer\" for a host on this machine)", description: "how croft uses TLS to the catalog: \"verify-full\" checks the server's certificate and host name (the right choice for any catalog on another machine), \"require\" encrypts and does not check the host name, \"prefer\" encrypts when the server offers it, \"disable\" never encrypts (croft docs lake)" },
  { key: "lake.catalog.sslRootCert", type: "string", default: "(this machine's CA bundle, else Bun's own roots)", description: "with \"verify-full\": the PEM file of certificate authorities the catalog's certificate must be signed by, relative to the project folder, `~/` for the home folder; leave it out to use the operating system's bundle (a hosted Postgres such as Neon)" },
  { key: "lake.catalog.writer.user", type: "string", default: "(required, postgres)", description: "the login croft writes the catalog with" },
  { key: "lake.catalog.writer.passwordSecret", type: "string", default: "(required, postgres)", description: "the NAME of the secret (.env, the shell or secretsFrom) that holds the writer login's password" },
  { key: "lake.catalog.reader.user", type: "string", default: "(required, postgres)", description: "the read-only login that croft serve and every command that only reads use; it must differ from the writer's" },
  { key: "lake.catalog.reader.passwordSecret", type: "string", default: "(required, postgres)", description: "the NAME of the secret that holds the read-only login's password" },
  { key: "lake.catalog.path", type: "string", default: "(required, sqlite)", description: "a local lake's SQLite catalog file, relative to the project folder, e.g. \"lake/catalog.sqlite\"" },
  { key: "lake.bucket.name", type: "string", default: "(required, postgres)", description: "the S3-compatible bucket that holds the lake's Parquet files" },
  { key: "lake.bucket.folder", type: "string", default: "(required, postgres)", description: "a folder of the bucket that holds NOTHING BUT this lake: DuckLake's own cleanup deletes files in it that it does not recognise" },
  { key: "lake.bucket.endpoint", type: "string", default: "(AWS)", description: "host[:port] of the S3-compatible store, without a scheme, e.g. \"abc123.r2.cloudflarestorage.com\"" },
  { key: "lake.bucket.region", type: "string", default: "(the store's default)", description: "the store's region name, e.g. \"us-east-1\" or \"auto\"" },
  { key: "lake.bucket.urlStyle", type: "\"path\" | \"vhost\"", default: "\"path\"", description: "how the store's addresses are written" },
  { key: "lake.bucket.useSsl", type: "boolean", default: "true", description: "reach the store over HTTPS; false only for a store on this machine" },
  { key: "lake.bucket.sslRootCert", type: "string", default: "(this machine's CA bundle, else Bun's own roots)", description: "a PEM file of the certificate authorities the store's certificate is signed by, relative to the project folder (~/ for the home folder); for a store with a private authority's certificate" },
  { key: "lake.bucket.writer.keyIdSecret", type: "string", default: "(required, postgres)", description: "the NAME of the secret that holds the writer bucket key's id" },
  { key: "lake.bucket.writer.secretKeySecret", type: "string", default: "(required, postgres)", description: "the NAME of the secret that holds the writer bucket key's secret" },
  { key: "lake.bucket.writer.sessionTokenSecret", type: "string", default: "(none)", description: "the NAME of the secret that holds the writer key's session token, when the key is temporary" },
  { key: "lake.bucket.reader.keyIdSecret", type: "string", default: "(required, postgres)", description: "the NAME of the secret that holds the read-only bucket key's id" },
  { key: "lake.bucket.reader.secretKeySecret", type: "string", default: "(required, postgres)", description: "the NAME of the secret that holds the read-only bucket key's secret" },
  { key: "lake.bucket.reader.sessionTokenSecret", type: "string", default: "(none)", description: "the NAME of the secret that holds the read-only key's session token, when the key is temporary" },
  { key: "lake.dataPath", type: "string", default: "(required, sqlite)", description: "a local lake's folder for its Parquet files, relative to the project folder, e.g. \"lake/data\"; it holds nothing else" },
  { key: "lake.maintenance.enabled", type: "boolean", default: "true", description: "lake mode: croft runs the lake's maintenance by itself (flush, expire, merge, rewrite, clean up) after a run and from the scheduler; false leaves it to croft maintain by hand" },
  { key: "lake.maintenance.everyHours", type: "integer", default: "24", description: "lake mode: how many hours after the last pass the next one is due (1 to 720); what a pass keeps is the trash's promise, 30 days or 5 versions per asset, and is not a setting" },
  { key: "notify.desktop", type: "boolean", default: "true", description: "desktop notification when a scheduled run fails, or one of its ingests with allowFailure does" },
  { key: "notify.webhook", type: "string | null", default: "null", description: "http(s) URL that receives the failure envelope of a scheduled run, of a failed `croft run --unattended`, and of a run not at a terminal in which an ingest with allowFailure failed or whose only failure is NO_GOOD_LOAD" },
  { key: "notify.webhookSecret", type: "string | null", default: "null", description: "instead of notify.webhook: the NAME of the secret (.env, the shell or secretsFrom) that holds that address, for one that carries a token" },
  { key: "notify.webhookFormat", type: "\"json\" | \"text\"", default: "\"json\"", description: "what the webhook receives: the failure envelope as JSON, or one line of plain text (for services such as ntfy)" },
  { key: "notify.pingSecret", type: "string | null", default: "null", description: "the NAME of the secret that holds an address croft requests after each good `croft run --unattended`, for a service that alerts when the requests stop (croft docs unattended)" },
  { key: "concurrency", type: "integer", default: String(DEFAULTS.concurrency), description: "extractions that run at the same time in one run (1-64)" },
  { key: "run.memoryLimit", type: "string", default: "(DuckDB's own: 80% of the machine's memory)", description: "DuckDB's memory_limit for croft run, croft preview, read-copy refreshes and a lake's maintenance, e.g. \"2GB\" or \"512MiB\"; set it when runs are killed for memory, as in a container. It bounds each DuckDB instance, not the whole process: besides the warehouse's, a step that reads through ctx.query or newRows(), or reads CSV or Parquet files, has a private one of its own, and Bun and asset code need memory too" },
  { key: "run.threads", type: "integer", default: "(DuckDB's own: one per core)", description: "DuckDB's threads for the same commands (1-1024); fewer threads need less memory" },
  { key: "http.budgets", type: "object", default: "{}", description: "requests ctx.http may send to each host across runs and previews, e.g. {\"api.example.com\": {\"perHour\": 50, \"perDay\": 125}} (perMinute, perHour, perDay)" },
  { key: "serve.port", type: "integer", default: String(DEFAULTS.serve.port), description: "read server port" },
  { key: "serve.host", type: "string", default: `"${DEFAULTS.serve.host}"`, description: "read server address; anything but loopback must sit behind HTTPS" },
  { key: "serve.queryTimeoutMs", type: "integer", default: String(DEFAULTS.serve.queryTimeoutMs), description: "deadline for one query over HTTP" },
  { key: "serve.maxConcurrent", type: "integer", default: String(DEFAULTS.serve.maxConcurrent), description: "queries running in DuckDB at once; the rest queue" },
  { key: "serve.maxBytes", type: "integer", default: String(DEFAULTS.serve.maxBytes), description: "largest result in bytes; bigger results fail with QUERY_TOO_MANY_ROWS" },
  { key: "serve.maxRows", type: "integer", default: String(DEFAULTS.serve.maxRows), description: "most rows one answer carries, whatever limit asks; more fail with QUERY_TOO_MANY_ROWS" },
  { key: "serve.allowOrigins", type: "string[]", default: "[]", description: "browser origins allowed to call the read server, e.g. \"http://localhost:3000\"" },
  { key: "serve.sharedTables", type: "string[]", default: "[]", description: "the tables a key may read, by asset name, e.g. [\"orders\", \"customers\"]; none by default, and with none every key's query is refused (croft docs keys)" },
  { key: "stateDir", type: "string", default: "\".croft\"", description: "state folder; croft sets it when it moves state off a synced folder" },
  { key: "secretsFrom.command", type: "string[]", default: "null", description: "a command, run from the project folder without a shell, that prints the secrets the shell and .env lack as KEY=value lines, e.g. [\"sops\", \"-d\", \"--output-type\", \"dotenv\", \"secrets.enc.yaml\"] (croft docs secrets)" },
  { key: "after.command", type: "string[]", default: "null", description: "a command, run from the project folder without a shell, after each good `croft run --unattended`, e.g. [\"bun\", \"scripts/publish.ts\"] (croft docs unattended)" },
  { key: "after.timeout", type: "string", default: `"${DEFAULTS.after.timeout}"`, description: "how long the after command may take before it is stopped, e.g. \"10m\" (1 second to 24 hours)" },
  { key: "after.secrets", type: "string[]", default: "[]", description: "the NAMES of the secrets (or other variables) the after command is handed; besides them it gets only what a program needs to run (PATH, HOME and the like)" },
  { key: "jobs", type: "object", default: "{}", description: "named jobs for `croft run --unattended --job <name>`, each with its own \"after\", or false to run nothing; a job without one uses the top-level \"after\": {\"nightly\": {\"after\": false}}. With \"overdueAfterHours\": 30, every run and croft status warn once the job has had no good run for that long, and status --check fails" },
];

const TOP_KEYS = ["$schema", "database", "timezone", "readCopy", "serverMode", "lake", "notify", "concurrency", "run", "http", "serve", "stateDir", "secretsFrom", "after", "jobs"];
const RUN_KEYS = ["memoryLimit", "threads"];
/** A size as DuckDB reads one, above zero: a number and KB, MB, GB, TB (1000^i) or KiB, MiB, GiB, TiB (1024^i). No
 *  percentage: DuckDB 2.0 takes "80%" for 100 bytes. */
const MEMORY_SIZE = /^(?=[0-9.]*[1-9])[0-9]+(\.[0-9]+)? ?[KkMmGgTt][Ii]?[Bb]$/;
const SERVER_MODE_KEYS = ["enabled", "acceptFullCopyCost", "quackHost", "quackPort", "quackPlaintextOnNetwork", "quackMaxConcurrent"];
/** A shared table is an asset's table: the asset naming rule (project/discover.ts NAME_PATTERN). */
const SHARED_TABLE = /^[a-z][a-z0-9_]*$/;
const NOTIFY_KEYS = ["desktop", "webhook", "webhookSecret", "webhookFormat", "pingSecret"];
const AFTER_KEYS = ["command", "timeout", "secrets"];
const JOB_KEYS = ["after", "overdueAfterHours"];
/** A job's name as it may sit in a message, a log line and CROFT_JOB. */
const JOB_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** A secret's name, as .env takes it (project/env.ts). */
const SECRET_KEY = /^[A-Za-z_][\w.-]*$/;
const MAX_AFTER_TIMEOUT_MS = 24 * 3_600_000;
const HTTP_KEYS = ["budgets"];
const BUDGET_KEYS = ["perMinute", "perHour", "perDay"];
const SERVE_KEYS = ["port", "host", "queryTimeoutMs", "maxConcurrent", "maxBytes", "maxRows", "allowOrigins", "sharedTables"];
const SECRETS_FROM_KEYS = ["command"];

export interface ConfigIssue {
  path: string;                      // "" for the whole file, "serve.port", "serve.allowOrigins[0]"
  message: string;
  hint: string;
  line?: number;
  column?: number;
  fix?: Fix;
  /** The settings file it is in, when not croft.json. */
  file?: string | null;               // the file it is in; croft.json when unset, null for one in no file (CROFT_ENV's value)
}
export type ConfigResult = { ok: true; config: CroftConfig } | { ok: false; issues: ConfigIssue[] };

type Locate = (path: string) => (JsonPosition & { file?: string }) | undefined;

/** Where a croft.json lives, so its paths can be checked against the project folder (and ~). */
export interface ConfigPlace { root: string; home?: string }

/** croft.json's text without a byte-order mark, which some Windows editors write and JSON.parse refuses. */
export function withoutBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

type Parsed = { ok: true; raw: unknown; paths: Map<string, JsonPosition> } | { ok: false; issues: ConfigIssue[] };

function parseSettings(text: string, file: string): Parsed {
  const scan = scanJson(text);
  if (!scan.ok) {
    return { ok: false, issues: [{
      path: "", message: `${file} is not valid JSON: ${scan.message}`, line: scan.at.line, column: scan.at.column,
      hint: `fix the JSON at line ${scan.at.line}, column ${scan.at.column}`,
      ...(file === CONFIG_FILE ? {} : { file }),
    }] };
  }
  return { ok: true, raw: JSON.parse(withoutBom(text)), paths: scan.paths };
}

/** Parse and validate the text of croft.json, with `over`'s text laid over it (project/overlay.ts). With `place`, stateDir
 *  and database are checked on disk too. */
export function parseConfig(text: string, place?: ConfigPlace, over?: { file: string; text: string }): ConfigResult {
  const base = parseSettings(text, CONFIG_FILE);
  if (!base.ok) return base;
  if (!over) return validateConfig(base.raw, (path) => base.paths.get(path), place);
  const top = parseSettings(over.text, over.file);
  if (!top.ok) return top;
  const { file } = over;
  if (!isPlainObject(top.raw)) {
    return { ok: false, issues: [{ path: "", file, message: `${file} must hold a JSON object of the keys that differ; found ${kindOf(top.raw)}`, hint: `write ${file} as {…}, or {} when nothing differs` }] };
  }
  if (!isPlainObject(base.raw)) return validateConfig(base.raw, (path) => base.paths.get(path), place);

  const own: ConfigIssue[] = [];
  const at = (path: string) => {
    const p = top.paths.get(path);
    return p ? { file, line: p.line, column: p.column } : { file };
  };
  let layer = { ...top.raw };
  let under = base.raw;
  // Each file's own, before the merge: it would take such a null for "remove the key", and run the top-level command.
  for (const path of nullJobAfters(under)) own.push(nullJobAfter(path, base.paths.get(path)));
  for (const path of nullJobAfters(layer)) own.push(nullJobAfter(path, at(path)));
  under = withoutNullJobAfters(under);
  layer = withoutNullJobAfters(layer);
  if ("timezone" in layer) {
    own.push({
      path: "timezone", ...at("timezone"),
      message: `"timezone" cannot be set in ${file}: the time zone is part of every transform's code version, so a machine with another one would rebuild them all and read dates and JSON timestamps differently`,
      hint: `remove "timezone" from ${file}; the one in croft.json applies on every machine`,
    });
    delete layer.timezone;
  }
  const keys = CONFIG_KEYS.map((k) => k.key);
  for (const i of unknownRemovals(under, layer, keys, { "http.budgets": BUDGET_KEYS, jobs: JOB_KEYS })) own.push({ ...i, ...at(i.path) });

  const shared = new Set<string>();
  const merged = mergeSettings(under, layer, shared);
  const result = validateConfig(merged, (path) => {
    const p = shared.has(path) ? undefined : top.paths.get(path);
    return p ? { ...p, file } : base.paths.get(path);
  }, place);
  // Another warehouse needs a state folder of its own: the one there would describe this one's data as the other's.
  if (result.ok) own.push(...sharedState(under, merged, file, typeof layer.stateDir === "string", at("stateDir"), place));
  if (!own.length) return result;
  return { ok: false, issues: [...own, ...(result.ok ? [] : result.issues)] };
}

/** The jobs of one settings file whose "after" is null. */
function nullJobAfters(raw: Record<string, unknown>): string[] {
  if (!isPlainObject(raw.jobs)) return [];
  return Object.entries(raw.jobs).filter(([, job]) => isPlainObject(job) && job.after === null).map(([name]) => joinPath(joinPath("jobs", name), "after"));
}

/** A copy without them, so they are reported once. */
function withoutNullJobAfters<T extends Record<string, unknown>>(raw: T): T {
  if (!nullJobAfters(raw).length) return raw;
  const jobs = Object.entries(raw.jobs as Record<string, unknown>).map(([name, job]) => {
    if (!isPlainObject(job) || job.after !== null) return [name, job];
    const { after: _after, ...rest } = job;
    return [name, rest];
  });
  return { ...raw, jobs: Object.fromEntries(jobs) };
}

/** null is not "run nothing": in croft.server.json it removes a key, and the job would fall back to the top-level command. */
function nullJobAfter(path: string, where: { line?: number; column?: number; file?: string } | undefined): ConfigIssue {
  return {
    path, ...where,
    message: `"${path}" cannot be null: it does not say which of two things is meant`,
    hint: `write "after": false to run nothing for this job, or leave "after" out to use the top-level one`,
  };
}

function sharedState(base: Record<string, unknown>, merged: Record<string, unknown>, file: string, setsStateDir: boolean, where: { file: string }, place?: ConfigPlace): ConfigIssue[] {
  const root = place?.root ?? "/project";
  const path = (v: string) => resolve(root, expandHome(v, place?.home ?? homedir()));
  const changed = otherWarehouse(base, merged, DEFAULTS.database, path);
  const written = (c: Record<string, unknown>) => (typeof c.stateDir === "string" && c.stateDir ? c.stateDir : ".croft");
  const theirs = path(written(base));
  const mine = path(written(merged));
  // A croft.json that keeps its state in such a folder ran that way before this was checked: it is warned about (stateDirProblem),
  // and nothing is put under it. What the file over it names is new, and is refused.
  const dflt = path(".croft");
  const beside = stateUseHolding(theirs, dflt) ? ".croft" : written(base).replace(/\/+$/, "");
  const own = `${beside}/env/${file.split(".")[1]}`;
  const use = setsStateDir ? stateUseHolding(mine, dflt) ?? stateUseHolding(mine, theirs) : null;
  if (use) {
    return [{ path: "stateDir", ...where, message: inStateUse(written(merged), use), hint: `name a folder of its own, such as "${own}". A machine that already keeps state there moves it first, or it starts as "never run"` }];
  }
  if (!changed.length || theirs !== mine) return [];
  const names = changed.map((n) => `"${n}"`).join(" and ");
  return [{
    path: "stateDir", ...where,
    message: `${file} changes ${names}, so it names another warehouse than ${CONFIG_FILE}, and it keeps the same state folder: the run history in it would describe one warehouse's data as the other's, and a run could skip what was never built`,
    hint: `give it a state folder of its own: add "stateDir": "${own}" to ${file}. A machine that has already run with these settings moves its state folder there first, or it starts as "never run" (croft docs config)`,
  }];
}

/** What croft makes, empties or deletes inside a state folder: a state folder put in one of these would go with it (`croft rename`
 *  deletes preview/ whole). env/ is not one: it is where the state folders of other environments go. */
const STATE_USES = ["backups", "lake-backups", "lake-secrets", "lake-write.lock", "logs", "move", "preview", "readers-secrets", "serve-keys.lock", "staging", "trash", "types", "write-intent.d"];

/** The folder of croft's own, inside the state folder `state`, that `dir` is or is in; null when it is in none. */
function stateUseHolding(dir: string, state: string): string | null {
  const [first] = relative(physicalPath(state).path, physicalPath(dir).path).split(sep);
  // Any case: the file systems of macOS and Windows take Preview for preview.
  return first && STATE_USES.includes(first.toLowerCase()) ? join(state, first) : null;
}

const inStateUse = (stateDir: string, use: string): string => `"stateDir" is ${show(stateDir)}, in ${use}, a folder croft uses for something else and may empty or delete`;

/**
 * STATE_DIR_RESERVED (a warning): croft.json keeps the state in one of those folders under .croft/. croft accepted it before, so
 * the project goes on running; `croft run`, `status` and `doctor` say what can go wrong. A file CROFT_ENV lays over croft.json that
 * names such a folder is refused (sharedState), so what is left to warn about here is croft.json's own.
 */
export function stateDirProblem(project: Project): Problem | null {
  const { stateDir } = project.config;
  const use = stateDir === null ? null : stateUseHolding(project.paths.stateDir, join(project.root, ".croft"));
  if (!use) return null;
  return problem("STATE_DIR_RESERVED", {
    message: `${inStateUse(stateDir!, use)}: the run history, schedules and trash kept there can go with it`,
    hint: `move the folder first, with nothing of croft running (where it is a mount, mount it at the new path instead), then set "stateDir" in ${CONFIG_FILE} to the new place, such as ".croft/env/default". Changing the line alone starts the project as "never run"`,
    file: CONFIG_FILE,
  });
}

/**
 * The `lake` block every project gets under croft's own test harness when CROFT_TEST_LAKE=local is set (together with CROFT_TEST_HARNESS=1, which
 * tests/preload.ts sets for the test process and the e2e harness gives every croft it spawns): a local lake under `lake/` in the project. It lets the
 * journeys of the suite run with the warehouse in a lake, the way CROFT_BOOKKEEPING=log lets them run on the log (db/bookkeeping.ts). Honoured only
 * for a croft.json with no `lake` of its own, and only with the harness mark, so a user who sets the variable alone gets nothing.
 */
export function testHarnessLake(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> | undefined {
  return env.CROFT_TEST_LAKE === "local" && env.CROFT_TEST_HARNESS === "1"
    ? { catalog: { kind: "sqlite", path: "lake/catalog.sqlite" }, dataPath: "lake/data" }
    : undefined;
}

/** Validate a parsed croft.json, collecting every issue rather than stopping at the first. */
export function validateConfig(raw: unknown, locate: Locate = () => undefined, place?: ConfigPlace): ConfigResult {
  const harnessLake = isPlainObject(raw) && raw.lake === undefined ? testHarnessLake() : undefined;
  if (harnessLake) raw = { ...(raw as Record<string, unknown>), lake: harnessLake };
  const issues: ConfigIssue[] = [];
  const add = (path: string, message: string, hint: string, fix?: Fix) => {
    const at = locate(path);
    issues.push({ path, message, hint, ...(at ? { line: at.line, column: at.column } : {}), ...(at?.file ? { file: at.file } : {}), ...(fix ? { fix } : {}) });
  };
  const fileOf = (path: string): string => locate(path)?.file ?? CONFIG_FILE;
  const editFix = (path: string, description: string, from: string, to: string): Fix => {
    const at = locate(path);
    return { kind: "edit", description, file: fileOf(path), ...(at ? { line: at.line } : {}), replace: { from, to } };
  };

  if (!isPlainObject(raw)) {
    add("", `croft.json must hold a JSON object like {"database": "warehouse.duckdb", "timezone": "${systemTimeZone()}"}; found ${kindOf(raw)}`,
      "replace the contents of croft.json with an object");
    return { ok: false, issues };
  }

  const unknownKeys = (obj: Record<string, unknown>, known: string[], parent: string) => {
    for (const key of Object.keys(obj)) {
      if (known.includes(key)) continue;
      const path = joinPath(parent, key);
      const guess = didYouMean(key, known.filter((k) => k !== "$schema"));
      if (guess) add(path, `unknown key "${path}"; did you mean "${joinPath(parent, guess)}"?`, `rename "${key}" to "${guess}"`,
        editFix(path, `rename "${key}" to "${guess}"`, `"${key}"`, `"${guess}"`));
      else add(path, `unknown key "${path}"; ${parent ? `"${parent}"` : fileOf(path)} takes ${known.filter((k) => k !== "$schema").map((k) => `"${k}"`).join(", ")}`,
        `remove "${key}" from ${fileOf(path)} (croft docs config lists every key)`);
    }
  };
  unknownKeys(raw, TOP_KEYS, "");

  const str = (obj: Record<string, unknown>, path: string, key: string, fallback: string): string => {
    const v = obj[key];
    if (v === undefined) return fallback;
    if (typeof v === "string" && v.trim() !== "") return v;
    add(path, `"${path}" must be a non-empty string; found ${show(v)}`, `set "${path}" to a string in double quotes`);
    return fallback;
  };
  const bool = (obj: Record<string, unknown>, path: string, key: string, fallback: boolean): boolean => {
    const v = obj[key];
    if (v === undefined) return fallback;
    if (typeof v === "boolean") return v;
    const fix = v === "true" || v === "false" ? editFix(path, `use ${v} without quotes`, `"${v}"`, v) : undefined;
    add(path, `"${path}" must be true or false; found ${show(v)}`, `set "${path}" to true or false (no quotes)`, fix);
    return fallback;
  };
  const int = (obj: Record<string, unknown>, path: string, key: string, fallback: number, min: number, max: number): number => {
    const v = obj[key];
    if (v === undefined) return fallback;
    if (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max) return v;
    const fix = typeof v === "string" && /^\d+$/.test(v) && Number(v) >= min && Number(v) <= max
      ? editFix(path, `use ${v} without quotes`, `"${v}"`, v) : undefined;
    add(path, `"${path}" must be a whole number from ${min} to ${max}; found ${show(v)}`, `set "${path}" to a number like ${fallback}`, fix);
    return fallback;
  };
  const obj = (path: string, key: string): Record<string, unknown> => {
    const v = raw[key];
    if (v === undefined) return {};
    if (isPlainObject(v)) return v;
    add(path, `"${path}" must be an object; found ${show(v)}`, `write "${path}" as {…} (croft docs config lists its keys)`);
    return {};
  };

  // database
  const database = str(raw, "database", "database", DEFAULTS.database);
  if (raw.database !== undefined && typeof raw.database === "string" && raw.database.trim() !== "") {
    if (raw.database === ":memory:") add("database", `"database" must be a file; ":memory:" would lose every table when croft exits`, `set "database" to "${DEFAULTS.database}"`);
    else if (!database.endsWith(".duckdb")) {
      add("database", `"database" must end in .duckdb; found ${show(database)}`, `rename it to "${database.replace(/\.[^./]*$/, "")}.duckdb"`,
        editFix("database", "use the .duckdb extension", `"${database}"`, `"${database.replace(/\.[^./]*$/, "")}.duckdb"`));
    }
  }

  // timezone (required: "daily at 06:00" must not change meaning on a UTC server)
  let timezone = "UTC";
  if (raw.timezone === undefined) {
    const zone = systemTimeZone();
    add("", `croft.json has no "timezone"; croft needs it for schedules, ::DATE and JSON timestamps`, `add "timezone": "${zone}" to croft.json`,
      { kind: "edit", description: `add the time zone ${zone}`, file: CONFIG_FILE, insert: `"timezone": "${zone}"` });
  } else if (typeof raw.timezone !== "string") {
    add("timezone", `"timezone" must be a string like "America/Los_Angeles"; found ${show(raw.timezone)}`, `set "timezone" to an IANA zone name`);
  } else {
    const check = checkTimeZone(raw.timezone);
    if (check.ok) timezone = check.name;
    else {
      const tz = raw.timezone;
      add("timezone", `"timezone" is ${show(tz)}, which croft cannot use: ${check.reason}`,
        check.suggestion ? `use "${check.suggestion}"` : `use an IANA zone name like "America/Los_Angeles" or "Asia/Tokyo"`,
        check.suggestion ? editFix("timezone", `use "${check.suggestion}"`, `"${tz}"`, `"${check.suggestion}"`) : undefined);
    }
  }

  const readCopy = bool(raw, "readCopy", "readCopy", DEFAULTS.readCopy);
  const concurrency = int(raw, "concurrency", "concurrency", DEFAULTS.concurrency, 1, 64);

  // run: DuckDB's limits for what builds (D208). Unset stays unset, so DuckDB keeps its own default.
  const rc = obj("run", "run");
  unknownKeys(rc, RUN_KEYS, "run");
  const run: RunConfig = { memoryLimit: null, threads: null };
  if (rc.memoryLimit !== undefined) {
    if (typeof rc.memoryLimit === "string" && MEMORY_SIZE.test(rc.memoryLimit)) run.memoryLimit = rc.memoryLimit;
    else add("run.memoryLimit", `"run.memoryLimit" must be a size with its unit, like "2GB" or "512MiB"; found ${show(rc.memoryLimit)}`,
      `set "run.memoryLimit" to a number and KB, MB, GB, TB, KiB, MiB, GiB or TiB in double quotes, or remove it`);
  }
  if (rc.threads !== undefined) run.threads = int(rc, "run.threads", "threads", 4, 1, 1024);

  // serverMode (D119): off unless the project turns it on, and turning it on turns the read copy on.
  const sm = obj("serverMode", "serverMode");
  unknownKeys(sm, SERVER_MODE_KEYS, "serverMode");
  const serverMode: ServerModeConfig = {
    enabled: bool(sm, "serverMode.enabled", "enabled", DEFAULTS.serverMode.enabled),
    acceptFullCopyCost: bool(sm, "serverMode.acceptFullCopyCost", "acceptFullCopyCost", DEFAULTS.serverMode.acceptFullCopyCost),
    quackHost: str(sm, "serverMode.quackHost", "quackHost", DEFAULTS.serverMode.quackHost).trim(),
    quackPort: int(sm, "serverMode.quackPort", "quackPort", DEFAULTS.serverMode.quackPort, 0, 65535),
    quackPlaintextOnNetwork: bool(sm, "serverMode.quackPlaintextOnNetwork", "quackPlaintextOnNetwork", DEFAULTS.serverMode.quackPlaintextOnNetwork),
    quackMaxConcurrent: int(sm, "serverMode.quackMaxConcurrent", "quackMaxConcurrent", DEFAULTS.serverMode.quackMaxConcurrent, 1, 64),
  };
  if (sm.quackHost !== undefined && /[\s/?#@]/.test(serverMode.quackHost)) {
    add("serverMode.quackHost", `"serverMode.quackHost" must be an address to listen on; found ${show(sm.quackHost)}`,
      'leave it out to listen on 127.0.0.1 (this machine only); otherwise give an address of this machine like "0.0.0.0" and put an HTTPS reverse proxy in front');
  }

  // lake (D138): a DuckLake instead of the file. Off unless the project names one.
  const block = validateLake(raw.lake, { add, unknownKeys, str, bool, int, show, count: () => issues.length });
  const lake = block && block.enabled ? block : null;
  const idleLake = block && !block.enabled ? block : null;
  if (lake) {
    // Server mode over a lake (D183) is allowed: croft serve's process attaches the lake itself, so there is no copy.
    if (raw.readCopy === true) {
      add("readCopy", `"readCopy" does not apply to a lake: readers attach the lake itself and always see its last snapshot`,
        `remove "readCopy" from ${fileOf("readCopy")}`);
    }
  }

  // notify
  const n = obj("notify", "notify");
  unknownKeys(n, NOTIFY_KEYS, "notify");
  const desktop = bool(n, "notify.desktop", "desktop", DEFAULTS.notify.desktop);
  let webhook: string | null = null;
  if (n.webhook !== undefined && n.webhook !== null) {
    if (typeof n.webhook === "string" && isHttpUrl(n.webhook)) webhook = n.webhook;
    else add("notify.webhook", `"notify.webhook" must be an http(s) URL or null; found ${show(n.webhook)}`, `set it to a URL like "https://hooks.slack.com/services/…", or remove it`);
  }
  // A NAME, never the value: what was found is not quoted, since it is likely the address itself, token and all.
  const secretName = (path: string, v: unknown): string | null => {
    if (v === undefined || v === null) return null;
    if (typeof v === "string" && SECRET_KEY.test(v)) return v;
    add(path, `"${path}" must be the NAME of a secret (letters, digits and underscores), never the address itself`,
      `put the address in .env under a name such as WEBHOOK_URL, and set "${path}" to that name`);
    return null;
  };
  const webhookSecret = secretName("notify.webhookSecret", n.webhookSecret);
  const pingSecret = secretName("notify.pingSecret", n.pingSecret);
  if (webhook !== null && webhookSecret !== null) {
    add("notify.webhookSecret", `"notify" sets both "webhook" and "webhookSecret"; an alert goes to one address`, 'remove one of them ("webhook": null removes it)');
  }
  let webhookFormat: WebhookFormat = DEFAULTS.notify.webhookFormat;
  if (n.webhookFormat !== undefined) {
    if (n.webhookFormat === "json" || n.webhookFormat === "text") webhookFormat = n.webhookFormat;
    else add("notify.webhookFormat", `"notify.webhookFormat" must be "json" or "text"; found ${show(n.webhookFormat)}`, 'set it to "json" (the default) or "text"');
  }

  // http.budgets (D104): host → {perMinute?, perHour?, perDay?}. A key is a host as a URL has it, never a URL.
  const h = obj("http", "http");
  unknownKeys(h, HTTP_KEYS, "http");
  const budgets: Record<string, HostBudget> = {};
  if (h.budgets !== undefined) {
    if (!isPlainObject(h.budgets)) {
      add("http.budgets", `"http.budgets" must be an object by host, like {"api.example.com": {"perHour": 50}}; found ${show(h.budgets)}`,
        'write it as {"<host>": {"perHour": <requests>}} (croft docs config)');
    } else {
      for (const [host, v] of Object.entries(h.budgets)) {
        const path = joinPath("http.budgets", host);
        const name = budgetHost(host);
        if (name !== host) {
          add(path, `"http.budgets" keys are hosts like "api.example.com"; found ${show(host)}`,
            name ? `use "${name}": the host alone, in lower case, without a scheme or a path` : "use the host of the API's URLs, without a scheme or a path",
            name ? editFix(path, `use "${name}"`, `"${host}"`, `"${name}"`) : undefined);
          continue;
        }
        if (!isPlainObject(v)) {
          add(path, `"${path}" must be an object like {"perHour": 50, "perDay": 125}; found ${show(v)}`, `write it as {"perHour": <requests>}`);
          continue;
        }
        unknownKeys(v, BUDGET_KEYS, path);
        const budget: HostBudget = {};
        for (const k of BUDGET_KEYS as (keyof HostBudget)[]) {
          // An invalid count is reported, and the config is refused: the fallback only fills in the hint.
          if (v[k] !== undefined) budget[k] = int(v, joinPath(path, k), k, 50, 1, 1_000_000_000);
        }
        if (!BUDGET_KEYS.some((k) => k in v)) {
          add(path, `"${path}" sets no limit; it takes "perMinute", "perHour" and "perDay"`, `add one, such as "perHour": 50, or remove "${host}"`);
        }
        budgets[host] = budget;
      }
    }
  }

  // serve
  const s = obj("serve", "serve");
  unknownKeys(s, SERVE_KEYS, "serve");
  const serve: ServeConfig = {
    port: int(s, "serve.port", "port", DEFAULTS.serve.port, 1, 65535),
    host: str(s, "serve.host", "host", DEFAULTS.serve.host),
    queryTimeoutMs: int(s, "serve.queryTimeoutMs", "queryTimeoutMs", DEFAULTS.serve.queryTimeoutMs, 100, 3_600_000),
    maxConcurrent: int(s, "serve.maxConcurrent", "maxConcurrent", DEFAULTS.serve.maxConcurrent, 1, 64),
    maxBytes: int(s, "serve.maxBytes", "maxBytes", DEFAULTS.serve.maxBytes, 1024, Number.MAX_SAFE_INTEGER),
    maxRows: int(s, "serve.maxRows", "maxRows", DEFAULTS.serve.maxRows, 1, 10_000_000),
    allowOrigins: [],
    sharedTables: [],
  };
  if (s.sharedTables !== undefined) {
    if (!Array.isArray(s.sharedTables)) {
      add("serve.sharedTables", `"serve.sharedTables" must be a list of table names like ["orders", "customers"]; found ${show(s.sharedTables)}`, "write it as a JSON array of asset names");
    } else {
      s.sharedTables.forEach((t: unknown, i: number) => {
        const path = joinPath("serve.sharedTables", i);
        if (typeof t !== "string" || !SHARED_TABLE.test(t)) {
          const fixed = typeof t === "string" ? t.trim().toLowerCase().replace(/[^a-z0-9_]/g, "_") : "";
          add(path, `"${path}" must be the name of a table croft builds (lower case letters, digits and underscores, starting with a letter); found ${show(t)}`,
            SHARED_TABLE.test(fixed) ? `use "${fixed}", or list the asset's name as it is in assets/` : "list the assets whose tables keys may read, by asset name");
        } else if (serve.sharedTables.includes(t)) add(path, `"${path}" lists ${show(t)} twice`, "list each table once");
        else serve.sharedTables.push(t);
      });
    }
  }
  if (s.allowOrigins !== undefined) {
    if (!Array.isArray(s.allowOrigins)) {
      add("serve.allowOrigins", `"serve.allowOrigins" must be a list of origins like ["http://localhost:3000"]; found ${show(s.allowOrigins)}`, "write it as a JSON array of strings");
    } else {
      s.allowOrigins.forEach((o: unknown, i: number) => {
        const path = joinPath("serve.allowOrigins", i);
        const origin = typeof o === "string" ? originOf(o) : null;
        if (origin && origin === o) serve.allowOrigins.push(origin);
        else if (origin) add(path, `"${path}" must be an origin without a path; found ${show(o)}`, `use "${origin}"`, editFix(path, `use "${origin}"`, `"${o as string}"`, `"${origin}"`));
        else add(path, `"${path}" must be an origin like "http://localhost:3000"; found ${show(o)}`,
          o === "*" ? "list each origin that may call the read server; \"*\" is not allowed" : "use scheme://host[:port]");
      });
    }
  }

  // stateDir
  let stateDir: string | null = null;
  if (raw.stateDir !== undefined && raw.stateDir !== null) stateDir = str(raw, "stateDir", "stateDir", "") || null;

  // An argv, never a shell line, so nothing in it is expanded or split (secretsFrom, D108; after, D213).
  const argv = (path: string, c: unknown, example: string): string[] | null => {
    if (!Array.isArray(c) || c.length === 0) {
      const fix = typeof c === "string" && c.trim() !== "" ? `write it as a list, one argument per string: ${JSON.stringify(c.trim().split(/\s+/))}` : `write it as a list like ${example}`;
      add(path, `"${path}" must be a non-empty list of strings (the program, then its arguments; no shell runs it); found ${show(c)}`, fix);
      return null;
    }
    const bad = c.findIndex((x: unknown) => typeof x !== "string" || (x as string) === "");
    if (bad !== -1) add(joinPath(path, bad), `"${joinPath(path, bad)}" must be a non-empty string; found ${show(c[bad])}`, "give every argument as a string in double quotes");
    // A whole command line in one string would run as a program of that name.
    else if (c.length === 1 && /\s/.test(c[0] as string)) {
      const split = JSON.stringify((c[0] as string).trim().split(/\s+/));
      add(path, `"${path}" is one string with spaces, which would run as a program of that name: no shell splits it`,
        `write each argument as its own string: ${split}`);
    } else return [...c as string[]];
    return null;
  };

  // secretsFrom (D108)
  let secretsFrom: SecretsFrom | null = null;
  if (raw.secretsFrom !== undefined && raw.secretsFrom !== null) {
    const f = obj("secretsFrom", "secretsFrom");
    unknownKeys(f, SECRETS_FROM_KEYS, "secretsFrom");
    const example = '["sops", "-d", "--output-type", "dotenv", "secrets.enc.yaml"]';
    if (isPlainObject(raw.secretsFrom) && f.command === undefined) {
      add("secretsFrom", `"secretsFrom" needs "command": the program and its arguments as a list`, `set "secretsFrom" to {"command": ${example}}, or remove it`);
    } else if (f.command !== undefined) {
      const command = argv("secretsFrom.command", f.command, example);
      if (command) secretsFrom = { command };
    }
  }

  // after and jobs (D213)
  const afterOf = (path: string, v: unknown): AfterConfig | null => {
    if (v === false) return null;
    const example = '{"command": ["bun", "scripts/publish.ts"]}';
    if (!isPlainObject(v)) {
      add(path, `"${path}" must be an object like ${example}, or false for none; found ${show(v)}`, `write it as ${example}`);
      return null;
    }
    unknownKeys(v, AFTER_KEYS, path);
    let command: string[] | null = null;
    if (v.command === undefined) add(path, `"${path}" needs "command": the program and its arguments as a list`, `set "${path}" to ${example}, or remove it`);
    else command = argv(joinPath(path, "command"), v.command, '["bun", "scripts/publish.ts"]');
    let timeoutMs = parseDuration(DEFAULTS.after.timeout)!;
    if (v.timeout !== undefined) {
      const ms = typeof v.timeout === "string" ? parseDuration(v.timeout) : null;
      if (ms !== null && ms >= 1000 && ms <= MAX_AFTER_TIMEOUT_MS) timeoutMs = ms;
      else add(joinPath(path, "timeout"), `"${joinPath(path, "timeout")}" must be a duration from 1 second to 24 hours, such as "10m"; found ${show(v.timeout)}`,
        `write it like "10m", "90s" or "2h", or remove it (the default is "${DEFAULTS.after.timeout}")`);
    }
    let secrets: string[] = [];
    if (v.secrets !== undefined) {
      if (Array.isArray(v.secrets) && v.secrets.every((s) => typeof s === "string" && SECRET_KEY.test(s))) secrets = [...v.secrets as string[]];
      else add(joinPath(path, "secrets"), `"${joinPath(path, "secrets")}" must be a list of secret NAMES, never their values`, 'write it like ["DEPLOY_TOKEN"]');
    }
    return command ? { command, timeoutMs, secrets } : null;
  };
  // At the top a null says what false does: no command.
  const after = raw.after === undefined || raw.after === null ? null : afterOf("after", raw.after);
  const jobs: Record<string, JobConfig> = {};
  if (raw.jobs !== undefined) {
    for (const [name, v] of Object.entries(obj("jobs", "jobs"))) {
      const path = joinPath("jobs", name);
      if (!JOB_NAME.test(name)) add(path, `"${path}" is not a job name: use up to 64 letters, digits, "-" and "_", starting with a letter or digit`, "rename the job");
      else if (!isPlainObject(v)) add(path, `"${path}" must be an object like {"after": false}; found ${show(v)}`, `write it as {} or {"after": …}`);
      else {
        unknownKeys(v, JOB_KEYS, path);
        const own = joinPath(path, "after");
        if (v.after === null) {
          const { path: at, message, hint } = nullJobAfter(own, undefined);
          add(at, message, hint);
        }
        jobs[name] = v.after === undefined ? {} : { after: v.after === null ? null : afterOf(own, v.after) };
        const hours = v.overdueAfterHours;
        if (hours === undefined) continue;
        if (typeof hours === "number" && Number.isFinite(hours) && hours > 0) jobs[name]!.overdueAfterHours = hours;
        else {
          const at = joinPath(path, "overdueAfterHours");
          add(at, `"${at}" must be a number of hours above 0; found ${show(hours)}`, "write it like 30");
        }
      }
    }
  }

  if (place && !issues.length) {
    for (const i of locationIssues(database, stateDir, place, block)) add(i.path, i.message, i.hint);
  }

  if (issues.length) return { ok: false, issues };
  return { ok: true, config: { database, timezone, readCopy: readCopy || (serverMode.enabled && !lake), serverMode, lake, idleLake, notify: { desktop, webhook, webhookSecret, webhookFormat, pingSecret }, concurrency, run, http: { budgets }, serve, stateDir, secretsFrom, after, jobs } };
}

/**
 * stateDir and database locations that would break the sandbox (DESIGN.md §5). stateDir goes into the warehouse
 * connection's allowed_directories and files/ into croft query's, so SQL assets, checks and ctx.query can read
 * everything under stateDir, and `croft query` everything under files/. §2 relocation writes both keys, so
 * this is the last check before a bad value reaches DuckDB. Paths are resolved without opening anything.
 */
function locationIssues(database: string, stateDir: string | null, place: ConfigPlace, lake: LakeConfig | null = null): { path: string; message: string; hint: string }[] {
  const home = place.home ?? homedir();
  const paths = resolvePaths(place.root, { database, stateDir } as CroftConfig, home);
  const lakeIssues = lake ? lakeLocationIssues(lake, {
    root: place.root, home, real: (p) => physicalPath(p).path, filesDir: paths.filesDir, assetsDir: paths.assetsDir, libDir: paths.libDir, stateDir: paths.stateDir,
  }) : [];
  const real = (p: string) => physicalPath(p).path;
  const inside = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep);
  const root = real(place.root);
  const db = real(paths.database);
  const state = real(paths.stateDir);
  const folders = [["files/", paths.filesDir], ["assets/", paths.assetsDir], ["lib/", paths.libDir]].map(([name, p]) => [name!, real(p!)] as const);
  const out: { path: string; message: string; hint: string }[] = [...lakeIssues];
  const fixState = 'remove "stateDir" to use .croft/ in the project folder, or name a folder of its own such as "~/.local/share/croft/<project>/.croft"';
  if (stateDir !== null) {
    const found = `"stateDir" is ${show(stateDir)}`;
    const folder = folders.find(([, f]) => inside(state, f) || inside(f, state));
    if (inside(root, state)) {
      out.push({ path: "stateDir", message: `${found}, which is or holds the project folder; SQL could then read .env and the warehouse file`, hint: fixState });
    } else if (inside(real(home), state)) {
      out.push({ path: "stateDir", message: `${found}, which is or holds your home folder; SQL could then read every file in it`, hint: fixState });
    } else if (folder) {
      out.push({ path: "stateDir", message: `${found}, which overlaps the project's ${folder[0]} folder; croft query could then read serve.json (the serve token) and runs.sqlite`, hint: fixState });
    } else if (inside(db, state)) {
      out.push({ path: "stateDir", message: `${found}, a state folder that is or holds the database ${show(database)}; SQL assets may read the state folder but must never reach the warehouse file`, hint: "keep the database outside the state folder" });
    }
  }
  const name = basename(db);
  if (inside(db, folders[0]![1])) {
    out.push({ path: "database", message: `"database" is ${show(database)}, inside files/, which croft query may read; the warehouse must stay out of SQL's reach`, hint: `set "database" to "${DEFAULTS.database}"` });
  } else if (stateDir === null && inside(db, state)) {
    out.push({ path: "database", message: `"database" is ${show(database)}, inside the state folder .croft/, which SQL assets may read`, hint: `set "database" to "${DEFAULTS.database}"` });
  } else if (name === "preview.duckdb" || name.endsWith(".read.duckdb")) {
    out.push({ path: "database", message: `"database" is ${show(database)}, a reserved name: croft uses preview.duckdb for previews and <name>.read.duckdb for the read copy`, hint: `set "database" to "${DEFAULTS.database}"` });
  }
  return out;
}

/** One CONFIG_INVALID problem per issue (for `doctor` and `validate`, which report all of them). */
export function configProblems(issues: ConfigIssue[], file = CONFIG_FILE): Problem[] {
  return issues.map((i) => problem("CONFIG_INVALID", {
    message: i.message, hint: i.hint, ...(i.file === null ? {} : { file: i.file ?? file }),
    ...(i.line !== undefined ? { line: i.line, column: i.column } : {}),
    fix: i.fix ?? { kind: "manual", description: i.hint },
    details: { key: i.path || null },
  }));
}

/** <root>/croft.json and, when CROFT_ENV selects one, the file laid over it, read and validated. */
function loadSettings(root: string, env: Record<string, string | undefined>, home?: string): { result: ConfigResult; overlay: Overlay | null } {
  const file = join(root, CONFIG_FILE);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new CroftError("PROJECT_NOT_FOUND", {
      message: `cannot read ${file}: ${(e as Error).message}`,
      hint: "check that croft.json exists and is readable",
      file: CONFIG_FILE,
    });
  }
  const overlay = selectOverlay(root, env);
  if (overlay && "message" in overlay) return { result: { ok: false, issues: [{ path: "", ...overlay }] }, overlay: null };
  if (!overlay) return { result: parseConfig(text, { root, home }), overlay: null };
  let over: string;
  try {
    over = readFileSync(join(root, overlay.file), "utf8");
  } catch (e) {
    const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
    return { overlay, result: { ok: false, issues: [{
      path: "", file: overlay.file,
      message: missing
        ? `${ENV_VAR} is "${overlay.env}", but there is no ${overlay.file} in ${root}; croft does not fall back to croft.json alone`
        : `${ENV_VAR} is "${overlay.env}", but ${overlay.file} cannot be read: ${(e as Error).message}`,
      hint: missing ? `add ${overlay.file} with the keys that differ on this machine ({} when none do), or unset ${ENV_VAR}` : `check that ${overlay.file} is a readable file`,
    }] } };
  }
  return { result: parseConfig(text, { root, home }, { file: overlay.file, text: over }), overlay };
}

/** The project's settings: <root>/croft.json, with what `env`'s CROFT_ENV lays over it. Throws CONFIG_INVALID listing every issue. */
export function readConfig(root: string, home?: string, env: Record<string, string | undefined> = process.env): CroftConfig {
  const { result, overlay } = loadSettings(root, env, home);
  if (result.ok) return result.config;
  throw configError(result.issues, overlay);
}

/** What an alert needs from croft.json: where to send it, and the command that may hold the address. */
export interface AlertSettings { notify: NotifyConfig; secretsFrom: SecretsFrom | null }

/**
 * The alert settings of a croft.json that does not validate (D213): a run that fails for its config can still say so, as
 * far as the keys that name the address are readable. Null when the file cannot be read or is not JSON: then there is no
 * address to know. Each key is taken only when it is usable as it is; nothing is reported here. The file CROFT_ENV lays
 * over croft.json counts where it can be read, so a server's own address is the one used.
 */
export function looseAlertSettings(root: string, env: Record<string, string | undefined> = process.env): AlertSettings | null {
  const read = (file: string): unknown => {
    try {
      return JSON.parse(withoutBom(readFileSync(join(root, file), "utf8")));
    } catch {
      return undefined;
    }
  };
  let raw = read(CONFIG_FILE);
  if (raw === undefined) return null;
  const overlay = selectOverlay(root, env);
  const over = overlay && "env" in overlay ? read(overlay.file) : undefined;
  if (isPlainObject(raw) && isPlainObject(over)) raw = mergeSettings(raw, over, new Set());
  const n = isPlainObject(raw) && isPlainObject(raw.notify) ? raw.notify : {};
  const name = (v: unknown) => (typeof v === "string" && SECRET_KEY.test(v) ? v : null);
  const webhook = typeof n.webhook === "string" && isHttpUrl(n.webhook) ? n.webhook : null;
  const command = isPlainObject(raw) && isPlainObject(raw.secretsFrom) ? raw.secretsFrom.command : undefined;
  return {
    notify: {
      desktop: n.desktop !== false, webhook, webhookSecret: webhook === null ? name(n.webhookSecret) : null,
      webhookFormat: n.webhookFormat === "text" ? "text" : "json", pingSecret: name(n.pingSecret),
    },
    secretsFrom: Array.isArray(command) && command.length > 0 && command.every((c) => typeof c === "string" && c !== "")
      ? { command: command as string[] } : null,
  };
}

/** The names of the secrets croft.json's notify and after settings name: what a run redacts, and what `croft secrets` and
 *  doctor list besides the assets' and the lake's. */
export function alertSecretNames(config: Pick<CroftConfig, "notify">): string[] {
  return [config.notify.webhookSecret, config.notify.pingSecret].filter((n): n is string => n !== null);
}
export function afterSecretNames(config: Pick<CroftConfig, "after" | "jobs">): string[] {
  return [...new Set([config.after, ...Object.values(config.jobs).map((j) => j.after)].flatMap((a) => a?.secrets ?? []))];
}

function configError(issues: ConfigIssue[], overlay: Overlay | null): CroftError {
  const first = issues[0]!;
  const what = overlay ? `${CONFIG_FILE} with ${overlay.file} over it` : CONFIG_FILE;
  const where = (i: ConfigIssue) => (i.line === undefined ? "" : `${overlay || i.file ? `${i.file ?? CONFIG_FILE} ` : ""}line ${i.line}: `);
  const message = issues.length === 1 ? first.message
    : `${what} has ${issues.length} problems:\n${issues.map((i) => `${where(i)}${i.message}`).join("\n")}`;
  return new CroftError("CONFIG_INVALID", {
    message,
    hint: issues.length === 1 ? first.hint : `${first.hint} (and fix the other ${issues.length - 1}; croft docs config lists every key)`,
    ...(first.file === null ? {} : { file: first.file ?? CONFIG_FILE }),
    ...(first.line !== undefined ? { line: first.line, column: first.column } : {}),
    fix: first.fix ?? { kind: "manual", description: first.hint },
    details: { issues },
  });
}

/** The project root for a starting folder: the nearest folder with croft.json, walking up.
 *  The start folder's data/croft.json is also checked, for projects inside an app repo (§2). */
export function findRoot(start: string): string | null {
  const dir = resolve(start);
  if (isFile(join(dir, CONFIG_FILE))) return dir;
  if (isFile(join(dir, "data", CONFIG_FILE))) return join(dir, "data");
  for (let cur = dirname(dir); ; cur = dirname(cur)) {
    if (isFile(join(cur, CONFIG_FILE))) return cur;
    if (dirname(cur) === cur) return null;
  }
}

export interface ProjectPaths {
  root: string;
  config: string;
  database: string;
  readCopy: string;                  // warehouse.read.duckdb next to the database
  stateDir: string;                  // .croft/ or its relocated folder
  filesDir: string;                  // files/ (input files stay in the project folder)
  assetsDir: string;
  libDir: string;
  envFile: string;
}

/** croft.json's `run` limits as openWarehouse() and openMemory() take them; nothing for an unset one, which leaves
 *  DuckDB's default. Every command that builds passes them (D208). */
export function runResources(config: CroftConfig): { memoryLimit?: string; threads?: number } {
  const { memoryLimit, threads } = config.run;
  return { ...(memoryLimit === null ? {} : { memoryLimit }), ...(threads === null ? {} : { threads }) };
}

export interface Project {
  root: string;
  config: CroftConfig;
  paths: ProjectPaths;
  timezone: string;
  databaseLabel: string;             // for the envelope: relative to the root when inside it
  relocated: boolean;                // database or state lives outside the project folder
  overlay?: Overlay;                 // the file laid over croft.json, when CROFT_ENV selects one
}

/** Which settings the project runs with, for doctor and status: "croft.json", or with the file laid over it. */
export function settingsWords(project: Pick<Project, "overlay">): string {
  return project.overlay ? `${CONFIG_FILE} with ${project.overlay.file} over it (${ENV_VAR}=${project.overlay.env})` : CONFIG_FILE;
}

/**
 * Whether there is a warehouse to open. A project with a file: the file is there. A lake project: always, because the lake is
 * attached on demand and a lake nobody has written yet is DB_NOT_FOUND when a reader opens it (db/warehouse.ts), exactly where a
 * missing file is for a project with one. So a caller that asks this and then opens the warehouse needs the same handling for both.
 */
export function warehouseExists(project: Project): boolean {
  return project.config.lake !== null || isFile(project.paths.database);
}

/** Whether the project at `root` names a lake, by its settings (false when they cannot be read). For callers that are given a
 *  root and no loaded project, such as the resolver, which gates an asset's SQL differently in a lake (D140). */
export function hasLake(root: string, env: Record<string, string | undefined> = process.env): boolean {
  try {
    const r = loadSettings(root, env).result;
    return r.ok && r.config.lake !== null;
  } catch {
    return false;
  }
}

export function resolvePaths(root: string, config: CroftConfig, home = homedir()): ProjectPaths {
  const database = resolve(root, expandHome(config.database, home));
  return {
    root,
    config: join(root, CONFIG_FILE),
    database,
    readCopy: database.replace(/\.duckdb$/, "") + ".read.duckdb",
    stateDir: config.stateDir ? resolve(root, expandHome(config.stateDir, home)) : join(root, ".croft"),
    filesDir: join(root, "files"),
    assetsDir: join(root, "assets"),
    libDir: join(root, "lib"),
    envFile: join(root, ".env"),
  };
}

/** The project's secretsFrom command by its settings, or null when it names none or they do not load. */
export function secretsFromOf(root: string, env: Record<string, string | undefined> = process.env): SecretsFrom | null {
  try {
    const r = loadSettings(root, env).result;
    return r.ok ? r.config.secretsFrom : null;
  } catch {
    return null;
  }
}

/** Find, read and validate the project. Throws PROJECT_NOT_FOUND or CONFIG_INVALID. `env`: whose CROFT_ENV selects the settings. */
export function loadProject(opts: { cwd?: string; root?: string; home?: string; env?: Record<string, string | undefined> } = {}): Project {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const root = opts.root ? resolve(opts.root) : findRoot(cwd);
  if (!root || !isFile(join(root, CONFIG_FILE))) throw notFound(opts.root ? resolve(opts.root) : cwd, !!opts.root);
  const env = opts.env ?? process.env;
  const config = readConfig(root, opts.home, env);
  const overlay = selectOverlay(root, env);
  const paths = resolvePaths(root, config, opts.home);
  const inside = (p: string) => p === root || p.startsWith(root + sep);
  return {
    root, config, paths, timezone: config.timezone,
    databaseLabel: config.lake ? lakeLabel(config.lake, root, opts.home) : inside(paths.database) ? relative(root, paths.database) : paths.database,
    relocated: !inside(paths.database) || !inside(paths.stateDir),
    ...(overlay && "env" in overlay ? { overlay } : {}),
  };
}

export function notFound(start: string, explicit = false): CroftError {
  return new CroftError("PROJECT_NOT_FOUND", {
    message: explicit
      ? `${start} is not a croft project (it has no croft.json)`
      : `no croft project here: no croft.json in ${start}, its parent folders or ${join(start, "data")}`,
    hint: "cd into the folder that has croft.json, or create a project with croft init",
    fix: { kind: "manual", description: "run croft from inside a project folder, or create one with croft init" },
  });
}

/** Why a path should not hold a DuckDB file (file sync or a network filesystem), or null (§2). */
export function syncedLocation(path: string, opts: { home?: string; platform?: NodeJS.Platform; wsl?: boolean } = {}): string | null {
  const home = opts.home ?? homedir();
  const platform = opts.platform ?? process.platform;
  const p = resolve(path);
  const under = (base: string) => p === base || p.startsWith(base + sep);
  if (platform === "darwin") {
    if (under(join(home, "Library", "Mobile Documents"))) return "iCloud Drive";
    if (under(join(home, "Library", "CloudStorage"))) return "a cloud storage folder (Dropbox, OneDrive or Google Drive)";
    if (under(join(home, "Documents")) || under(join(home, "Desktop"))) return "~/Documents or ~/Desktop, which iCloud often syncs";
  }
  const rel = under(home) ? relative(home, p).split(sep)[0] ?? "" : "";
  if (rel === "Dropbox" || rel.startsWith("Dropbox (")) return "Dropbox";
  if (rel === "OneDrive" || rel.startsWith("OneDrive - ")) return "OneDrive";
  if (rel === "Google Drive") return "Google Drive";
  if (platform === "linux") {
    if ((opts.wsl ?? isWsl()) && /^\/mnt\/[a-z](\/|$)/.test(p)) return "a Windows drive under WSL (/mnt/<drive>)";
    const fs = networkFilesystem(p);
    if (fs) return `a network filesystem (${fs})`;
  }
  return null;
}

/** Where a relocated project keeps its database and state: ~/.local/share/croft/<name>-<hash>/. */
export function relocationDir(root: string, home = homedir()): string {
  const abs = resolve(root);
  const name = basename(abs).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
  const hash = createHash("sha256").update(abs).digest("hex").slice(0, 8);
  return join(home, ".local", "share", "croft", `${name}-${hash}`);
}

// Linux statfs magic numbers of filesystems that break DuckDB's fcntl lock or corrupt mid-write.
const NETWORK_FS: Record<number, string> = {
  0x6969: "nfs", 0x517b: "smb", 0xff534d42: "cifs", 0xfe534d42: "smb2", 0x01021997: "9p",
};

function networkFilesystem(path: string): string | null {
  for (let cur = path; ; cur = dirname(cur)) {
    try {
      return NETWORK_FS[statfsSync(cur).type] ?? null;
    } catch {
      if (dirname(cur) === cur) return null;                            // path does not exist yet: check its parent
    }
  }
}

function isWsl(): boolean {
  if (process.env.WSL_DISTRO_NAME) return true;
  try { return /microsoft/i.test(readFileSync("/proc/version", "utf8")); } catch { return false; }
}

/**
 * The path the OS resolves `path` to, found without opening anything. Bun's realpath opens the file (open +
 * F_GETPATH on macOS), and closing that descriptor releases this process's DuckDB lock on it (§5, hazard 3);
 * it also normalizes `..` lexically first. So symlinks are followed here one component at a time with lstat
 * and readlink, and `..` after a symlink goes up from its target, as open(2) does. A missing tail is appended
 * to the resolved part as written (`exists: false`). Relative paths resolve against `cwd`.
 */
export function physicalPath(path: string, cwd = process.cwd()): { path: string; exists: boolean } {
  const queue = (isAbsolute(path) ? path : `${cwd}/${path}`).split("/").filter((s) => s !== "" && s !== ".");
  let cur = ""; // resolved so far, without symlinks; "" is the file system root
  let hops = 0;
  while (queue.length) {
    const part = queue.shift()!;
    if (part === "..") {
      cur = cur.slice(0, cur.lastIndexOf("/"));
      continue;
    }
    const next = `${cur}/${part}`;
    let st;
    try {
      st = lstatSync(next);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return { path: resolve(next, ...queue), exists: false };
      throw e;
    }
    if (st.isSymbolicLink()) {
      if (++hops > 40) throw Object.assign(new Error(`too many symbolic links in ${path}`), { code: "ELOOP" });
      const target = readlinkSync(next);
      queue.unshift(...target.split("/").filter((s) => s !== "" && s !== "."));
      if (target.startsWith("/")) cur = "";
      continue;
    }
    if (queue.length && !st.isDirectory()) return { path: resolve(next, ...queue), exists: false };
    cur = next;
  }
  return { path: cur || "/", exists: true };
}

function expandHome(p: string, home: string): string {
  return p === "~" ? home : p.startsWith("~/") ? join(home, p.slice(2)) : p;
}

function isFile(p: string): boolean {
  try { return statSync(p).isFile(); } catch { return false; }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The host a key of http.budgets names, as ctx.http matches it (URL.host: lower case, with a port when it has
 *  one): "API.Example.com" and "https://api.example.com/v1" give "api.example.com"; null when it names none. */
export function budgetHost(key: string): string | null {
  const text = key.trim();
  if (!text) return null;
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`).host || null;
  } catch {
    return null;
  }
}

function isHttpUrl(s: string): boolean {
  try { const u = new URL(s); return u.protocol === "http:" || u.protocol === "https:"; } catch { return false; }
}

function originOf(s: string): string | null {
  try {
    const u = new URL(s);
    return (u.protocol === "http:" || u.protocol === "https:") && u.origin !== "null" ? u.origin : null;
  } catch { return null; }
}

function kindOf(v: unknown): string {
  return v === null ? "null" : Array.isArray(v) ? "a list" : `a ${typeof v}`;
}

function show(v: unknown): string {
  if (v === undefined) return "nothing";
  const text = JSON.stringify(v) ?? String(v);
  return text.length > 60 ? `${text.slice(0, 57)}…` : text;
}

