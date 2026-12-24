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
  /** Each file of the chain and its text, the nearest first. */
  files: [path: string, text: string][];
  /** The folder a bare path is looked for in, absolute; null when no file of the chain names one. */
  baseUrl: string | null;
}

/**
 * The settings over `dir`: none is an empty chain. null when one of the chain cannot be read, or extends a package that
 * is not installed (`installed` says): asking Bun where that is could make it fetch the package.
 */
export function settingsOf(dir: string, installed: (specifier: string, from: string) => boolean): Settings | null {
  const out: Settings = { files: [], baseUrl: null };
  const seen = new Set<string>();
  /** The baseUrl the file sets, itself or through what it extends; undefined when it cannot be followed. */
  const read = (path: string): string | null | undefined => {
    if (seen.has(path)) return null;
    seen.add(path);
    const text = readFileSync(path, "utf8");
    out.files.push([path, text]);
    // JSON with comments and trailing commas, strings left as they are.
    const json = text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_m, s: string | undefined) => s ?? "")
      .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_m, s: string | undefined) => s ?? "");
    const config = JSON.parse(json || "{}") as { extends?: unknown; compilerOptions?: { baseUrl?: unknown } };
    let inherited: string | null = null;
    for (const e of config.extends === undefined ? [] : Array.isArray(config.extends) ? config.extends : [config.extends]) {
      if (typeof e !== "string") return undefined;
      let next: string;
      if (e.startsWith(".") || isAbsolute(e)) {
        next = resolve(dirname(path), e);
        if (!existsSync(next) || statSync(next).isDirectory()) next = `${next}.json`;
      } else {
        if (!installed(e, dirname(path))) return undefined;
        next = Bun.resolveSync(extname(e) ? e : `${e}/tsconfig.json`, dirname(path));
      }
      const of = read(next);
      if (of === undefined) return undefined;
      inherited = of ?? inherited;
    }
    const own = config.compilerOptions?.baseUrl;
    return typeof own === "string" ? resolve(dirname(path), own) : inherited;
  };
  try {
    const config = nearest(dir, ["tsconfig.json", "jsconfig.json"]);
    if (!config) return out;
    const base = read(config);
    if (base === undefined) return null;
    out.baseUrl = base;
    return out;
  } catch {
    return null;
  }
}
