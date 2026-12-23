// The project's code as a build reads it: every asset loaded and planned. Loading a project is most of what a small
// build costs, so a process keeps it while the files are the same. Only what the files say is kept: the plan is made
// with no catalog, run state, real secret, stub or set time, so nothing of one test is in it for the next. A build's
// rows, warehouse and env are its own.
//
// The TypeScript a build runs is not the kept one: importAnew() evaluates it again for each build, as each
// `croft run` is a process of its own. A token an asset or a lib/ file keeps in a variable starts over, and what it
// reads at its top level (a secret, the time) is that build's.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { bindProject as bindSql, type BoundProject } from "../cli/commands/validate.ts";
import { captureImport, collectingSink, type OutputSink } from "../core/output.ts";
import { discoverAssets } from "../project/discover.ts";
import { parseDotenv, staticSecrets } from "../project/env.ts";
import type { Project } from "../project/root.ts";
import { resolveProject } from "../project/resolve.ts";
import { type LoadedTsAsset, loadTsAsset, scanImportGraph } from "../project/ts-asset.ts";
import { type PlannedStep, planRun, type RunPlan } from "../run/plan.ts";
import { evaluate, hideFrom, newRequests, type Requests, withRequests } from "./sandbox.ts";

export interface ProjectCode {
  plan: RunPlan;
  /** The secrets the project's code declares. */
  declared: string[];
  /** The files the TS assets import, themselves included, as absolute real paths. */
  modules: string[];
  /** Those with a top-level await, which require() cannot run. */
  awaiting: Set<string>;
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

/** Whether require() can run this file: it has no top-level await, in it or in what it imports by a path. */
async function requirable(file: string): Promise<boolean> {
  const built = await Bun.build({ entrypoints: [file], format: "cjs", target: "bun", packages: "external", throw: false });
  return built.success;
}

/** Run these files' top level as the code of `store` (and `time`), what they print going to `sink`. */
async function evaluateAll(store: Requests, files: readonly string[], awaiting: ReadonlySet<string>, sink: OutputSink, time?: number): Promise<void> {
  for (const file of files) await captureImport(sink, () => evaluate(store, file, !awaiting.has(file), time));
}

/** Loading runs the top level of each asset. No build's stub or secret is there for it, so what it does is the same
 *  for all. */
async function load(project: Project): Promise<{ code: ProjectCode; beyond: string[]; beyondSeen: string }> {
  const at = { root: project.root, timezone: project.timezone };
  const sources = [...filesUnder(project.paths.assetsDir), ...filesUnder(project.paths.libDir)]
    .filter((f) => f.endsWith(".ts") || f.endsWith(".js"));
  const named = sources.flatMap((f) => staticSecrets(readFileSync(f, "utf8")));
  const assets = (await discoverAssets(project.root, { assetsDir: project.paths.assetsDir })).assets.filter((a) => a.kind === "ts");
  const modules = [...new Set(assets.flatMap((a) => scanImportGraph(a.path, project.root).files))].map(real);
  const awaiting = new Set<string>();
  for (const file of modules) if (!(await requirable(file))) awaiting.add(file);
  const unanswered = <T>(work: () => Promise<T>): Promise<T> => serially(() => {
    const store = newRequests({ placeholder: LOADING });
    hideFrom(store, [...dotenvNames(project), ...named]);
    return withRequests(store, async () => {
      await evaluateAll(store, modules, awaiting, collectingSink());
      return work();
    });
  });
  const planned = await unanswered(() => planRun({ ...at, selectors: [], catalog: [], isolated: true }));
  // What an asset printed as it loaded here belongs to no build: each prints its own as it imports.
  const plan: RunPlan = { ...planned, steps: planned.steps.map(({ output: _, ...step }) => step) };
  let bound: Promise<BoundProject> | undefined;
  const inside = [project.paths.assetsDir, project.paths.libDir];
  // Code the assets import from elsewhere in the project or a linked package.
  const beyond = modules.filter((f) => !inside.some((dir) => under(dir, f)));
  return {
    beyond, beyondSeen: beyond.map(seen).join("\n"),
    code: {
      plan,
      declared: [...new Set([...named, ...plan.steps.flatMap((s) => s.spec?.secrets ?? [])])],
      modules,
      awaiting,
      bound: () => bound ??= unanswered(async () => {
        const resolved = await resolveProject({ ...at, builtHashes: () => null, isolated: true, keepOutput: true });
        const { order } = resolved.graph;
        const all = resolved.assets.map((a) => a.name);
        return bindSql(resolved.assets, [...order, ...all.filter((n) => !order.includes(n))], new Set(all), [], project.timezone);
      }),
    },
  };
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

/** Run the TypeScript of these steps again, as the code of `store`'s build at `time`. */
export function importAnew(project: Project, code: ProjectCode, steps: readonly PlannedStep[], store: Requests, time: number | undefined): Promise<Map<string, Imported>> {
  return serially(async () => {
    const dirs = [project.paths.assetsDir, project.paths.libDir].map(real);
    const modules = new Set(code.modules);
    for (const file of Object.keys(require.cache)) {
      if (!file.includes("/node_modules/") && (modules.has(file) || dirs.some((dir) => under(dir, file)))) delete require.cache[file];
    }
    const out = new Map<string, Imported>();
    for (const step of steps) {
      const files = scanImportGraph(step.path, project.root).files.map(real);
      const bad = ownClient(files);
      // A refused asset is not run at all.
      const sink = collectingSink();
      if (!bad) await evaluateAll(store, files, code.awaiting, sink, time);
      const loaded = await captureImport(sink, () => loadTsAsset({ name: step.asset, file: step.file, path: step.path }, { root: project.root, timezone: project.timezone }));
      out.set(step.asset, {
        loaded, output: sink.lines,
        ...(bad ? { unstubbable: { package: bad.package, file: relative(real(project.root), bad.file) } } : {}),
      });
    }
    return out;
  });
}

/** The first of OWN_CLIENT these files import. Bun names most of them as built in, so they are read from the text. */
function ownClient(files: readonly string[]): { package: string; file: string } | undefined {
  for (const file of files) {
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    const found = new Bun.Transpiler({ loader: "tsx" }).scanImports(readFileSync(file, "utf8")).find((i) => OWN_CLIENT.test(i.path));
    if (found) return { package: found.path, file };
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
