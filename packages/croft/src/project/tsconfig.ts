// The tsconfig.json (or jsconfig.json) that applies to a folder, with what it extends. Bun reads it to resolve an
// import; croft reads it to know which files decide what an import means, and where a baseUrl path would be.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";

/** The nearest of `names` in `dir` or a folder above it. */
export function nearest(dir: string, names: readonly string[]): string | null {
  for (let cur = dir; ; cur = dirname(cur)) {
    for (const n of names) if (existsSync(join(cur, n))) return join(cur, n);
    if (dirname(cur) === cur) return null;
  }
}

export interface Settings {
  /** Each file of the chain that could be read and its text, the nearest first. */
  files: [path: string, text: string][];
  /** The folder a bare path is looked for in, absolute; null when no file of the chain names one. */
  baseUrl: string | null;
  /** False where one of the chain extends a file that is not there, or a package that is not installed. Bun goes by
   *  the rest, and so does `baseUrl`; what decides an import is then not all here. */
  complete: boolean;
}

/**
 * The settings over `dir`: none is an empty chain. null when one of the chain cannot be parsed. A package is only
 * looked up where `installed` says it is there: asking Bun where one that is not could make it fetch it.
 */
export function settingsOf(dir: string, installed: (specifier: string, from: string) => boolean): Settings | null {
  const out: Settings = { files: [], baseUrl: null, complete: true };
  /** What each file read gives: two of the chain may extend one. */
  const seen = new Map<string, string | null>();
  /** The file `extends` names, or null where it is not to be had. */
  const extended = (e: unknown, from: string): string | null => {
    if (typeof e !== "string") return null;
    if (e.startsWith(".") || isAbsolute(e)) {
      let next = resolve(from, e);
      if (!existsSync(next) || statSync(next).isDirectory()) next = `${next}.json`;
      return existsSync(next) ? next : null;
    }
    if (!installed(e, from)) return null;
    try {
      return Bun.resolveSync(extname(e) ? e : `${e}/tsconfig.json`, from);
    } catch {
      return null;
    }
  };
  /** The baseUrl the file sets, itself or through what it extends. */
  const read = (path: string): string | null => {
    const known = seen.get(path);
    if (known !== undefined) return known;
    seen.set(path, null);
    const text = readFileSync(path, "utf8");
    out.files.push([path, text]);
    const config = looseJson(text) as { extends?: unknown; compilerOptions?: { baseUrl?: unknown } };
    let inherited: string | null = null;
    for (const e of config.extends === undefined ? [] : Array.isArray(config.extends) ? config.extends : [config.extends]) {
      const next = extended(e, dirname(path));
      if (next === null) out.complete = false;
      else inherited = read(next) ?? inherited;
    }
    const own = config.compilerOptions?.baseUrl;
    // Bun reads ${configDir} as the folder of the file that says it (1.3.14, 1.4.5).
    const base = typeof own === "string" ? resolve(dirname(path), own.replace("${configDir}", ".")) : inherited;
    seen.set(path, base);
    return base;
  };
  try {
    const config = nearest(dir, ["tsconfig.json", "jsconfig.json"]);
    if (config) out.baseUrl = read(config);
    return out;
  } catch {
    return null;
  }
}

/** JSON as Bun reads a config file: a byte-order mark, comments and trailing commas, strings left as they are. */
export function looseJson(text: string): unknown {
  const json = text.replace(/^\uFEFF/, "").replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_m, s: string | undefined) => s ?? "")
    .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_m, s: string | undefined) => s ?? "");
  return JSON.parse(json || "{}");
}
