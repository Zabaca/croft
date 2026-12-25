// The project's code as a build reads it: every asset loaded and planned. Loading a project is most of what a small
// build costs, so a process keeps it while the files are the same. Only what the files say is kept: the plan is made
// with no catalog, run state, real secret, stub or set time, so nothing of one test is in it for the next. A build's
// rows, warehouse and env are its own.
//
// The TypeScript a build runs is not the kept one: importAnew() evaluates it again for each build, as each
// `croft run` is a process of its own. A token an asset or a lib/ file keeps in a variable starts over, and what it
// reads at its top level (a secret, the time) is that build's.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { bindProject as bindSql, type BoundProject } from "../cli/commands/validate.ts";
import { CroftError } from "../core/errors.ts";
import { captureOutput, collectingSink, type OutputSink } from "../core/output.ts";
import { discoverAssets } from "../project/discover.ts";
import { parseDotenv, staticSecrets } from "../project/env.ts";
import { lakeSecretNames } from "../project/lake-config.ts";
import { afterSecretNames, alertSecretNames, loadProject, type Project } from "../project/root.ts";
import { resolveProject } from "../project/resolve.ts";
import { importsIn, type LoadedTsAsset, loadTsAsset, scanImportGraph, type Unimportable } from "../project/ts-asset.ts";
import { type PlannedStep, planRun, type RunPlan } from "../run/plan.ts";
import { hideFrom, isKey, newRequests, type Requests, runNow, withRequests } from "./sandbox.ts";

export interface ProjectCode {
  plan: RunPlan;
  /** The secrets the project's code declares, and those croft.json's settings name. */
  declared: string[];
  /** A secret may be declared through something other than a string, so what files spell is hidden where they run. */
  indirect: boolean;
  /** Why the kit hides `name` from asset code, in words for a failure. */
  why(name: string): string | undefined;
  /** The files of the project that are never run here, for a top-level await in them or in what they import: each
   *  with the file that has it, root-relative. */
  awaits: ReadonlyMap<string, string>;
  /** Why an asset file may not be imported: one of `awaits`. */
  unimportable: Unimportable;
  /** The bind check of every SQL asset over the declared columns (`croft validate` with nothing built). */
  bound(): Promise<BoundProject>;
}

interface Kept {
  /** The files of assets/ and lib/, croft.json and package.json, as they were when this was loaded. */
  files: string;
  code: Promise<{ code: ProjectCode; beyond: string[]; beyondSeen: string }>;
}

const kept = new Map<string, Kept>();

/** A file's place and content, for comparing. */
const seen = (path: string): string => {
  try {
    return `${path}\0${Bun.hash(readFileSync(path))}`;
  } catch {
    return `${path}\0missing`;
  }
};

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.name === "node_modules" ? [] : e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]);
}

/** Every name set in a .env file of the project, or of the folder bun was started in: bun test puts their values in
 *  process.env. */
export function dotenvNames(project: Project): string[] {
  return [...new Set([project.root, process.cwd()].flatMap((dir) => {
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((f) => f === ".env" || f.startsWith(".env.")).flatMap((f) => {
      try {
        return [...parseDotenv(readFileSync(join(dir, f), "utf8")).values.keys()];
      } catch {
        return [];
      }
    });
  }))];
}

/** What a hidden name reads as while the project is loaded, when there is no test yet to give a value: set, and a
 *  URL, so that code which checks for either at its top level still loads. */
const LOADING = "https://hidden.invalid";

/** One import of project code at a time: a build's assets share one copy of the files they both import, as in a run. */
let importing: Promise<unknown> = Promise.resolve();

function serially<T>(work: () => Promise<T>): Promise<T> {
  const done = importing.then(work);
  importing = done.catch(() => {});
  return done;
}

/** The files with a top-level await among these and what they import, packages included. */
async function awaitsIn(files: readonly string[]): Promise<string[]> {
  const errors = async (format: "cjs" | "esm") => {
    const built = await Bun.build({ entrypoints: [...files], format, target: "bun", external: ["@zabaca/croft"], throw: false });
    return built.logs.filter((l) => /\bawait\b/.test(l.message)).map((l) => l.position?.file ?? files[0]!);
  };
  // CommonJS has no top-level await. An await that may stand nowhere is an error in a module too.
  const found = await errors("cjs");
  if (!found.length) return [];
  const broken = new Set(await errors("esm"));
  return [...new Set(found.filter((file) => !broken.has(file)))];
}

/** Which of these files of the project reach a top-level await in one of its own, and the files of packages that have
 *  one. require() runs neither (Bun 1.3.14 crashes on the import that follows the try). */
async function topLevelAwaits(files: readonly string[]): Promise<{ own: Map<string, string>; packages: string[] }> {
  const own = new Map<string, string>();
  const packages = new Set<string>();
  // One build of all says whether any is worth a build of each.
  if (!files.length || !(await awaitsIn(files)).length) return { own, packages: [] };
  for (const file of files) {
    for (const at of await awaitsIn([file])) {
      if (at.split(sep).includes("node_modules")) packages.add(at);
      else if (at === file || !own.has(file)) own.set(file, at);
    }
  }
  return { own, packages: [...packages] };
}

/** Why a build that needs `file`, which reaches the top-level await in `at`, fails. */
export const awaitRefusal = (file: string, at: string): { message: string; hint: string } => ({
  message: `${file} cannot be built in a test: ${at} has a top-level await, which runs as the file is imported, where a test cannot stand in for the network, the keys or the time`,
  hint: "await inside rows() (or the function that needs it) instead: keep what was fetched in a variable at the top, `let cached;`, and `cached ??= await load()` in rows()",
});

/** Run the top level of these files, but for those that await, as the code of `store` (and `time`), what they print
 *  going to `sink`. Without a pause: they have run when this returns. */
function requireAll(store: Requests, files: readonly string[], awaits: ReadonlyMap<string, string>, sink: OutputSink, time?: number): void {
  captureOutput(sink, () => {
    for (const file of files) if (!awaits.has(file)) runNow(store, file, time);
  });
}

/** As which the text of a code file is parsed: JSX is taken in a .js too. */
const loaderOf = (file: string): "ts" | "tsx" => (/\.[mc]?ts$/.test(file) ? "ts" : "tsx");

/** The files that relative imports of these lead to beyond them: scanImportGraph does not follow one out of the
 *  project folder, and what is there can still give a spec its secrets. */
function outsideOf(files: readonly string[]): string[] {
  const all = [...files];
  const seen = new Set(all);
  for (const file of all) {
    if (!/\.[mc]?[jt]sx?$/.test(file)) continue;
    try {
      for (const { path } of importsIn(loaderOf(file), readFileSync(file, "utf8"))) {
        if (!/^(\.\.?(\/|$)|\/)/.test(path)) continue;
        const to = real(Bun.resolveSync(path, dirname(file)));
        if (seen.has(to) || to.split(sep).includes("node_modules")) continue;
        seen.add(to);
        all.push(to);
      }
    } catch {
      // Not to be read or followed: the import of it says so.
    }
  }
  return all.slice(files.length);
}

/** Every string a source spells that could name a variable, as `const KEY = "SHOP_TOKEN"` does. */
const SPELLED = /(["'`])([A-Za-z_][\w.-]*)\1/g;
export const spelledIn = (files: readonly string[]): string[] =>
  [...new Set(files.flatMap((f) => [...readFileSync(f, "utf8").matchAll(SPELLED)].map((m) => m[2]!)))];

/** The code of a file without its comments and types; the file as it is where it does not parse. */
function bare(file: string): string {
  const source = readFileSync(file, "utf8");
  try {
    return new Bun.Transpiler({ loader: file.endsWith("x") ? "tsx" : "ts" }).transformSync(source);
  } catch {
    return source;
  }
}

/** A `secrets` list of plain strings, whose names are read off the text. */
const PLAIN_SECRETS = /\bsecrets["']?\s*:\s*\[\s*(?:(["'`])[A-Za-z_][\w.-]*\1\s*,?\s*)*\](?=\s*[,}])/g;
/** A string or a regular expression in what the transpiler prints (or in a JSON file). */
const LITERALS = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`|(?<=(?:^|[(,=:[!&|?{};+\-*%<>~^]|\b(?:return|typeof|case|of|in|delete|void|throw|new|else|do|yield|await))[ \t]*)\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\//gm;
/** The code with what strings and regular expressions say taken out, but for a string that is only "secrets": a key. */
const codeOnly = (code: string): string => code.replace(LITERALS, (s) => s.startsWith("/") ? "/./" : s.slice(1, -1) === "secrets" ? s : `""`);

/** Any other place a spec's `secrets` could come from. Read in what the transpiler prints, without what its strings
 *  say (codeOnly):
 *  - a key or a name: `secrets: KEYS`, `[KEY]`, `{ secrets }`, `"secrets",`, `get secrets()`, `as secrets`;
 *  - a member assigned, added to or handed on with more: `.secrets =`, `??=`, `["secrets"].push(`,
 *    `for (spec.secrets of`, `push.call(spec.secrets, KEY)`. One only read cannot make a list;
 *  - anything a module exports under the name, since a spec may spread the module.
 *  Missing a form shows a test file's top level a real key; taking one too many only hides a variable while the files
 *  load. Not seen, so that the build is refused after the top level has read the key: a key computed from a variable
 *  or a sum (`spec[k]`), a list added to under another name (`const l = spec.secrets`), and names written in no quotes
 *  (Object.keys, an enum, a split string, a YAML list). */
const OTHER_SECRETS = new RegExp([
  /(?:^|[{,;[*:]|\((?=\s*["'`])|\b(?:get|set|static|accessor|async|as)\b)\s*["'`]?secrets\b["'`]?\]?\s*(?:[:,}(]|=(?![=>])|\?\?=|\|\|=|&&=|from\b)/,
  /(?:\.\s*secrets\b|\[\s*["'`]secrets["'`]\s*\])\s*(?:\[[^\]\n]*\]\s*=(?!=)|=(?![=>])|\?\?=|\|\|=|&&=|\+=|\??\.\s*(?:push|unshift|splice)\b|of\b)/,
  /\.\s*secrets\b\s*,/,
  /\bexport\s+(?:(?:const|let|var)\b[^;=]*|(?:async\s+)?function\b\s*\*?\s*|class\s+)\bsecrets\b/,
  /,\s*secrets\s*;/,
].map((r) => r.source).join("|"), "m");

/** Those of `names` that the environment has a value under. */
export const inEnvironment = (names: readonly string[]): string[] => names.filter((name) => process.env[name] !== undefined);

/** The secrets croft.json's own settings name (the lake's, the alerts', `after`'s). No asset code has a use for the real
 *  ones in a test. */
function settingsSecrets(root: string): string[] {
  const config = loadProject({ root, env: {} }).config;
  return [...[config.lake, config.idleLake].flatMap((lake) => lake ? lakeSecretNames(lake) : []), ...alertSecretNames(config), ...afterSecretNames(config)];
}

/** Fail for a secret an asset declares and whose real value its top level could read as it ran: one in the environment
 *  whose name was not among `hidden`, being put together by the code or coming from a package. */
export function refuseUnseen(plan: RunPlan, hidden: ReadonlySet<string>): void {
  for (const step of plan.steps) {
    const name = inEnvironment(step.spec?.secrets ?? []).find((n) => isKey(n) && !hidden.has(n));
    if (name === undefined) continue;
    throw new CroftError("ASSET_INVALID", {
      message: `${step.asset} declares the secret ${name}, and the test kit could not tell that from the code before the file's top level ran, so it is not built`,
      hint: `write the list in the asset as plain strings: secrets: ["${name}"]`,
      asset: step.asset, file: step.file,
    });
  }
}

/** Loading runs the top level of each asset. No build's stub or secret is there for it, so what it does is the same
 *  for all. */
async function load(project: Project): Promise<{ code: ProjectCode; beyond: string[]; beyondSeen: string }> {
  const at = { root: project.root, timezone: project.timezone };
  const sources = [...filesUnder(project.paths.assetsDir), ...filesUnder(project.paths.libDir)]
    .filter((f) => f.endsWith(".ts") || f.endsWith(".js"));
  const assets = (await discoverAssets(project.root, { assetsDir: project.paths.assetsDir })).assets.filter((a) => a.kind === "ts");
  const modules = [...new Set(assets.flatMap((a) => scanImportGraph(a.path, project.root).files))].map(real);
  const found = await topLevelAwaits(modules);
  // A name declared through a constant is known only once the top level has run, which is too late for that run. So
  // where one may be, whatever the sources spell, and the environment has under that name, is hidden while they load.
  // Where every list is of plain strings, nothing else of the environment is touched.
  const inProject = [...new Set([...sources.map(real), ...modules])];
  const files = [...inProject, ...outsideOf(inProject)];
  // The plain lists of every one of them: a list can be in a helper beside assets/ and lib/, or in a JSON file.
  const named = files.flatMap((f) => staticSecrets(readFileSync(f, "utf8")));
  const odd = files.find((f) => OTHER_SECRETS.test(codeOnly(bare(f).replace(PLAIN_SECRETS, ""))));
  const indirect = odd !== undefined;
  const settings = settingsSecrets(project.root);
  const early = [...dotenvNames(project), ...settings, ...named, ...(indirect ? inEnvironment(spelledIn(files)) : [])];
  // A package's await is waited out before anything require()s a file that imports it.
  await Promise.allSettled(found.packages.map((file) => import(file)));
  const awaits = new Map([...found.own].map(([file, at]) => [file, relative(real(project.root), at)]));
  const unimportable = (path: string) => {
    const at = awaits.get(real(path));
    return at === undefined ? undefined : awaitRefusal(relative(real(project.root), real(path)), at);
  };
  const unanswered = <T>(work: () => Promise<T>): Promise<T> => serially(() => {
    const store = newRequests({ placeholder: LOADING });
    hideFrom(store, early);
    return withRequests(store, async () => {
      requireAll(store, modules, awaits, collectingSink());
      return work();
    });
  });
  const plan = await unanswered(() => planOf(at, unimportable));
  refuseUnseen(plan, new Set(early));
  let bound: Promise<BoundProject> | undefined;
  const inside = [project.paths.assetsDir, project.paths.libDir];
  // Code the assets import from elsewhere in the project or a linked package.
  const beyond = modules.filter((f) => !inside.some((dir) => under(dir, f)));
  return {
    beyond, beyondSeen: beyond.map(seen).join("\n"),
    code: {
      plan,
      declared: [...new Set([...named, ...settings, ...plan.steps.flatMap((s) => s.spec?.secrets ?? [])])],
      indirect,
      why: (name) => {
        const rel = (file: string) => relative(real(project.root), file);
        if (dotenvNames(project).includes(name)) return "a .env file sets it";
        if (settings.includes(name)) return "croft.json's own settings name it";
        const lists = files.find((f) => staticSecrets(readFileSync(f, "utf8")).includes(name));
        if (lists) return `${rel(lists)} lists it under "secrets"`;
        if (odd) return `${rel(odd)} may set "secrets" from something other than plain strings, so what the code spells is hidden`;
        return undefined;
      },
      awaits,
      unimportable,
      bound: () => bound ??= unanswered(async () => {
        const resolved = await resolveProject({ ...at, builtHashes: () => null, isolated: true, keepOutput: true, unimportable });
        const { order } = resolved.graph;
        const all = resolved.assets.map((a) => a.name);
        return bindSql(resolved.assets, [...order, ...all.filter((n) => !order.includes(n))], new Set(all), [], project.timezone);
      }),
    },
  };
}

/** Every asset, as a first `croft run` would plan it. */
async function planOf(at: { root: string; timezone: string }, unimportable: Unimportable): Promise<RunPlan> {
  const plan = await planRun({ ...at, selectors: [], catalog: [], isolated: true, unimportable });
  // What an asset printed as it loaded here belongs to no build: each prints its own as it imports.
  return { ...plan, steps: plan.steps.map(({ output: _, ...step }) => step) };
}

const under = (dir: string, file: string): boolean => {
  const path = relative(dir, file);
  return !path.startsWith("..") && !isAbsolute(path);
};

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** Packages whose requests do not go through fetch, node:http or a socket the kit can see: Bun answers each with its
 *  own client. */
const OWN_CLIENT = /^(node-fetch|undici|cross-fetch|isomorphic-fetch|isomorphic-unfetch|ws|node:http2|http2)(\/|$)/;

export interface Imported {
  loaded: LoadedTsAsset;
  /** What it printed as it was imported. */
  output: string[];
  /** A package among its imports that no test can answer, and the file that imports it. */
  unstubbable?: { package: string; file: string };
}

/**
 * Run the TypeScript of these steps again, as the code of `store`'s build at `time`. With `replan`, also plan the
 * project again from what loaded: the kept plan has nothing of an asset that did not load with a stand-in for each
 * key and no stub (no inputs, key or checks), and this one has, when it loads with the build's.
 */
export function importAnew(project: Project, code: ProjectCode, steps: readonly PlannedStep[], store: Requests, time: number | undefined,
  replan: boolean): Promise<{ imported: Map<string, Imported>; plan?: RunPlan }> {
  return serially(async () => {
    const wanted = steps.map((step) => {
      const files = scanImportGraph(step.path, project.root).files.map(real);
      return { step, files, bad: ownClient(files), sink: collectingSink() };
    });
    // A refused asset is not run at all.
    const run = wanted.filter((w) => !w.bad);
    const files = [...new Set(run.flatMap((w) => w.files))].filter((file) => !code.awaits.has(file));
    // Without a pause from here to the last file run: while a file is out of the cache, an await import() in
    // the code of a build that is running would run it in no build's context, with the real keys. For the same
    // reason only the files that run again here are taken out.
    for (const file of files) delete require.cache[file];
    for (const w of run) requireAll(store, w.files, code.awaits, w.sink, time);
    const out = new Map<string, Imported>();
    for (const { step, bad, sink } of wanted) {
      const loaded = await captureOutput(sink, () => loadTsAsset({ name: step.asset, file: step.file, path: step.path }, { root: project.root, timezone: project.timezone }, { isolated: true }));
      out.set(step.asset, {
        loaded, output: sink.lines,
        ...(bad ? { unstubbable: { package: bad.package, file: relative(real(project.root), bad.file) } } : {}),
      });
    }
    // Here, before another build runs these files again: the plan's imports find them as they are now.
    return { imported: out, ...(replan ? { plan: await planOf({ root: project.root, timezone: project.timezone }, code.unimportable) } : {}) };
  });
}

/** The first of OWN_CLIENT these files import. Bun names most of them as built in, so they are read from the text. */
function ownClient(files: readonly string[]): { package: string; file: string } | undefined {
  for (const file of files) {
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    try {
      const found = importsIn(loaderOf(file), readFileSync(file, "utf8")).find((i) => OWN_CLIENT.test(i.path));
      if (found) return { package: found.path, file };
    } catch {
      // A file that does not parse fails the load of the assets that import it, and no others.
    }
  }
  return undefined;
}

export async function projectCode(project: Project): Promise<ProjectCode> {
  const files = [project.paths.config, join(project.root, "package.json"),
    ...[...filesUnder(project.paths.assetsDir), ...filesUnder(project.paths.libDir)].sort()].map(seen).join("\n");
  const have = kept.get(project.root);
  if (have && have.files === files) {
    const { code, beyond, beyondSeen } = await have.code;
    if (beyond.map(seen).join("\n") === beyondSeen) return code;
    if (kept.get(project.root) === have) kept.delete(project.root);
    return projectCode(project);
  }
  // Kept before it is loaded, so builds that start together load it once.
  const mine: Kept = { files, code: load(project) };
  kept.set(project.root, mine);
  try {
    return (await mine.code).code;
  } catch (e) {
    if (kept.get(project.root) === mine) kept.delete(project.root);
    throw e;
  }
}
