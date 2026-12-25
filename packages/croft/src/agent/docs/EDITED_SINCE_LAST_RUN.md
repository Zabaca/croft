# EDITED_SINCE_LAST_RUN: the asset's code changed since its table was built (warning)

croft status and croft context report an asset whose code changed since its last run: its file, the code of the
project it imports (however it names it: a relative path, a "#subpath", a tsconfig alias), or croft.json's
timezone. Whitespace and comments do not count. Its table still holds what the
older code made.

A new DuckDB alone is not an edit. An SQL asset's code hash is a hash of DuckDB's parse tree, so croft 0.4's
upgrade to DuckDB 2.0 gave every SQL asset a new one. When the file is the one that was built, the next run rebuilds
it once ("DuckDB upgraded (1.5.5 → 2.0.0)") and this warning does not appear. A build croft 0.3 recorded counts as
unedited only when the file is not newer than that build: one checked out again since (git sets the file's time)
reads as edited, and the next run rebuilds it all the same.

A new Bun alone is not an edit either. croft records what each TypeScript code hash was made from, and when the
files and what each import loads are the same and only Bun prints them otherwise, it keeps the old hash. It can
only tell with a record made before the Bun upgrade: upgrade croft first, then on each machine croft status and
croft run once, then upgrade Bun. Read the status before that run: an asset it shows as edited runs with the code
as it now is, and a full-refresh transform rebuilds, paid calls included. Moving both at once, or Bun first, leaves
nothing to compare with: every asset the two Buns print differently reads as edited once, though nothing was
edited, and croft run <asset> clears it.

In a lake shared by two Buns, a comment edit may make the machine on the other Bun than the one that built the table
rebuild it once; then both agree. Keep the machines' files the same: two Buns whose files differ, in comments only too,
can rebuild by turns.

It also reads as edited after a Bun upgrade, and croft run <asset> clears it, where croft cannot tell what the
code was made from:

- a macro, or an import attribute other than the ones that say how to read a file (type "json", "jsonc", "toml",
  "yaml", "text", "file");
- an import() or require() of a computed name;
- an import that nothing uses, which looks like a macro: write import type for a type;
- an import croft cannot follow, such as a "#..." entry that names a package that is not installed;
- a tsconfig.json or package.json that changed while the croft command that ran the asset was running.

**After an upgrade to croft 0.7.0 an asset can read as edited with nothing edited.** It imports the project's own code
by a "#subpath" of package.json, by the project's own package name, or by a bare path a tsconfig baseUrl finds, which
croft 0.6.0 and older left out of the code hash. Check those files (croft cannot tell whether one changed since the
last run), then croft run <asset>.

**Edits croft does not see.** Nothing says these changed, and the scheduler runs them without a run by hand:

- what a file imports, where that file is imported by a "#subpath", the package's own name or a baseUrl path and
  either uses a macro or is one Bun cannot build by itself (a .cjs with a return outside a function): the file's own
  text counts, what it imports does not;
- in a file reached through require.resolve or import.meta.resolve;
- in a linked local package whose "exports" give require() another file than import, when it is loaded by require();
- behind a "#..." entry of package.json with a target that names a package that is not installed;
- behind a baseUrl that only a package a tsconfig extends sets, where that package is not installed;
- a new version of an installed package that only require() loads.

Run such an asset by hand after editing those.

What the next run does depends on the kind of asset:

- An SQL asset or a full-refresh TypeScript transform: the next run rebuilds the whole table with the new code.
  croft run <asset>.
- An ingest: the next run fetches with the new code; rows already loaded are not fetched again.
- An incremental TypeScript transform: new code applies to new input rows only. The rows built earlier keep
  their values, so paid calls are never repeated implicitly. croft preview <asset> --rebuild builds it from
  scratch in the preview database, within its --rows cap, and shows how the results would differ. To redo the
  rows older code built: croft run <asset> --rebuild, which moves the table to the trash first and asks for a
  confirmation, since it may pay for every row again. Ask the user before running it.

Before running an edited asset: croft validate --json, then croft preview <asset>.
