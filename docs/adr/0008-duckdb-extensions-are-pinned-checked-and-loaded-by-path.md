# DuckDB extensions are pinned, checked and loaded by path

Status: accepted. Decided 2026-11-01 (D117, `9ade847`); the way files reach the machine replaced 2026-11-04 (D195, `420c87f`, the maintainer's decision, superseding D134 and D135). Recorded after the fact, 2026-12-13.

Server mode and lake mode need DuckDB extensions (quack, httpfs, ducklake, postgres). croft never runs `INSTALL`: `db/extension-pins.ts` holds the sha256 and size of each unpacked file for DuckDB 2.0.0 on each tier-1 platform, generated from DuckDB's own repository over HTTPS, and a mode checks every file against its pin before loading any, then `LOAD`s each by absolute path in a fixed order, before the lockdown. A source test fails on any `INSTALL`, community repository or auto-install setting in croft's code.

D195 settled where the files come from. Considered: 18 optional add-on packages on npm (2 add-ons and 16 per-platform packages), bundling the files in every install (over 100 MB per platform), and fetching each file from DuckDB's own extension server on first need. The third won: the files are DuckDB's, signed and already published, so croft publishes only itself. Because the pin already makes any source as untrusted as the folder, where the bytes come from does not change safety.

## Consequences

- First use of server mode or lake mode needs the network and DuckDB's servers (about 21 MB and 34 MB); `croft fetch-extensions` is the explicit step for a machine that has none, and `$CROFT_EXTENSION_DIR` points at a folder copied in. Plain croft stays offline.
- If DuckDB removed a version's files, the mode would fail with `EXTENSION_FETCH_FAILED`, and the fix would be a newer croft pinning a newer DuckDB.
- Each mode's instance loads only the files that mode names (D118), so which files a project needs depends on which of the two settings it turns on.
