// What differs on one machine (D214): with CROFT_ENV=server, croft.server.json is laid over croft.json before the
// settings are validated. Objects merge key by key, a list or a plain value replaces, and null removes the key.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { joinPath } from "./json-locate.ts";
import { didYouMean } from "./suggest.ts";

export const ENV_VAR = "CROFT_ENV";

/** The settings file CROFT_ENV selects. */
export interface Overlay { env: string; file: string }

export interface OverlayRefusal { message: string; hint: string }

const ENV_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const IN_DOTENV = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${ENV_VAR}[ \\t]*=[ \\t]*(?:[^\\s"'#]|"[^"\\n]|'[^'\\n])`, "m");

/**
 * The file `env` selects, or null when CROFT_ENV is unset or empty. A refusal when the value names no file croft would
 * read, or when `root`'s .env sets it: croft reads it from the machine's environment only, and ignoring the line would
 * run that machine on croft.json alone.
 */
export function selectOverlay(root: string | null, env: Record<string, string | undefined>): Overlay | null | OverlayRefusal {
  if (root !== null) {
    let dotenv = "";
    try {
      dotenv = readFileSync(join(root, ".env"), "utf8");
    } catch { /* no .env, or one ProjectEnv reports */ }
    if (IN_DOTENV.test(dotenv)) {
      return {
        message: `.env sets ${ENV_VAR}, which croft reads only from the environment of the machine it runs on`,
        hint: `remove ${ENV_VAR} from .env and set it in that machine's environment (the container, the service or the shell)`,
      };
    }
  }
  const name = env[ENV_VAR];
  if (name === undefined || name === "") return null;
  if (!ENV_NAME.test(name) || name === "schema") {
    return {
      message: `${ENV_VAR} is ${JSON.stringify(name.slice(0, 60))}, which names no settings file croft would read`,
      hint: `set ${ENV_VAR} to a short name in lower case, such as "server" for croft.server.json ("schema" is taken), or unset it`,
    };
  }
  return { env: name, file: `croft.${name}.json` };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** `over` laid over `base`. `shared` collects the paths that are an object in both, which still belong to croft.json. */
export function mergeSettings(base: Record<string, unknown>, over: Record<string, unknown>, shared: Set<string>, parent = ""): Record<string, unknown> {
  // Entries, not assignment: a key named "__proto__" must stay a key, for the validator to refuse.
  const out = new Map(Object.entries(base));
  for (const [key, value] of Object.entries(over)) {
    const path = joinPath(parent, key);
    if (value === null) out.delete(key);
    else if (!isObject(value)) out.set(key, value);
    else {
      const under = out.get(key);
      if (isObject(under)) shared.add(path);
      const merged = mergeSettings(isObject(under) ? under : {}, value, shared, path);
      // Removing something from a block croft.json does not have makes no block.
      if (under === undefined && Object.keys(value).length > 0 && Object.keys(merged).length === 0) continue;
      out.set(key, merged);
    }
  }
  return Object.fromEntries(out);
}

/**
 * The nulls of `over` that remove nothing croft has, which a merge would drop unseen: a misspelt "secretsFrom": null
 * would leave the command in place. `keys` are every setting's dotted name; `maps` are the objects whose keys are the
 * user's own, where a null has to name an entry croft.json holds.
 */
export function unknownRemovals(base: unknown, over: Record<string, unknown>, keys: readonly string[], maps: readonly string[],
  parent = ""): { path: string; message: string; hint: string }[] {
  const out: { path: string; message: string; hint: string }[] = [];
  const under = isObject(base) ? base : {};
  for (const [key, value] of Object.entries(over)) {
    const path = joinPath(parent, key);
    if (isObject(value)) out.push(...unknownRemovals(under[key], value, keys, maps, path));
    if (value !== null || path === "$schema") continue;
    if (maps.includes(parent)) {
      if (!(key in under)) {
        out.push({ path, message: `"${path}" is null, which removes an entry croft.json does not have`, hint: `correct the name under "${parent}", or remove the line` });
      }
      continue;
    }
    if (keys.some((k) => k === path || k.startsWith(`${path}.`))) continue;
    const prefix = parent ? `${parent}.` : "";
    const siblings = [...new Set(keys.filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length).split(".")[0]!))];
    const guess = didYouMean(key, siblings);
    out.push({
      path, message: `unknown key "${path}"${guess ? `; did you mean "${joinPath(parent, guess)}"?` : ""}`,
      hint: guess ? `rename "${key}" to "${guess}"` : `remove "${key}" (croft docs config lists every key)`,
    });
  }
  return out;
}
