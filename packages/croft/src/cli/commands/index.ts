// The command registry. Add each new command here; help and did-you-mean read this list.
//
// A command is registered with lazyCommand(spec, loader): the spec (name, summary, usage, options) is
// all that help, --help, flag parsing and did-you-mean need, and main.ts imports the command's module
// only to run it. So a module that cannot load, because the DuckDB binding is missing or built for
// another machine, fails its own command and nothing else (§2 "Install-time failures"). A module that
// imports db/* belongs here as a lazy entry and exports a CommandImpl (run and human).
//
// docs, help and version are imported directly: they are tiny, import nothing heavy, and are what a
// broken install still has to answer with. A test (commands/registry.test.ts) loads this registry with
// @duckdb/node-api made unloadable.
import { lazyCommand, type Command } from "../command.ts";
import { docs } from "./docs.ts";
import { help } from "./help.ts";
import { version } from "./version.ts";

const init = lazyCommand({
  name: "init",
  summary: "create a croft project (or data/ inside an existing app); --claude refreshes the Claude files",
  usage: "croft init [dir] [--claude] [--with-hook] [--no-install]",
  options: {
    claude: { type: "boolean", description: "only refresh CLAUDE.md's croft block and .claude/skills/croft/SKILL.md" },
    "with-hook": { type: "boolean", description: "also add a Claude Code hook that runs croft validate --hook after each edit under assets/ or lib/ (merged into .claude/settings.json)" },
    "no-install": { type: "boolean", description: "do not run bun install (the project needs it before its first run)" },
  },
  maxPositionals: 1,
}, async () => (await import("./init.ts")).init);

const doctor = lazyCommand({
  name: "doctor",
  summary: "check the environment and the project: Bun, DuckDB, the warehouse, storage, Claude files",
  usage: "croft doctor [--tables]",
  options: {
    tables: { type: "boolean", description: "also compare every table with croft's record, however long it takes (a lake's tables are left out otherwise: each costs the catalog's round trips)" },
  },
  maxPositionals: 0,
  humanShowsProblems: true,
}, async () => (await import("./doctor.ts")).doctor);

const run = lazyCommand({
  name: "run",
  summary: "update assets and the stale transforms downstream (off a terminal the run detaches; croft wait follows it)",
  usage: "croft run [selector…] [--dry-run] [--only] [--upstream] [--rebuild] [--from <date|ISO|-90d>] [--allow-shrink] [--foreground] [--follow 100s] [--no-wait] [--events] [--unattended [--job <name>] [--no-after]]",
  options: {
    "dry-run": { type: "boolean", description: "show what would run and why (windows, confirmations) without running; reads runs.sqlite (after the lake, in a lake project) and never waits on a run" },
    rebuild: { type: "boolean", description: "build the named assets from scratch (an ingest refetches; its table goes to the trash first, after confirmation)" },
    only: { type: "boolean", description: "run only the named assets, not the stale assets downstream of them" },
    upstream: { type: "boolean", description: "also refresh the stale assets the named ones read, first" },
    from: { type: "string", value: "<when>", description: "backfill a merge ingest from a date, an ISO time or a relative value (-90d, -12h, today)" },
    "allow-shrink": { type: "boolean", description: "override SHRINK_GUARD for one replace ingest: the current rows go to the trash first, after confirmation" },
    foreground: { type: "boolean", description: "run in this process even off a terminal (no detaching)" },
    follow: { type: "string", value: "<dur>", description: "off a terminal: how long to follow the detached run before returning exit 6 (default 100s)" },
    "no-wait": { type: "boolean", description: "exit 4 at once when an asset or the database is busy, instead of waiting" },
    events: { type: "boolean", description: "NDJSON progress events on stderr" },
    unattended: { type: "boolean", description: "for cron and containers: run in this process, ask nobody, wait up to 30 min for a busy lock, alert on any failure, then run croft.json's after command (croft docs unattended)" },
    job: { type: "string", value: "<name>", description: "with --unattended: the job of croft.json's jobs this is (its own after command; named in alerts)" },
    "no-after": { type: "boolean", description: "with --unattended: do not run the after command" },
    due: { type: "boolean", hidden: true, description: "only scheduled work that is due, skipping held assets (set by croft tick)" },
    "run-id": { type: "string", value: "<id>", hidden: true, description: "the run id a detached run was given (set by croft)" },
    detached: { type: "boolean", hidden: true, description: "marks the detached child of a run (set by croft)" },
    // No option carries a confirmation token: only `croft confirm <token>` carries one out (§6), handing it
    // to run in-process (main.ts Dispatch), never on a command line.
  },
}, async () => (await import("./run.ts")).run);

const wait = lazyCommand({
  name: "wait",
  summary: "block until a detached run ends; exit 6 if it is still running",
  usage: "croft wait <run-id> [--timeout 100s]",
  options: {
    timeout: { type: "string", value: "<dur>", description: "how long to wait before returning exit 6 (default 100s)" },
    events: { type: "boolean", description: "NDJSON progress events on stderr" },
  },
  maxPositionals: 1,
}, async () => (await import("./wait.ts")).wait);

const secrets = lazyCommand({
  name: "secrets",
  summary: "list declared secrets as set or missing; set writes one to .env from a hidden prompt or stdin",
  usage: "croft secrets | croft secrets set NAME [--stdin]",
  options: {
    stdin: { type: "boolean", description: "with set: read the value from stdin (for piping from a password manager)" },
  },
  maxPositionals: 2,
}, async () => (await import("./secrets.ts")).secrets);

const context = lazyCommand({
  name: "context",
  summary: "the whole project in one payload, for agents (capped at 20 KB)",
  usage: "croft context [--asset NAME]...",
  options: {
    asset: { type: "string", multiple: true, value: "NAME", description: "only this asset (repeatable)" },
  },
  maxPositionals: 0,
}, async () => (await import("./context.ts")).context);

const status = lazyCommand({
  name: "status",
  summary: "freshness and health of every asset, and running runs; never waits on the database",
  usage: "croft status [--check]",
  options: {
    check: { type: "boolean", description: "exit 1 when anything is failed, crashed, held or stale (a health probe)" },
  },
  maxPositionals: 0,
}, async () => (await import("./status.ts")).status);

const describe = lazyCommand({
  name: "describe",
  summary: "one asset: behavior in words, columns, JSON keys, checks, cursor, recent writes, samples",
  usage: "croft describe <asset> [--full-values]",
  options: {
    "full-values": { type: "boolean", description: "show whole sample values instead of cutting them at 80 characters" },
  },
  maxPositionals: 1,
}, async () => (await import("./describe.ts")).describe);

const query = lazyCommand({
  name: "query",
  summary: "one SELECT against the warehouse (read-only, sandboxed; 50 rows unless --limit)",
  usage: `croft query "<sql>" [--limit N] [--full-values]`,
  options: {
    limit: { type: "string", value: "N", description: "rows to show (default 50)" },
    "full-values": { type: "boolean", description: "show whole values instead of cutting them at 80 characters" },
    preview: { type: "boolean", description: "query the preview database that croft preview built (.croft/preview.duckdb) instead of the warehouse" },
  },
  maxPositionals: 1,
  sqlPositionals: true,
}, async () => (await import("./query.ts")).query);

const validate = lazyCommand({
  name: "validate",
  summary: "static checks and a bind check of every SQL asset (with its output columns); never touches the warehouse",
  usage: "croft validate [asset…] [--types] [--hook]",
  options: {
    types: { type: "boolean", description: "also type-check the project's TypeScript with its own tsc --noEmit" },
    hook: { type: "boolean", description: "run as a Claude Code hook: read the edited file from the hook's JSON on stdin, validate that asset and what reads it; errors on stderr with exit 2, warnings to Claude as JSON context on stdout with exit 0, croft's own failures exit 1" },
  },
  humanShowsProblems: true,
}, async () => (await import("./validate.ts")).validate);

const preview = lazyCommand({
  name: "preview",
  summary: "build assets in a sandbox and diff them against the live tables; changes nothing real",
  usage: "croft preview <asset…> [--rows N] [--rebuild]",
  options: {
    rows: { type: "string", value: "N", description: "the input rows a TS transform receives, and the rows an ingest fetches (default 1000)" },
    rebuild: { type: "boolean", description: "build from scratch and compare with the live table (finds incremental drift and out-of-band edits)" },
  },
}, async () => (await import("./preview.ts")).preview);

const logs = lazyCommand({
  name: "logs",
  summary: "console output and errors of a step; --runs lists past runs and steps",
  usage: "croft logs [asset|run-id] [--failed] [--runs] [--follow] [--lines N]",
  options: {
    failed: { type: "boolean", description: "only failed, crashed or interrupted steps" },
    runs: { type: "boolean", description: "list runs and their steps instead of log text" },
    follow: { type: "boolean", description: "keep printing a running step's output until it ends" },
    lines: { type: "string", value: "N", description: "how many of the last lines to show (default 200)" },
  },
  maxPositionals: 1,
}, async () => (await import("./logs.ts")).logs);

const confirm = lazyCommand({
  name: "confirm",
  summary: "carry out a destructive action whose impact was printed; only after the user said yes",
  usage: "croft confirm <token>",
  options: {},
  maxPositionals: 1,
}, async () => (await import("./confirm.ts")).confirm);

const schedule = lazyCommand({
  name: "schedule",
  summary: "turn scheduled runs on or off, pause them, or show when each ingest runs next",
  usage: "croft schedule on|off|status|pause [--for 2h] [--no-os-job]",
  options: {
    for: { type: "string", value: "<dur>", description: "with pause: resume on its own after this long (e.g. 2h, 30m)" },
    "no-os-job": { type: "boolean", description: "with on: record scheduling as on without installing the per-user OS job (croft serve ticks instead)" },
  },
  maxPositionals: 1,
}, async () => (await import("./schedule.ts")).schedule);

const serve = lazyCommand({
  name: "serve",
  summary: "a read-only HTTP query server for apps that steps aside for every write, with the scheduler built in; serve key manages a key per person",
  usage: "croft serve [--host 127.0.0.1] [--port 7447] | croft serve key add <name> | croft serve key list | croft serve key remove <name>",
  options: {
    host: { type: "string", value: "<host>", description: "the address to listen on (default 127.0.0.1; anything else needs an HTTPS proxy in front)" },
    port: { type: "string", value: "<port>", description: "the port to listen on (default 7447)" },
  },
  maxPositionals: 3,
}, async () => (await import("./serve.ts")).serve);

const tick = lazyCommand({
  name: "tick",
  summary: "one scheduler tick for this project: start the due work, then exit (run every minute by croft itself)",
  usage: "croft tick",
  options: {},
  maxPositionals: 0,
  hidden: true,
}, async () => (await import("./tick.ts")).tick);

const rename = lazyCommand({
  name: "rename",
  summary: "rename an asset: its file, table and state together; lists the references to update",
  usage: "croft rename <old> <new>",
  options: {},
  maxPositionals: 2,
}, async () => (await import("./rename.ts")).rename);

const del = lazyCommand({
  name: "delete",
  summary: "move a whole table, or the rows matching --where, to the trash (needs confirmation)",
  usage: `croft delete <asset> [--where "<expr>"] [--no-undo]`,
  options: {
    where: { type: "string", value: "<expr>", description: "delete only the rows where this SQL expression is true" },
    "no-undo": { type: "boolean", description: "keep no copy, and remove the asset's versions already in the trash: croft restore cannot bring the rows back, but for a trash file another machine of a lake still keeps (it is not erasure; croft docs trash)" },
  },
  maxPositionals: 1,
}, async () => (await import("./delete.ts")).del);

const restore = lazyCommand({
  name: "restore",
  summary: "list the trash, or bring a version of an asset back (needs confirmation)",
  usage: "croft restore [asset] [--at <time>]",
  options: {
    at: { type: "string", value: "<time>", description: "the version to restore: its time as croft restore lists it (default: the latest)" },
  },
  maxPositionals: 1,
}, async () => (await import("./restore.ts")).restore);

const backup = lazyCommand({
  name: "backup",
  summary: "copy the warehouse, run history and trash, as one consistent moment, to a new folder (works while croft serve runs)",
  usage: "croft backup [<dir>] [--allow-missing]",
  options: {
    "allow-missing": { type: "boolean", description: "a lake project: keep the backup although the lake has lost files its catalog names, marked incomplete (ask the user first)" },
  },
  maxPositionals: 1,
}, async () => (await import("./backup.ts")).backup);

const maintain = lazyCommand({
  name: "maintain",
  summary: "a lake project: run the lake's maintenance now (expire what the trash does not promise, merge files, clean up); --orphans lists and, after confirmation, deletes files the lake does not own",
  usage: "croft maintain [--dry-run] [--orphans]",
  options: {
    "dry-run": { type: "boolean", description: "say what a pass would expire and keep (or, with --orphans, only list the files) without changing anything" },
    orphans: { type: "boolean", description: "files in the lake's folder that the lake does not own and that are a day old: list them, then delete them only after croft confirm" },
    due: { type: "boolean", hidden: true, description: "only if a pass is due (set by croft tick)" },
  },
  maxPositionals: 0,
}, async () => (await import("./maintain.ts")).maintain);

const moveToLake = lazyCommand({
  name: "move-to-lake",
  summary: "move this project's file warehouse into the lake named by croft.json's lake block (\"enabled\": false): back it up, copy it, prove the copy equal, switch (needs confirmation)",
  usage: "croft move-to-lake",
  options: {},
  maxPositionals: 0,
}, async () => (await import("./move-to-lake.ts")).moveToLake);

const fetchExtensions = lazyCommand({
  name: "fetch-extensions",
  summary: "fetch the DuckDB extension files server mode and lake mode load, from DuckDB's own servers, checked against croft's pinned checksums (the one command that needs the network ahead of time)",
  usage: "croft fetch-extensions [quack|httpfs|ducklake|postgres…] [--all]",
  options: {
    all: { type: "boolean", description: "every extension a mode can load, not only the ones this project's modes need" },
  },
}, async () => (await import("./fetch-extensions.ts")).fetchExtensionsCommand);

const newCmd = lazyCommand({
  name: "new",
  summary: "write a commented, working template for a new asset; --list shows the kinds",
  usage: "croft new api|file|sql|transform <name> [--pagination keyset|cursor|link|page] | croft new --list",
  options: {
    pagination: { type: "string", value: "<style>", description: "for api: keyset (ascending since), cursor (starting_after/has_more), link (Link header) or page (page/per_page)" },
    list: { type: "boolean", description: "list the kinds and pagination styles" },
  },
  maxPositionals: 2,
}, async () => (await import("./new.ts")).newAsset);

export const COMMANDS: readonly Command[] = [
  docs, help, version, init, doctor, validate, preview, run, wait, status, query, describe, context, logs, secrets, confirm,
  schedule, serve, tick, rename, del, restore, backup, maintain, moveToLake, fetchExtensions, newCmd,
];
