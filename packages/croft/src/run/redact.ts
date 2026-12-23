// Redacting what croft keeps or sends about a run (runs.sqlite, events.ndjson, a webhook). Apart from the runner, so that
// an alert can be redacted and sent when the run engine itself does not load (a missing DuckDB binding).
import { redactProblem } from "../cli/render.ts";
import type { Problem } from "../core/types.ts";
import type { ProjectEnv } from "../project/env.ts";

function isProblem(v: unknown): v is Problem {
  const p = v as Partial<Problem> | null;
  return !!p && typeof p === "object" && typeof p.code === "string" && typeof p.message === "string" && typeof p.severity === "string";
}

/**
 * Redact what a run keeps on disk (runs.sqlite, events.ndjson), the way the CLI redacts its envelope: problems
 * as free text (every .env value), everything else under the data policy (declared secrets and credential-like
 * values), so a .env value like MODE=replace cannot rewrite a step's `behavior`. Codes and statuses stay intact.
 */
export function redactValue<T>(value: T, env: ProjectEnv): T {
  const data = (t: string) => env.redactData(t);
  const text = (t: string) => env.redact(t);
  const walk = (v: unknown): unknown => {
    if (isProblem(v)) return redactProblem(v, text);
    if (typeof v === "string") return data(v);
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
