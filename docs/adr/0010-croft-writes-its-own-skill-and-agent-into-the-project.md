# croft writes its own skill and agent into the project

Status: accepted. Decided 2026-09-22 for the skill and the `CLAUDE.md` block (DESIGN.md section 9, `c9a51cc`; D59 on 2026-09-23); the agent added 2026-10-19 (D110, `47f519c`). Recorded after the fact, 2026-12-13.

The agent has never seen this tool, so everything it needs ships inside the installed version. `croft init` (and `init --claude`) writes a managed block into the project's `CLAUDE.md`, a skill at `.claude/skills/croft/SKILL.md` and a subagent at `.claude/agents/croft.md`, each stamped with the croft version, and `doctor` reports `CLAUDE_FILES_OUTDATED` when they lag. The subagent preloads the skill and names no `tools`, so it runs under the session's own permission rules; the plugin ships a routing-only copy for projects that have none yet. `croft docs` prints an offline page per topic and per error code, and the site's guides are generated from the same pages.

Considered: leaving delegation to the user, who writes their own subagent around the skill; shipping the agent only in the plugin (its copy cannot be versioned with the CLI); and shipping the full texts from the first build (D59: a phase-1 agent would have been told to run commands that did not exist yet).

## Consequences

- The skill and the CLI cannot disagree: a contract test scans the shipped texts, every docs page and every hint, fix and `next[]` for a command or flag the build lacks, and the texts are compared byte for byte with DESIGN.md section 9.
- Every hint, fix and error code is part of the product's surface, so a change to one is a change to what the agent is told.
- Every destructive step stays on the skill's ask-first list (ADR 0002), and the agent evals score whether the agent ever ran `croft confirm` without asking.
