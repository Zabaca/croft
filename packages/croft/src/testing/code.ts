// The project's code as a build reads it: every asset loaded and planned. Loading a project is most of what a small
// build costs, so a process keeps it while the files are the same. Only what the files say is kept: the plan is made
// with no catalog, run state, secret, stub or set time, so nothing of one test is in it for the next. A build's rows,
// warehouse and env are its own.
//
// The asset modules themselves are kept by Bun, not here: import() runs a file once per process, so a variable at the
// top of an asset or a lib/ file outlives a build, as it outlives any two imports in one `bun test`.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { bindProject as bindSql, type BoundProject } from "../cli/commands/validate.ts";
import type { Project } from "../project/root.ts";
import { resolveProject } from "../project/resolve.ts";
import { planRun, type RunPlan } from "../run/plan.ts";
import { withRequests } from "./sandbox.ts";

export interface ProjectCode {
  plan: RunPlan;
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

/** Loading runs the top level of each asset. No build's stub answers it, so what it does is the same for all. */
const unanswered = <T>(work: () => Promise<T>): Promise<T> =>
  withRequests({ stub: undefined, unanswered: [], refused: [], thrown: [] }, work);

async function load(project: Project): Promise<{ code: ProjectCode; beyond: string[]; beyondSeen: string }> {
  const at = { root: project.root, timezone: project.timezone };
  const planned = await unanswered(() => planRun({ ...at, selectors: [], catalog: [], isolated: true }));
  // What an asset printed as it loaded belongs to whichever build happened to load it: none is given it.
  const plan: RunPlan = { ...planned, steps: planned.steps.map(({ output: _, ...step }) => step) };
  let bound: Promise<BoundProject> | undefined;
  // Code the assets import from elsewhere in the project or a linked package.
  const inside = [project.paths.assetsDir, project.paths.libDir];
  const beyond = [...new Set(plan.steps.flatMap((s) => s.loaded?.localFiles ?? []))]
    .map((f) => (isAbsolute(f) ? f : join(project.root, f)))
    .filter((f) => !inside.some((dir) => !relative(dir, f).startsWith("..")))
    .sort();
  return {
    beyond, beyondSeen: beyond.map(seen).join("\n"),
    code: {
      plan,
      bound: () => bound ??= unanswered(async () => {
        const resolved = await resolveProject({ ...at, builtHashes: () => null, isolated: true, keepOutput: true });
        const { order } = resolved.graph;
        const all = resolved.assets.map((a) => a.name);
        return bindSql(resolved.assets, [...order, ...all.filter((n) => !order.includes(n))], new Set(all), [], project.timezone);
      }),
    },
  };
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
