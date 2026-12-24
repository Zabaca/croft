// What must not leave this machine with its history (history/lake-history.ts, D216): a lake is read by others. Every
// .env value croft knows of is redacted as everywhere else; this is for what it was never told of, the password or the
// signature inside a URL an error or a log quotes.
import type { ProjectEnv } from "../project/env.ts";

const URL_IN_TEXT = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`\\]+/gi;
/** A query parameter of a URL whose value opens something. */
const SECRET_PARAM = /sig|token|secret|passw|pwd|credential|key|auth|policy|jwt|session|^code$/i;
/** A name that can mean nothing but a secret, or holds one that does: DB_PASSWORD, aws_secret_access_key. Not the
 *  counts of a model's tokens. */
const SECRET_WORD = String.raw`(?:password|passwd|pwd|secret|token(?!s|_count|_type|izer)|api[_-]?key|access[_-]?key|private[_-]?key|credential|signature)`;
/** Not what an earlier pass, or ProjectEnv.redact, already took. */
const KEPT = String.raw`(?!\[redacted)`;
/** `name=value` outside a URL (a path with its query, a connection string, a variable); a closing bracket stays. */
const SECRET_PAIR = new RegExp(String.raw`([A-Za-z0-9_.-]*${SECRET_WORD}[A-Za-z0-9_.-]*|\bsig)(\s*=\s*)${KEPT}("[^"]*"|'[^']*'|[^\s&;,"'<>]+?(?=[)\]}]*(?:[\s&;,"'<>]|$)))`, "gi");
/** `"name": "value"`, also as JSON inside a string writes it. */
const SECRET_FIELD = new RegExp(String.raw`(\\*["'][A-Za-z0-9_.-]*${SECRET_WORD}[A-Za-z0-9_.-]*\\*["']\s*:\s*)(\\*["'])${KEPT}[^\n]+?(?=\2)`, "gi");
const SECRET_HEADER = new RegExp(String.raw`\b((?:proxy-)?authorization|x-api-key|api-key|x-auth-token|x-amz-security-token)(\\*["']?\s*[:=]\s*\\*["']?)((?:Bearer|Basic|Token|ApiKey|Digest)\s+)?${KEPT}[^\s"',;}\]\\]+`, "gi");
/** A token after "Bearer" with no header named; it has a digit, which a word of prose has not. */
const BEARER = /\b(Bearer\s+)(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{8,}/g;
const COOKIE = new RegExp(String.raw`\b((?:set-)?cookie)(\\*["']?\s*[:=]\s*\\*["']?)${KEPT}[^\n"'\\]+`, "gi");
/** Keys that are recognised by their own shape, wherever they stand. */
const KEY_SHAPES = new RegExp([
  String.raw`\bsk-[A-Za-z0-9_-]{8,}`, String.raw`\b[rs]k_(?:live|test)_[A-Za-z0-9]{8,}`, String.raw`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`,
  String.raw`\bgh[pousr]_[A-Za-z0-9]{20,}`, String.raw`\bgithub_pat_[A-Za-z0-9_]{20,}`, String.raw`\bglpat-[A-Za-z0-9_-]{20,}`,
  String.raw`\bxox[abprs]-[A-Za-z0-9-]{10,}`, String.raw`\bAIza[0-9A-Za-z_-]{35}`, String.raw`\bya29\.[0-9A-Za-z_-]+`,
  String.raw`\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}`,
].join("|"), "g");
/** The path of an incoming webhook is its password. */
const WEBHOOK_PATH = /(\/\/hooks\.[^/\s"']+\/services\/|\/api\/webhooks\/)[^\s"'?#]+/gi;
/** The cell DuckDB quotes when it cannot read it as a type. */
const CAST_CELL = /((?:Could not (?:convert|cast) [^'"\n]*|invalid (?:date|time|timestamp) field format: ))(["'])[^\n]*?\2(?=\s+(?:to|into)\b|, expected|$)/gim;
/** A URL, or `name=value`, written percent-encoded inside another. */
const ENCODED = /[^\s"'<>&?#]*%(?:3A%2F%2F|3D)[^\s"'<>&#]*/gi;

function urlsAndPairs(text: string): string {
  return text
    .replace(URL_IN_TEXT, (url) => {
      const bare = /^([a-z0-9+.-]+:\/\/)[^/?#]*@/i.test(url)
        ? url.replace(/^([a-z0-9+.-]+:\/\/)[^/?#]*@/i, "$1[redacted]@")
        // A password holding what a URL would encode (/, #, ?): all up to the last @ before a host. `host:443/` is a port.
        : url.replace(/^([a-z0-9+.-]+:\/\/)[^/?#:@[\]]*:(?!\d{1,5}(?:[/?#]|$)).*@(?=[^@/?#]*(?:[/?#]|$))/i, "$1[redacted]@");
      return bare.replace(/([?&#;])([^=&#;?]*)=([^&#;]+)/g, (all, sep: string, name: string) => (SECRET_PARAM.test(name) ? `${sep}${name}=[redacted]` : all));
    })
    .replace(SECRET_PAIR, "$1$2[redacted]");
}

/** Every run of %XX as the text it stands for. */
const decoded = (text: string) => text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
  try {
    return decodeURIComponent(run);
  } catch {
    return run;
  }
});

function scrub(text: string): string {
  const encoded = text.replace(ENCODED, (run) => {
    // A name written plainly before what is encoded stays: next=https%3A%2F%2F…
    const at = run.indexOf("=");
    const name = at >= 0 && at < run.search(/%(?:3A|3D)/i) ? run.slice(0, at + 1) : "";
    const plain = decoded(run.slice(name.length));
    return urlsAndPairs(plain) === plain ? run : `${name}[redacted]`;
  });
  return urlsAndPairs(encoded)
    .replace(SECRET_HEADER, "$1$2$3[redacted]")
    .replace(BEARER, "$1[redacted]")
    .replace(COOKIE, "$1$2[redacted]")
    .replace(SECRET_FIELD, "$1$2[redacted]")
    .replace(KEY_SHAPES, "[redacted]")
    .replace(WEBHOOK_PATH, "$1[redacted]")
    .replace(CAST_CELL, "$1$2[redacted]$2");
}

/** `text` without what reads as a secret though nothing told croft of it (croft docs lake says what this cannot know). */
export function scrubText(text: string): string {
  // JSON may write a URL's slashes escaped.
  const plain = text.includes("\\/") ? text.replaceAll("\\/", "/") : text;
  const out = scrub(plain);
  return out === plain ? text : out;
}

/** A field whose name says what it holds, in a problem's details. */
const SECRET_KEY = /^(?:password|passwd|client_secret|access_token|refresh_token|api[_-]?key|authorization|x-api-key|cookie|set-cookie)$/i;

/** The values of the rows a problem quotes as samples, under `samples` anywhere in `value`. */
function sampleValues(value: unknown, into: Set<string>): Set<string> {
  if (Array.isArray(value)) for (const v of value) sampleValues(v, into);
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (k !== "samples" || !Array.isArray(v)) sampleValues(v, into);
      else for (const s of v) for (const [name, x] of s && typeof s === "object" ? Object.entries(s) : [["value", s]]) {
        if (name !== "row" && (typeof x === "string" || typeof x === "number") && `${x}` !== "") into.add(`${x}`);
      }
    }
  }
  return into;
}

const hidden = (s: unknown): unknown => (s && typeof s === "object" && !Array.isArray(s)
  ? Object.fromEntries(Object.entries(s).map(([k, x]) => [k, k === "row" || x === null ? x : "[redacted]"])) : "[redacted]");

/** A record of a run as a lake may hold it: every text scrubbed, the values of sampled rows out of the samples and out
 *  of whatever quotes them, and a field named for a secret emptied. */
export function scrubRecord<T>(record: T): T {
  // Long enough to be told from the words around it; a shorter one is taken where it is quoted.
  const quoted = [...sampleValues(record, new Set())].sort((a, b) => b.length - a.length)
    .flatMap((v) => [JSON.stringify(v), `'${v}'`, ...(v.length >= 6 ? [v] : [])]);
  const text = (t: string) => scrubText(quoted.reduce((out, q) => out.replaceAll(q, "[redacted]"), t));
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === "string") return key !== undefined && SECRET_KEY.test(key) ? "[redacted]" : text(v);
    if (Array.isArray(v)) return key === "samples" ? v.map(hidden) : v.map((x) => walk(x));
    if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
      const o: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) Object.defineProperty(o, k, { value: walk(x, k), enumerable: true, writable: true, configurable: true });
      return o;
    }
    return v;
  };
  return walk(record) as T;
}

/** `value` with `change` made to every string in it; keys and everything else are kept. */
export function mapStrings<T>(value: T, change: (text: string) => string): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return change(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
      const o: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) Object.defineProperty(o, k, { value: walk(x), enumerable: true, writable: true, configurable: true });
      return o;
    }
    return v;
  };
  return walk(value) as T;
}

/**
 * Whether a confirmation token stays on this machine: its command (a `delete --where` as typed) or its impact holds
 * what would be redacted. The asset's own name is not a secret, though .env may hold the same word.
 */
export function staysHere(c: { command: string; impact: unknown }, env: ProjectEnv): boolean {
  const impact = (typeof c.impact === "string" ? JSON.parse(c.impact) : c.impact) as { asset?: string; downstream?: unknown };
  const asset = impact.asset ?? "";
  const command = c.command.split(" ").filter((word) => word !== asset).join(" ");
  const rest = JSON.stringify({ ...impact, asset: "", downstream: [] });
  return [command, rest].some((text) => scrubText(env.redact(text)) !== text);
}
