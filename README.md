# zbc-core

The zbc infrastructure engine + built-in modules, published automatically as a
split of [Zabaca/zbc](https://github.com/Zabaca/zbc)'s
`packages/cli/templates/infra/` directory. **Do not open PRs against this
repo**: it is generated, and the next publish overwrites anything changed
here. Changes belong in Zabaca/zbc.

## Consuming (subtree)

```sh
git subtree add --prefix=vendor/zbc https://github.com/Zabaca/zbc-core.git zbc-core-v<version> --squash
```

- `src/`: `defineModule`/types used by modules and your instance files
- `modules/<name>/`: built-in modules (`index.ts` + `registry.json`)

Import modules from your instance files by path
(`import { cloudflareModule } from '../../vendor/zbc/modules/cloudflare'`),
keep your own modules OUTSIDE the prefix (e.g. `packages/infra/modules/`),
and never mix `vendor/zbc/` and non-vendor paths in one commit, so that a
change to the prefix is one commit with one reason.

Update:

```sh
git subtree pull --prefix=vendor/zbc https://github.com/Zabaca/zbc-core.git zbc-core-v<version> --squash
```

Changing it:

The files under `vendor/zbc/` are yours. When the need is your own or cannot
wait, change them in a commit that touches only the prefix, say in its message
what failed or was needed, and for a difference meant to last say why once in
the changed file's header comment; `git subtree pull` merges over your change.
A change meant for every consumer goes upstream first, as a pull request
against Zabaca/zbc editing the file in `packages/cli/templates/infra/` (name
your commit in it). See
[ADR-0025](https://github.com/Zabaca/zbc/blob/main/docs/adr/0025-a-consumer-changes-its-own-copy-and-a-change-for-everyone-is-a-pull-request-here.md).

Tags mirror the CLI version: `zbc-core-v<x.y.z>`.
