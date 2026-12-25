// Staleness (DESIGN.md §5 "Versions, staleness and atomicity", §8 "What a code change does"): why an asset
// would run in a bare `croft run`, from the catalog mirror alone (no DuckDB lock), and the warning for an
// asset edited since it last ran.
//
// A transform is stale when it was never built (never_built), when an input changed since it last read all
// of it (input_changed: the input's lastLoadedAt is newer than InputSeen.inputLastLoadedAt, that is null, or
// the input has no InputSeen entry at all; an input that never had rows changes nothing), when an input was
// replaced (input_replaced: the input's lastReplacedAt is newer than what the transform saw), or when its code
// changed (code_changed). Incremental TS transforms are forward-only: new code applies to new rows, so their
// code change is EDITED_SINCE_LAST_RUN, never a reason to run; the rows older code built are redone only by
// `--rebuild`, which the warning names for a human to decide. Ingests are only ever never_built here.
//
// "What the transform saw" of an input is InputSeen.inputLastLoadedAt: the input's version when the transform
// last read all of it. input_replaced compares the input's lastReplacedAt with it, so it clears once the
// transform has read the input again, provided the step records that version as the later of the input's
// last_loaded_at and last_replaced_at: an out-of-band change that no write followed (doctor, a write that
// changed no row) moves last_replaced_at alone, past last_loaded_at.
//
// Unknowns never make an asset stale on their own: an input that is not built, an entry without a code hash
// (none was recorded), an asset whose code does not load. They are for validate and the planner to report;
// here they would only make every run rebuild.
//
// A time zone change (§8): every code hash includes croft.json's timezone, so changing it changes every hash.
// The transforms rebuild (code_changed: ::DATE days move), but no file was edited, so there is no
// EDITED_SINCE_LAST_RUN. resolveProject finds such a change by hashing the unchanged code in the other zones
// (ResolvedAsset.timeZoneChanged), and notes it here by hash pair (noteTimeZoneChange), so a view made without it
// (status, the runner's re-check) knows too. A pair of hashes proves the fact for good: sha256 of the same code in
// two zones.
//
// An engine change (D114, run/engine-change.ts) is the same for SQL assets: their code hash is DuckDB's parse tree, so
// a new DuckDB changes it. resolveProject proves the source unchanged (ResolvedAsset.engineChanged) and notes it here
// by hash pair (noteEngineChange): code_changed, and no EDITED_SINCE_LAST_RUN.
import { problem } from "../core/errors.ts";
import { parseInstant } from "../core/time.ts";
import type { AssetKind, Problem, Reason } from "../core/types.ts";
import type { CatalogAsset } from "../history/catalog.ts";
import type { EngineChange } from "./engine-change.ts";

/** One asset as staleness sees it: the definition's side and the catalog mirror's. */
export interface StaleView {
  asset: string;
  /** Root-relative, for EDITED_SINCE_LAST_RUN. */
  file: string;
  kind: AssetKind;
  /** An incremental TS transform (newRows()): forward-only. */
  incremental: boolean;
  /** The assets it reads (PlannedStep.inputs). */
  inputs: readonly string[];
  /** The code hash now (PlannedStep.codeHash); undefined when the asset does not load. */
  codeHash?: string;
  /** TS: where the code imports its own in a way croft 0.6.0 left out of the hash, what 0.6.0 computed
   *  (LoadedTsAsset.uncounted). */
  uncounted?: string;
  /** Its catalog entry (entry.codeHash is the code it was built with, entry.inputsSeen what it has read); null
   *  when it was never built. */
  entry: CatalogAsset | null;
  /** The catalog entry of each input, by name; null for an input never built. */
  inputEntries: Readonly<Record<string, CatalogAsset | null>>;
  /** The code is what its last build ran, and only the project time zone changed since: the zone it was built in
   *  (ResolvedAsset.timeZoneChanged.from). Optional: a change noted by resolveProject counts too. */
  builtInZone?: string;
  /** The source is what its last build ran, and only DuckDB changed since (ResolvedAsset.engineChanged). Optional: a
   *  change noted by resolveProject counts too. */
  engineChanged?: EngineChange;
}

/** Time zone changes resolveProject found, by `${codeHash now}\n${codeHash built with}`: the zone of the build. */
const zoneChanges = new Map<string, string>();

/** Note that `codeHash` and `builtWith` are the same code hashed in the project's zone now and in `zone`. */
export function noteTimeZoneChange(codeHash: string, builtWith: string, zone: string): void {
  zoneChanges.set(`${codeHash}\n${builtWith}`, zone);
}

/** The zone the asset was built in when its code changed only by the project time zone; null otherwise (unchanged
 *  code, an edit, or unknown). */
export function timeZoneChange(v: Pick<StaleView, "codeHash" | "entry" | "builtInZone">): string | null {
  if (!codeChanged(v)) return null;
  return v.builtInZone ?? zoneChanges.get(`${v.codeHash}\n${v.entry!.codeHash}`) ?? null;
}

/** Engine changes resolveProject found, by `${codeHash now}\n${codeHash built with}`. */
const engineChanges = new Map<string, EngineChange>();

/** Note that `codeHash` and `builtWith` are the same SQL source parsed by two DuckDB engines. */
export function noteEngineChange(codeHash: string, builtWith: string, change: EngineChange): void {
  engineChanges.set(`${codeHash}\n${builtWith}`, change);
}

/** The engines the asset's code hash moved between when only DuckDB changed; null otherwise. */
export function engineChangeOf(v: Pick<StaleView, "codeHash" | "entry" | "engineChanged">): EngineChange | null {
  if (!codeChanged(v)) return null;
  return v.engineChanged ?? engineChanges.get(`${v.codeHash}\n${v.entry!.codeHash}`) ?? null;
}

/** Why the asset is stale, in the order of core/types.ts Reason; empty when it is fresh. */
export function staleReasons(v: StaleView): Reason[] {
  if (!v.entry) return ["never_built"];
  if (v.kind === "ingest") return [];
  const reasons: Reason[] = [];
  if (!(v.kind === "ts" && v.incremental) && codeChanged(v)) reasons.push("code_changed");
  let changed = false;
  let replaced = false;
  for (const input of v.inputs) {
    const e = lookup(v.inputEntries, input);
    if (!e) continue;                                      // not built: nothing to read yet
    const seen = lookup(v.entry.inputsSeen ?? {}, input);
    const version = seen?.inputLastLoadedAt ?? null;
    if (e.lastLoadedAt !== null && (version === null || newer(e.lastLoadedAt, version))) changed = true;
    if (e.lastReplacedAt !== null && seen && version !== null && newer(e.lastReplacedAt, version)) replaced = true;
  }
  if (changed) reasons.push("input_changed");
  if (replaced) reasons.push("input_replaced");
  return reasons;
}

/** What croft 0.7.0 began to count (DESIGN.md D219): said where an asset reads as changed only by that. */
export const NOW_COUNTED = `croft now counts the files it imports as "#…", by its package's name or by a tsconfig baseUrl path`;

/** EDITED_SINCE_LAST_RUN when the asset's code changed since it was built; for an incremental TS transform it
 *  says how many rows older code built. null when unedited, never built, or when only the time zone or DuckDB
 *  changed. */
export function editedProblem(v: StaleView): Problem | null {
  if (!v.entry || !codeChanged(v) || timeZoneChange(v) !== null || engineChangeOf(v) !== null) return null;
  const details = { codeHash: v.codeHash, builtWith: v.entry.codeHash, rows: v.entry.rows };
  const base = { asset: v.asset, file: v.file, details };
  // The table was built under the hash 0.6.0 gave this code, so the upgrade alone may be what changed it.
  const upgrade = v.uncounted === v.entry.codeHash ? ` (or nothing was: ${NOW_COUNTED}, since croft 0.7.0; croft docs EDITED_SINCE_LAST_RUN)` : "";
  if (v.kind === "ts" && v.incremental) {
    // §8: the rows older code built are redone only by a rebuild, which trashes first and asks (it may pay for
    // every row again): named in the message and a human's fix, never a command to run.
    const rows = v.entry.rows;
    const built = `${v.asset} edited since its last run${upgrade}; ${count(rows)} row${rows === 1 ? " was" : "s were"} built by older code`;
    const forward = "an incremental transform applies new code to new input rows only, so paid calls are never repeated implicitly";
    const effect = "the next run processes new input rows with the new code";
    if (rows === 0) return problem("EDITED_SINCE_LAST_RUN", { ...base, message: built, hint: forward, effect });
    const rebuild = `croft run ${v.asset} --rebuild`;
    return problem("EDITED_SINCE_LAST_RUN", {
      ...base,
      message: `${built}; to redo ${rows === 1 ? "it" : "them"}: ${rebuild}`,
      hint: `${forward}; ${rebuild} processes every input row again (its table goes to the trash first, after confirmation)`,
      effect,
      fix: {
        kind: "manual", requiresHuman: true,
        description: `ask the user whether to redo the ${count(rows)} row${rows === 1 ? "" : "s"} built by older code (paid calls may run again for each); only after a yes: ${rebuild}`,
      },
    });
  }
  if (v.kind === "ingest") {
    return problem("EDITED_SINCE_LAST_RUN", {
      ...base,
      message: `${v.asset} edited since its last run${upgrade}`,
      hint: `the next run fetches with the new code; rows already loaded are not refetched: croft run ${v.asset}`,
      fix: { kind: "command", description: `run ${v.asset} with the new code`, command: `croft run ${v.asset}` },
    });
  }
  return problem("EDITED_SINCE_LAST_RUN", {
    ...base,
    message: `${v.asset} edited since its last run${upgrade}; its table still holds what the previous code built`,
    hint: `the next run rebuilds it with the new code: croft run ${v.asset}`,
    fix: { kind: "command", description: `rebuild ${v.asset} with the new code`, command: `croft run ${v.asset}` },
  });
}

/** The code now differs from the code it was built with. Unknown on either side is not a change. */
function codeChanged(v: Pick<StaleView, "codeHash" | "entry">): boolean {
  return v.codeHash !== undefined && v.entry !== null && v.entry.codeHash !== null && v.entry.codeHash !== v.codeHash;
}

/** An entry by asset name: exact, else the one name that matches without regard to case. */
function lookup<T>(map: Readonly<Record<string, T>>, name: string): T | null {
  if (Object.hasOwn(map, name)) return map[name] ?? null;
  const lower = name.toLowerCase();
  const hits = Object.keys(map).filter((k) => k.toLowerCase() === lower);
  return hits.length === 1 ? map[hits[0]!] ?? null : null;
}

/** Whether instant `a` is later than `b` (ISO-8601 with microseconds; text order when either does not parse). */
function newer(a: string, b: string): boolean {
  try {
    return parseInstant(a) > parseInstant(b);
  } catch {
    return a > b;
  }
}

const count = (n: number) => n.toLocaleString("en-US");
