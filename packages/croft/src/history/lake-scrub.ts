// What must not leave this machine with its history (history/lake-history.ts, D216): a lake is read by others. Every
// .env value croft knows of is redacted as everywhere else; this is for what it was never told of, the password or the
// signature inside a URL an error or a log quotes.
import type { ProjectEnv } from "../project/env.ts";

const URL_IN_TEXT = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`\\]+/gi;
/** A query parameter of a URL whose value opens something. */
const SECRET_PARAM = /sig|token|secret|passw|pwd|credential|key|auth|policy|jwt|session|^code$/i;
/** The same said outside a URL (a path with its query, a connection string): only names that can mean nothing else. */
const SECRET_PAIR = /\b((?:x-amz-|x-goog-)?(?:password|passwd|pwd|client_secret|secret|access_token|refresh_token|security-token|api_?key|token|signature|credential|sig))=("[^"]*"|'[^']*'|[^\s&;#,"']+)/gi;

/** `text` without the user and password of any URL in it, or the value of any signature or token parameter. */
export function scrubUrls(text: string): string {
  return text
    .replace(URL_IN_TEXT, (url) => url
      .replace(/^([a-z0-9+.-]+:\/\/)[^/?#]*@/i, "$1[redacted]@")
      .replace(/([?&#;])([^=&#;?]*)=([^&#;]+)/g, (all, sep: string, name: string) => (SECRET_PARAM.test(name) ? `${sep}${name}=[redacted]` : all)))
    .replace(SECRET_PAIR, "$1=[redacted]");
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
  return [command, rest].some((text) => scrubUrls(env.redact(text)) !== text);
}
