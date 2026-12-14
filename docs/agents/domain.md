# Domain docs

How to use croft's domain documentation when exploring or changing the code.

## Before exploring, read these

- **`CONTEXT.md`** at the repo root: the glossary. croft is a single-context repo (the CLI, its agent texts, the site and the infra share one language); there is no `CONTEXT-MAP.md`.
- **`docs/adr/`**: read the ADRs that touch the area you are about to work in. They hold the decisions that shape the product and their reasons. `DESIGN.md` holds the design and the full decision log (section 13, D1 onward); the source in `packages/croft/src` is the truth where the two differ.

## Use the glossary's vocabulary

When your output names a domain concept (a problem or error message, a docs page, a test name, a commit message), use the term as `CONTEXT.md` defines it, and none of the words it lists under _Avoid_. "Key" alone is ambiguous here: say **Key** for a row's identity and **Access key** for a person's credential in server mode.

A concept you need that the glossary lacks is a signal: either you are inventing language the project does not use (reconsider), or there is a real gap (add the term to `CONTEXT.md` in the same change). The glossary holds terms specific to croft and no implementation detail; load the `domain-modeling` skill when you change it.

## Record decisions

Two records, for two sizes of decision:

- **The decision log** (`DESIGN.md` section 13): every decision a change makes or refines, as the next D number, with its options, choice and reason. This is what changes already do.
- **An ADR** (`docs/adr/`): only a decision that is hard to reverse, surprising without context and the result of a real trade-off. Number it after the last one, title it with the decision, write what was chosen over what and why, then `## Consequences`, and add it to the table in `docs/adr/README.md`. Give its date as the day it was decided, and cite the D entry and the commit. A change to a decision an ADR records amends that ADR with a dated paragraph instead of writing a second one.

The repository is public: no ADR, glossary entry or decision names a real person, client, company, private host or private record. Say "the maintainer".

## Flag ADR conflicts

If your output contradicts an ADR, say so explicitly rather than silently overriding:

> _Contradicts ADR 0004 (the scheduler runs only code a person has run), but worth reopening because..._
