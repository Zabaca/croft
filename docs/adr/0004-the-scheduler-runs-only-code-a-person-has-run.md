# The scheduler runs only code a person has run

Status: accepted. Decided 2026-09-22 (D9, `c9a51cc`); built 2026-09-24 (`862e509`, D77 and D79). Recorded after the fact, 2026-12-13.

The scheduler reads the working tree, so without a gate it would run an ingest an agent is in the middle of editing: a fixture `yield [{ id: 1 }]` would merge over a real row, and a temporary filter would move the cursor past rows never loaded. A tick therefore runs an asset only when its current code hash equals the `approved_code_hash` set by the last successful human-initiated `croft run` or `croft preview` of it; otherwise the asset is held (`SCHEDULE_HELD`). A new asset is held until it has been run once by hand. The same applies to the `secretsFrom` command in `croft.json`, which is code too (D108).

Considered: the scheduler running published snapshots of the last manual run (a second source of truth) and running the working tree ungated (the debugging edits above).

## Consequences

- A hold is a warning, never a failure: the scheduled run succeeds, nothing notifies, and `status` says which asset is held and which command releases it.
- A scheduled run imports a TypeScript asset only when its bundle's hash, computed without running it, is approved, so an edited asset's top-level code never runs unattended.
- The hash covers `lib/` and the project time zone, so one edit in `lib/` holds every asset that imports it, and a time-zone change holds all of them.
