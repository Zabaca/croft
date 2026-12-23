// What differs on one machine (D214): with CROFT_ENV=server, croft.server.json is laid over croft.json before the
// settings are validated. Objects merge key by key, a list or a plain value replaces, and null removes the key.
import { readFileSync } from "node:fs";
import { joinPath } from "./json-locate.ts";
import { join, resolve } from "node:path";
import { didYouMean } from "./suggest.ts";

export const ENV_VAR = "CROFT_ENV";

/** The settings file CROFT_ENV selects. */
export interface Overlay { env: string; file: string }

/** `file`: where the refused value is, null when it is in the environment and no file. */
export interface OverlayRefusal { message: string; hint: string; file: string | null; line?: number; column?: number }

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
    const set = IN_DOTENV.exec(dotenv);
    if (set) {
      return {
        file: ".env", line: dotenv.slice(0, set.index).split("\n").length, column: 1,
        message: `.env sets ${ENV_VAR}, which croft reads only from the environment of the machine it runs on`,
        hint: `remove ${ENV_VAR} from .env and set it in that machine's environment (the container, the service or the shell)`,
      };
    }
  }
  const name = env[ENV_VAR];
  if (name === undefined || name === "") return null;
  if (!ENV_NAME.test(name) || name === "schema") {
    return {
      file: null,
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
 * would leave the command in place. `keys` are every setting's dotted name. `maps` are the objects whose keys are the
 * user's own, each with the fields of an entry: a null entry has to name one croft.json holds, and so has an entry a
 * field is removed from.
 */
export function unknownRemovals(base: unknown, over: Record<string, unknown>, keys: readonly string[],
  maps: Readonly<Record<string, readonly string[]>>, parent = "", entry?: { fields: readonly string[]; held: boolean }): { path: string; message: string; hint: string }[] {
  const out: { path: string; message: string; hint: string }[] = [];
  const under = isObject(base) ? base : {};
  const map = entry ? undefined : maps[parent];
  for (const [key, value] of Object.entries(over)) {
    const path = joinPath(parent, key);
    if (isObject(value)) out.push(...unknownRemovals(under[key], value, keys, maps, path, map ? { fields: map, held: key in under } : undefined));
    if (value !== null || path === "$schema") continue;
    if (map || (entry && !entry.held && entry.fields.includes(key))) {
      if (!(key in under)) {
        out.push({ path, message: `"${path}" is null, which removes an entry croft.json does not have`, hint: `correct the name, or remove the line` });
      }
      continue;
    }
    const prefix = parent ? `${parent}.` : "";
    const siblings = entry ? [...entry.fields] : [...new Set(keys.filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length).split(".")[0]!))];
    if (entry ? entry.fields.includes(key) : keys.some((k) => k === path || k.startsWith(`${path}.`))) continue;
    const guess = didYouMean(key, siblings);
    out.push({
      path, message: `unknown key "${path}"${guess ? `; did you mean "${joinPath(parent, guess)}"?` : ""}`,
      hint: guess ? `rename "${key}" to "${guess}"` : `remove "${key}" (croft docs config lists every key)`,
    });
  }
  return out;
}

const object = (v: unknown): Record<string, unknown> => (isObject(v) ? v : {});

/**
 * The settings by which `merged` names another warehouse than `base` does (empty: the same one). The names of a warehouse
 * are its file, lake on or off, the catalog's database and the bucket's name and folder. The catalog's host and the
 * store's endpoint are addresses: one of the two changed is the same lake reached by another name (an address inside a
 * cluster), both changed is another Postgres and another store. `path` resolves a folder or file setting.
 */
export function otherWarehouse(base: unknown, merged: unknown, defaultDatabase: string, path: (v: string) => string): string[] {
  const a = object(base), b = object(merged);
  const out: string[] = [];
  const file = (c: Record<string, unknown>) => path(typeof c.database === "string" ? c.database : defaultDatabase);
  if (file(a) !== file(b)) out.push("database");
  const lake = (c: Record<string, unknown>) => (isObject(c.lake) && c.lake.enabled !== false ? c.lake : null);
  const [from, to] = [lake(a), lake(b)];
  if (!from && !to) return out;
  if (!from || !to) return [...out, "lake.enabled"];
  const [fromCatalog, toCatalog, fromBucket, toBucket] = [object(from.catalog), object(to.catalog), object(from.bucket), object(to.bucket)];
  const folder = (v: unknown) => (typeof v === "string" ? v.replace(/\/+$/, "") : v);
  const local = (v: unknown) => (typeof v === "string" ? path(v) : v);
  const names: [string, unknown, unknown][] = [
    ["lake.catalog.kind", fromCatalog.kind, toCatalog.kind],
    ["lake.catalog.database", fromCatalog.database, toCatalog.database],
    ["lake.catalog.path", local(fromCatalog.path), local(toCatalog.path)],
    ["lake.bucket.name", fromBucket.name, toBucket.name],
    ["lake.bucket.folder", folder(fromBucket.folder), folder(toBucket.folder)],
    ["lake.dataPath", local(from.dataPath), local(to.dataPath)],
  ];
  out.push(...names.filter(([, x, y]) => x !== y).map(([name]) => name));
  const host = fromCatalog.host !== toCatalog.host || (fromCatalog.port ?? 5432) !== (toCatalog.port ?? 5432);
  if (host && fromBucket.endpoint !== toBucket.endpoint) out.push("lake.catalog.host", "lake.bucket.endpoint");
  return out;
}
