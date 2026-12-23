// What is certain about the table of an asset never built, from its `columns` alone: croft validate binds the SQL
// that reads it against these, and @zabaca/croft/test types made-up rows from them. It is not the whole table: an
// ingest keeps every field its source sends, and a transform every field it yields, so a column absent here may
// still arrive. Callers treat the table as open.
import { declaredOnly } from "../load/cast.ts";
import { RESERVED } from "../load/contract.ts";
import { normalizePins, placeholderType } from "../load/types.ts";
import type { ShadowColumn } from "../sql/bind.ts";
import type { ResolvedAsset } from "./resolve.ts";

export interface DeclaredColumn extends ShadowColumn {
  /** Not in `columns`: a key or cursor column, typed from its name. */
  guessed?: boolean;
}

/** The declared columns of an ingest or TS transform, typed as a run would type them, plus the columns its key and
 *  cursor promise (typed from their names when `columns` does not say) and a file ingest's _file. null for an
 *  asset that declares no `columns`: nothing is known about it. */
export function declaredShape(a: ResolvedAsset): DeclaredColumn[] | null {
  const spec = a.ts?.spec;
  if (!spec || Object.keys(spec.pins).length === 0) return null;
  const pins = normalizePins(spec.pins);
  const out: DeclaredColumn[] = declaredOnly([], pins).map((d) => ({ name: d.column, type: d.target ?? d.existing! }));
  const has = (name: string) => out.some((c) => c.name.toLowerCase() === name.toLowerCase());
  const promised = [...a.key, ...(a.incremental.kind === "cursor" ? [a.incremental.field] : [])];
  for (const name of promised) if (!has(name)) out.push({ name, type: placeholderType(name), guessed: true });
  if (spec.source === "file") out.push({ name: RESERVED.file, type: "VARCHAR" });
  return out;
}
