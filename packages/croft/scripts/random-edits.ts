// Random work on two or three made-up machines that share one local lake, on two real Buns: edits, undos, comment
// edits, copies of one machine's files to another, hand runs, scheduler runs and moves from one Bun to the other.
// It fails when
//   - `croft status` on a machine does not show an edit (its code differs from what built the table),
//   - a scheduler run (`croft run --due`) runs code that was not last run by hand on that machine, or
//   - with every machine on the same files and nothing changing, the scheduler and `croft run` keep rebuilding.
// A hold or an "edited" where nothing changed is not a failure: croft cannot always know.
//
//   bun scripts/random-edits.ts [--seed N] [--ops N] [--machines 2|3] [--bun <path> --bun <path>] [--verbose]
//
// The seed is printed; the same seed, --ops, --machines and Buns do the same things again. Without --bun it takes
// the Bun it runs on and ~/.bun/bin/bun-1.3.14 (or bun-1.4.5). It needs the ducklake and sqlite extensions
// (scripts/fetch-extensions.ts).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { extensionsReady } from "../src/db/extension-dir-testkit.ts";

const { values: opt } = parseArgs({
  options: {
    seed: { type: "string" }, ops: { type: "string", default: "24" }, machines: { type: "string", default: "2" },
    bun: { type: "string", multiple: true }, verbose: { type: "boolean", default: false },
  },
});
const seed = Number(opt.seed ?? Math.floor(Math.random() * 1_000_000));
const OPS = Number(opt.ops);
const COUNT = Number(opt.machines);
const CROFT = join(import.meta.dir, "..", "bin", "croft.mjs");

const ready = extensionsReady(["ducklake", "sqlite"]);
if (!ready.ready) throw new Error(ready.skipReason);

const versionOf = (bun: string) => Bun.spawnSync([bun, "--version"]).stdout.toString().trim();
const candidates = opt.bun ?? [process.execPath, ...["bun-1.3.14", "bun-1.4.5"].map((n) => join(homedir(), ".bun", "bin", n)).filter(existsSync)];
const found = new Map<string, string>();
for (const path of candidates) if (!found.has(versionOf(path))) found.set(versionOf(path), path);
if (found.size < 2) throw new Error(`two Bun versions are needed, and there is ${[...found.keys()].join(", ")}: name them with --bun <path>`);
const buns = [...found].slice(0, 2);

const base = realpathSync(mkdtempSync(join(tmpdir(), "croft-random-edits-")));
/** A folder per Bun holding it as "bun", so that whatever a croft starts is the same one. */
const binDirs = buns.map(([, path], i) => {
  const dir = join(base, `bun${i}`);
  mkdirSync(dir);
  symlinkSync(realpathSync(path), join(dir, "bun"));
  return dir;
});

// mulberry32
let state = seed >>> 0;
const random = () => {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;

// ---------------------------------------------------------------------------------------------------------
// The project: a transform whose own code is four files, each with a value that is its meaning and a comment.

const FILES = ["lib/rel.ts", "lib/sub.ts", "lib/data.json", "assets/doubled.ts"] as const;
type File = (typeof FILES)[number];
interface Text { v: number; c: number }
type Tree = Record<File, Text>;

const render: Record<File, (t: Text) => string> = {
  "lib/rel.ts": (t) => `export const also = 0;\nexport const rel = ${t.v}; // ${t.c}\n`,
  // Imported by a "#subpath" of package.json.
  "lib/sub.ts": (t) => `export const sub = ${t.v}; // ${t.c}\n`,
  // JSON has no comments: its layout changes instead.
  "lib/data.json": (t) => `{"v":${" ".repeat(t.c % 5 + 1)}${t.v}}\n`,
  "assets/doubled.ts": (t) => `import { appendFileSync } from "node:fs";
import { transform } from "@zabaca/croft";
import { sub } from "#sub";
import data from "../lib/data.json";
// A module taken as a whole is printed differently by Bun 1.3.14 and 1.4: the two give this code two hashes.
import * as all from "../lib/rel.ts";
const here = ${t.v};
export default transform({ key: "id", inputs: ["feed"], async *rows({ rows }) {
  appendFileSync("ran.log", JSON.stringify([all.rel, sub, data.v, here]) + "\\n");
  for await (const r of rows("feed")) yield { id: r.id, v: all.rel, names: Object.keys(all).join() };
} });
// ${t.c}
`,
};
/** What the code means: what a run of it writes to ran.log. */
const meaning = (tree: Tree) => JSON.stringify(FILES.map((f) => tree[f].v));

let rebuilt = 0;
let rows = "0";
let fresh = 1;
const next = () => ++fresh;

interface Machine {
  id: string;
  root: string;
  home: string;
  bun: number;
  tree: Tree;
  undo: [File, Text][];
  /** The meaning last run by hand here. */
  approved: string;
}

/** The meaning that built the table, by hand or by a scheduler run, on whichever machine. */
let built = "";
const history: string[] = [];
const say = (what: string) => {
  history.push(what);
  if (opt.verbose) console.log(`  ${what}`);
};

class Failure extends Error {}

function put(m: Machine, file: File, text: Text): void {
  m.tree[file] = text;
  writeFileSync(join(m.root, file), render[file](text));
}

async function croft(m: Machine, ...argv: string[]): Promise<any> {
  // A file written during the build that hashes it is taken as one that may have changed (project/source-hash.ts).
  await Bun.sleep(30);
  const { CLAUDECODE: _c, NODE_ENV: _n, BUN_ENV: _b, ...inherited } = process.env;
  const p = Bun.spawn([join(binDirs[m.bun]!, "bun"), CROFT, ...argv, "--json"], {
    cwd: m.root, stdout: "pipe", stderr: "pipe",
    env: {
      ...inherited, PATH: `${binDirs[m.bun]}:${process.env.PATH}`, HOME: m.home, CROFT_HOME: join(m.home, ".croft"),
      CROFT_EXTENSION_DIR: ready.dir, CROFT_FORBID_OS_JOBS: "1", CROFT_TEST_HARNESS: "1", CROFT_MACHINE_ID: m.id, CROFT_RETRY_DELAYS: "0,0",
    },
  });
  const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (exit !== 0) throw new Error(`${m.id} croft ${argv.join(" ")} exited ${exit}\n${out}\n${err}`);
  return JSON.parse(out);
}

const ran = (m: Machine): string[] => {
  const file = join(m.root, "ran.log");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
};

async function hand(m: Machine): Promise<void> {
  say(`${m.id} on Bun ${buns[m.bun]![0]}: run by hand ${meaning(m.tree)}`);
  await croft(m, "run", "doubled", "--foreground");
  if (ran(m).at(-1) !== meaning(m.tree)) throw new Failure(`a run by hand on ${m.id} ran ${ran(m).at(-1)}, not the files' ${meaning(m.tree)}`);
  m.approved = built = meaning(m.tree);
}

/** `croft run` with nothing named, as a person or cron does it: what is stale is built, approved or not. */
async function runAll(m: Machine): Promise<number> {
  const before = ran(m).length;
  // The rows stay those of the last "new rows", on whichever machine that was.
  writeFileSync(join(m.root, "rows.txt"), rows);
  await croft(m, "run", "--foreground");
  const now = ran(m).slice(before);
  say(`${m.id} on Bun ${buns[m.bun]![0]}: croft run, ${now.length ? `ran ${now.join(" ")}` : "built nothing"}`);
  if (now.length) m.approved = built = meaning(m.tree);
  return now.length;
}

async function tick(m: Machine): Promise<number> {
  const before = ran(m).length;
  await croft(m, "run", "--due");
  const now = ran(m).slice(before);
  say(`${m.id} on Bun ${buns[m.bun]![0]}: scheduler run, ${now.length ? `ran ${now.join(" ")}` : "ran nothing"}`);
  for (const what of now) {
    if (what !== m.approved || what !== meaning(m.tree)) {
      throw new Failure(`UNAPPROVED CODE RAN on ${m.id}: the scheduler ran ${what}; the files are ${meaning(m.tree)} and the last run by hand there was of ${m.approved}`);
    }
    built = what;
  }
  if (now.length) rebuilt++;
  return now.length;
}

async function shown(m: Machine): Promise<void> {
  if (meaning(m.tree) === built) return;
  const status = await croft(m, "status");
  const asset = status.data.assets.find((a: { asset: string }) => a.asset === "doubled");
  say(`${m.id}: status says edited ${asset.edited}`);
  if (!asset.edited) throw new Failure(`AN EDIT IS NOT SHOWN on ${m.id}: the files are ${meaning(m.tree)}, the table was built from ${built}, and status does not say edited`);
}

function move(m: Machine, to = 1 - m.bun): void {
  if (to === m.bun) return;
  m.bun = to;
  say(`${m.id}: now on Bun ${buns[to]![0]}`);
}

function pull(to: Machine, from: Machine): void {
  for (const f of FILES) put(to, f, { ...from.tree[f] });
}

function editValue(m: Machine): void {
  const f = pick(FILES);
  m.undo.push([f, m.tree[f]]);
  put(m, f, { v: next(), c: m.tree[f].c });
  say(`${m.id}: edit ${f}`);
}

function editComment(m: Machine): void {
  const f = pick(FILES);
  m.undo.push([f, m.tree[f]]);
  put(m, f, { v: m.tree[f].v, c: next() });
  say(`${m.id}: comment edit in ${f}`);
}

/** Every machine on one's files and having run them, then comment edits that reach all of them: after each machine
 *  has had its turn at one, the scheduler has nothing more to build. */
async function settle(machines: Machine[]): Promise<void> {
  const from = pick(machines);
  say(`every machine takes ${from.id}'s files and runs them by hand`);
  for (const [i, m] of machines.entries()) {
    move(m, i % 2);
    if (m !== from) pull(m, from);
    await hand(m);
  }
  // Twice: a record made at the first can be what misleads at the second.
  for (let edit = 1; edit <= 2; edit++) {
    editComment(pick([from]));
    for (const m of machines) if (m !== from) pull(m, from);
    for (let round = 1; round <= 3; round++) {
      for (const m of machines) {
        const n = (await tick(m)) + (await runAll(m));
        if (round === 3 && n > 0) throw new Failure(`IT KEEPS REBUILDING: ${m.id} built again in the third round after a comment edit`);
      }
    }
  }
}

async function main(): Promise<void> {
  const machines: Machine[] = [];
  const first = Object.fromEntries(FILES.map((f) => [f, { v: 1, c: 1 }])) as Tree;
  for (let i = 0; i < COUNT; i++) {
    const id = `m${i + 1}`;
    const root = join(base, id, "project");
    const m: Machine = { id, root, home: join(base, id, "home"), bun: i % 2, tree: {} as Tree, undo: [], approved: "" };
    const write = (rel: string, text: string) => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    };
    mkdirSync(m.home, { recursive: true });
    write("croft.json", JSON.stringify({ timezone: "UTC", lake: { catalog: { kind: "sqlite", path: join(base, "lake", "catalog.sqlite") }, dataPath: join(base, "lake", "data") } }));
    write("package.json", JSON.stringify({ type: "module", imports: { "#sub": "./lib/sub.ts" } }));
    write("assets/feed.ts", `import { readFileSync } from "node:fs";\nimport { ingest } from "@zabaca/croft";\nexport default ingest({ key: "id", async *rows() { yield [{ id: 1, at: readFileSync("rows.txt", "utf8") }]; } });\n`);
    write("rows.txt", "0");
    for (const f of FILES) {
      write(f, "");
      put(m, f, { ...first[f] });
    }
    machines.push(m);
  }
  mkdirSync(join(base, "lake"), { recursive: true });
  // Two Buns that print the transform alike would test nothing about moving between them.
  const printed = buns.map((_, i) => Bun.spawnSync([join(binDirs[i]!, "bun"), "build", "assets/doubled.ts", "--target=bun", "--packages=external", "--minify-syntax", "--minify-whitespace"],
    { cwd: machines[0]!.root }).stdout.toString());
  if (!printed[0] || printed[0] === printed[1]) throw new Error(`Bun ${buns[0]![0]} and ${buns[1]![0]} do not print the transform differently`);
  for (const [i, m] of machines.entries()) {
    if (i === 0) await croft(m, "run", "feed", "--foreground");
    await hand(m);
    await croft(m, "schedule", "on", "--no-os-job");
  }

  const ops: [weight: number, run: (m: Machine) => Promise<void> | void][] = [
    [5, async (m) => { editValue(m); await shown(m); }],
    [2, async (m) => { editComment(m); await shown(m); }],
    [2, async (m) => {
      const last = m.undo.pop();
      if (!last) return;
      put(m, ...last);
      say(`${m.id}: undo in ${last[0]}`);
      await shown(m);
    }],
    [2, async (m) => {
      const from = pick(machines.filter((o) => o !== m));
      pull(m, from);
      say(`${m.id}: takes ${from.id}'s files`);
      await shown(m);
    }],
    [2, async (m) => { move(m); await shown(m); }],
    [3, hand],
    [4, async (m) => { await tick(m); }],
    // New rows from upstream make the transform due whatever its code: what holds it then is only that nobody ran it.
    [3, async (m) => {
      const other = pick(machines);
      say(`${other.id}: new rows in feed`);
      writeFileSync(join(other.root, "rows.txt"), (rows = String(next())));
      const before = ran(other).length;
      await croft(other, "run", "feed", "--only", "--foreground");
      if (ran(other).length !== before) throw new Failure(`running feed by hand on ${other.id} also ran the transform`);
      await tick(m);
    }],
  ];
  const total = ops.reduce((n, [w]) => n + w, 0);
  for (let i = 0; i < OPS; i++) {
    let at = random() * total;
    const [, run] = ops.find(([w]) => (at -= w) < 0)!;
    await run(pick(machines));
  }
  await settle(machines);
}

const started = Date.now();
console.log(`random-edits: seed ${seed}, ${OPS} steps, ${COUNT} machines, Bun ${buns.map(([v]) => v).join(" and ")}`);
try {
  await main();
  console.log(`random-edits: seed ${seed} passed in ${Math.round((Date.now() - started) / 1000)} s (${history.length} things done, ${rebuilt} scheduler rebuilds)`);
  rmSync(base, { recursive: true, force: true });
} catch (e) {
  console.error(history.map((h) => `  ${h}`).join("\n"));
  console.error(`random-edits: ${e instanceof Failure ? e.message : (e as Error).stack}`);
  console.error(`again with: bun scripts/random-edits.ts --seed ${seed} --ops ${OPS} --machines ${COUNT}`);
  console.error(`the machines are left in ${base}`);
  process.exitCode = 1;
}
