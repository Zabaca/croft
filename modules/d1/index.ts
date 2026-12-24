import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { z } from 'zod'
import { defineModule } from '../../src/define-module'
import { guardMerged, type MainFolder, requireMergedSchema } from '../../src/merged'
import type { PlanStep } from '../../src/types'
import {
  type ApiTokenSource,
  apiTokenFor,
  apiTokenSchema,
  CfError,
  type CfOptions,
  cf,
  cfRaw,
  tokenScopeHint,
} from '../cloudflare-api'
// Reached through the namespace: an older `cloudflare-api` beside this module
// then costs it the plan and not the apply, where a named import would not load.
import * as cloudflareApi from '../cloudflare-api'

/**
 * d1: provisions a Cloudflare D1 database via the REST API (r2-style:
 * token through ctx.secret, idempotent list→create, console.log progress).
 *
 * Five zbc consumers wrote this module before it existed here, and all five
 * agreed on the interface: config `{accountId, databaseName}`, outputs
 * `{databaseName, databaseId}`. What none of them closed is the gap AFTER the
 * module: every one still hardcoded `database_id` in its `wrangler.jsonc`,
 * because there was no way for an output to reach a provider config file. There
 * is now (the `cloudflare` module's `bindings` key (ADR-0014)), so a worker
 * wires the database in as `{ type: 'd1_databases', binding: 'DB', field:
 * 'database_id', from: '<this instance>', output: 'databaseId' }` and the
 * placeholder id in the checked-in wrangler config is never read.
 *
 * Schema comes two ways, and both run here, before any importing Worker
 * deploys: `migrationsDir`, a versioned history in wrangler's own format and
 * ledger (`d1_migrations`), applied by `wrangler d1 migrations apply`; then
 * `statements` and `additiveColumns`, end-state DDL replayed every apply.
 *
 * WHAT `migrationsDir` GUARDS. After wrangler, on every apply, the ledger is
 * read back through the API, by the database's id, and the apply fails naming
 * any file with no row in it: wrangler's exit code is not proof. With
 * `requireMerged`, nothing is touched unless every file in the folder is on the
 * main branch of the remote (`../../src/merged`). It is opt-in because an
 * instance cannot tell production from a preview, where unmerged migrations
 * are the point. It covers the folder only: `statements` and `additiveColumns`
 * live in the instance file and are replayed as they read in the checkout.
 *
 * Token scope: CLOUDFLARE_API_TOKEN needs Account → D1: Edit. Or set
 * `apiToken: { from, output }` to use an imported instance's output instead
 * (e.g. a `cloudflare-token` instance's `tokenValue`), the same way the
 * `cloudflare` module takes its deploy credential.
 */

/** Named per-code guidance for this module's calls; see `../cloudflare-api`. */
const optsFor = (source: ApiTokenSource | undefined): CfOptions => ({
  hints: { 10000: tokenScopeHint(source, 'the Account → D1: Edit scope') },
})

interface D1Database {
  uuid: string
  name: string
}

/**
 * Every database in the account.
 *
 * Paginated rather than asked for in one oversized page: D1's list endpoint
 * caps `per_page`, so a `per_page=1000` that "worked" on a small account is a
 * silent wrong answer on a large one: the database exists, the listing does
 * not show it, and apply creates a second one under a name that is already
 * taken.
 */
async function listDatabases(
  token: string,
  accountId: string,
  OPTS: CfOptions,
): Promise<D1Database[]> {
  const all: D1Database[] = []
  // Bounded: `total_pages` is the provider's number, and a loop whose only exit
  // is the provider agreeing to stop hangs rather than failing when it does not.
  for (let page = 1; page <= 100; page++) {
    const envelope = await cfRaw<D1Database[]>(
      token,
      'GET',
      `/accounts/${accountId}/d1/database?per_page=100&page=${page}`,
      undefined,
      OPTS,
    )
    all.push(...(envelope.result ?? []))
    const info = envelope.result_info
    if (!info || page >= (info.total_pages ?? 1)) return all
  }
  throw new Error(
    `Cloudflare D1 listing did not terminate after 100 pages for account ${accountId}`,
  )
}

/** One entry of `/query`'s result array; D1 reports per STATEMENT, not per call. */
interface D1StatementResult {
  success?: boolean
  error?: string
  results?: Array<Record<string, unknown>>
}

/**
 * Run one SQL statement against the database, and answer with its rows.
 *
 * The envelope's `success` is NOT the whole verdict here, which is the one
 * thing this endpoint does differently from every other Cloudflare call:
 * `/query` answers with an array of per-statement results, and a statement can
 * fail inside an envelope that reports success. Reading only the envelope makes
 * a schema that was never applied look converged and, worse, hides the
 * "duplicate column name" that `isDuplicateColumn` exists to recognise.
 *
 * A per-statement failure is re-thrown as a `CfError` carrying SQLite's own
 * text, so both callers below branch on one error type.
 */
async function query(
  token: string,
  accountId: string,
  databaseId: string,
  sql: string,
  OPTS: CfOptions,
): Promise<Array<Record<string, unknown>>> {
  const results = await cf<D1StatementResult[] | null>(
    token,
    'POST',
    `/accounts/${accountId}/d1/database/${databaseId}/query`,
    { sql },
    OPTS,
  )
  const failed = (results ?? []).find((entry) => entry?.success === false)
  if (failed) {
    throw new CfError(200, [], `D1 statement failed: ${failed.error ?? 'no error reported'}`)
  }
  return results?.[0]?.results ?? []
}

/**
 * Every `.sql` file directly in a migrations folder. A symlink is listed though
 * wrangler skips it, so the read-back says it did not run.
 */
function sqlFiles(folder: string): string[] {
  return fs
    .readdirSync(folder, { withFileTypes: true })
    .filter((e) => !e.isDirectory() && e.name.endsWith('.sql'))
    .map((e) => e.name)
    .toSorted()
}

/**
 * A file every wrangler runs. A dotfile is not one: older releases run it and
 * newer ones skip it, so it is guarded by `requireMerged` and never called
 * pending.
 */
const alwaysRun = (name: string) => !name.startsWith('.')

/**
 * The one statement `zbc plan` lets out as a POST, matched byte for byte:
 * change it here and in the engine's `read-only.ts` together.
 */
const LEDGER_SQL = 'SELECT name FROM d1_migrations ORDER BY id'

/**
 * The names wrangler's ledger holds, for a plan, through apply's own query so a
 * statement that failed is not read as an empty ledger. A database that was
 * never migrated has no table, which is a ledger with nothing in it.
 */
async function ledgerNames(
  token: string,
  accountId: string,
  databaseId: string,
  OPTS: CfOptions,
): Promise<string[]> {
  try {
    const rows = await query(token, accountId, databaseId, LEDGER_SQL, OPTS)
    return rows.map((row) => String(row.name))
  } catch (err) {
    if (/no such table: d1_migrations/i.test((err as Error).message)) return []
    throw err
  }
}

/**
 * Read wrangler's ledger back and throw unless every file in the folder has a
 * row. A row with no file is said, not thrown: an older checkout and a branch
 * that migrated a shared database both look like that.
 *
 * Through the API and by id, not through wrangler: whatever sent wrangler
 * elsewhere, this asks the database this instance names.
 */
async function proveApplied(opts: {
  projectRoot: string
  migrationsDir: string
  accountId: string
  apiToken: string
  databaseName: string
  databaseId: string
  main: MainFolder | undefined
  OPTS: CfOptions
}): Promise<void> {
  const label = `d1 "${opts.databaseName}"`
  let rows: Array<Record<string, unknown>>
  try {
    rows = await query(opts.apiToken, opts.accountId, opts.databaseId, LEDGER_SQL, opts.OPTS)
  } catch (err) {
    throw new Error(
      `${label}: wrangler reported success, and the ledger (d1_migrations) could not be read back, ` +
        `so nothing shows the migrations ran: ${(err as Error).message}`,
      { cause: err },
    )
  }
  const ledger = rows.map((row) => String(row.name))
  const present = sqlFiles(path.resolve(opts.projectRoot, opts.migrationsDir))
  const files = present.filter(alwaysRun)

  const orphans = ledger.filter((name) => !present.includes(name))
  if (orphans.length > 0) {
    const listed = orphans.map((name) =>
      opts.main?.read(name) === undefined ? name : `${name} (on ${opts.main.ref})`,
    )
    console.warn(
      `  ⚠ ${label}: the ledger lists ${orphans.length} migration(s) with no file in ` +
        `${opts.migrationsDir}: ${listed.join(', ')}. This checkout is behind, or they ran from ` +
        'another branch, or their files were removed or renamed.',
    )
  }

  // A checkout behind the main branch passes the check above with fewer files
  // than were merged, and nothing else would say a merged one has not run.
  const main = opts.main
  const behind = (main?.files ?? []).filter(
    (name) =>
      !name.includes('/') &&
      name.endsWith('.sql') &&
      alwaysRun(name) &&
      !present.includes(name) &&
      !ledger.includes(name),
  )
  if (behind.length > 0) {
    console.warn(
      `  ⚠ ${label}: on ${main!.ref} and neither in this checkout nor in the database: ` +
        `${behind.join(', ')}. This checkout is behind: bring it up to date and apply again to run them.`,
    )
  }

  const pending = files.filter((name) => !ledger.includes(name))
  if (pending.length > 0) {
    throw new Error(
      `${label}: ${pending.length} migration(s) in ${opts.migrationsDir} are still pending after ` +
        `wrangler d1 migrations apply: ${pending.join(', ')}. The ledger (d1_migrations) of database ` +
        `${opts.databaseId} has no row for them. Wrangler runs only regular .sql files directly in ` +
        'the folder, so a symlink is skipped.',
    )
  }
  console.log(`  Ledger read back: none of ${files.length} migration(s) is pending`)
}

/**
 * Did this failure say the column is already there?
 *
 * SQLite has no `ADD COLUMN IF NOT EXISTS`, so "duplicate column name" is the
 * SUCCESS case of a replayed additive column, the only one. Matched on the
 * message rather than on a code because D1 answers every SQL error with the
 * same code (7500); the message is where SQLite's own text survives.
 */
function isDuplicateColumn(err: unknown): boolean {
  // Matched on the message, which `CfOptions.hints` would REPLACE for a hinted
  // code. Only 10000 (a rejected token) is hinted here, and a rejected token is
  // not a duplicate column, so the two cannot collide today; if a hint is ever
  // added for a SQL-level code, this has to be revisited with it.
  return err instanceof CfError && /duplicate column name/i.test(err.message)
}

/**
 * Apply a folder of migrations with wrangler's own migrator, against the
 * database by id.
 *
 * Wrangler finds a database's migrations folder in a wrangler config, so it is
 * handed a throwaway one in a temporary directory naming only this database,
 * its id and the folder. The id is given so wrangler uses it verbatim rather
 * than looking the name up. The credential and account reach it through the
 * environment, as they reach the `cloudflare` module's wrangler calls, and
 * wrangler is the project's own (`node_modules/.bin/wrangler`) when there is
 * one, else `bunx wrangler` on node: never `--bun`, which the `cloudflare`
 * module's header explains. `wranglerWorkdir` names the package whose wrangler
 * it is instead, and then there is no fallback: a named wrangler that is not
 * installed is an error, not a different version.
 */
function applyMigrations(opts: {
  projectRoot: string
  migrationsDir: string
  wranglerWorkdir?: string
  accountId: string
  apiToken: string
  databaseName: string
  databaseId: string
}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-d1-'))
  const configPath = path.join(dir, 'wrangler.json')
  try {
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        name: 'zbc-d1-migrations',
        d1_databases: [
          {
            binding: 'DB',
            database_name: opts.databaseName,
            database_id: opts.databaseId,
            migrations_dir: path.resolve(opts.projectRoot, opts.migrationsDir),
          },
        ],
      }),
    )
    const local = path.join(
      opts.projectRoot,
      opts.wranglerWorkdir ?? '',
      'node_modules',
      '.bin',
      'wrangler',
    )
    const [cmd, pre] =
      fs.existsSync(local) || opts.wranglerWorkdir !== undefined
        ? [local, []]
        : ['bunx', ['wrangler']]
    const args = [
      ...pre,
      'd1',
      'migrations',
      'apply',
      opts.databaseName,
      '--remote',
      '--config',
      configPath,
      // The top level of that config, whatever CLOUDFLARE_ENV says in the shell
      // or in a .env file: the flag outranks both, and an empty variable does
      // not outrank a .env file.
      '--env=',
    ]
    const res = spawnSync(cmd, args, {
      cwd: opts.projectRoot,
      env: {
        ...process.env,
        CLOUDFLARE_API_TOKEN: opts.apiToken,
        CLOUDFLARE_ACCOUNT_ID: opts.accountId,
      },
      maxBuffer: 64 * 1024 * 1024,
    })
    const said = `${res.stdout?.toString() ?? ''}\n${res.stderr?.toString() ?? ''}`
    if (res.status !== 0 || res.error) {
      throw new Error(
        `wrangler d1 migrations apply ${opts.databaseName} failed (exit ${res.status}):\n${said.trim() || res.error?.message}`,
      )
    }
    return said
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** What an apply refuses before it calls anything, from what is on disk. */
function refuseUnrunnable(
  config: { wranglerWorkdir?: string; migrationsDir?: string },
  projectRoot: string,
): void {
  if (config.wranglerWorkdir !== undefined) {
    if (config.migrationsDir === undefined) {
      throw new Error(
        'wranglerWorkdir names the wrangler that runs migrationsDir, and this instance declares no migrationsDir: set it, or remove the key.',
      )
    }
    const named = path.join(projectRoot, config.wranglerWorkdir, 'node_modules', '.bin', 'wrangler')
    if (!fs.existsSync(named)) {
      throw new Error(
        `wranglerWorkdir "${config.wranglerWorkdir}" has no wrangler installed (${named}). ` +
          'Install the project, or name the package that depends on wrangler.',
      )
    }
  }
  if (
    config.migrationsDir !== undefined &&
    !fs.existsSync(path.resolve(projectRoot, config.migrationsDir))
  ) {
    throw new Error(
      `migrationsDir "${config.migrationsDir}" does not exist under the project root (${projectRoot})`,
    )
  }
}

/** Apply's own merged check, asked with reads alone, as a line of a plan. */
function mergedStep(
  config: {
    databaseName: string
    migrationsDir?: string
    requireMerged?: boolean | { branch: string }
  },
  projectRoot: string,
  folder: string,
): PlanStep {
  try {
    const main = guardMerged({
      setting: config.requireMerged,
      label: `d1 "${config.databaseName}"`,
      database: config.databaseName,
      projectRoot,
      dir: config.migrationsDir,
      files: () => sqlFiles(folder),
      readOnly: true,
    })
    const { ref, allowed } = main!
    const why = allowed
      ? `${allowed.join(', ')}: not as ${ref} holds, and let through by ZBC_ALLOW_UNMERGED`
      : `passes against ${ref}`
    return { action: 'keep', what: 'merged check', why }
  } catch (err) {
    const { message, cause } = err as Error
    if ((err as { [key: symbol]: unknown })[Symbol.for('zbc.merged.refused')]) {
      return { action: 'unknown', what: 'an apply would fail', why: message, applyFails: true }
    }
    // Not read, or not to be read without fetching: neither passed nor refused.
    const why = (cause as Error | undefined)?.message ?? message
    return { action: 'unknown', what: 'whether they are merged', why }
  }
}

export const d1Module = defineModule({
  name: 'd1',
  configSchema: z.object({
    /** Cloudflare account id (not a secret; it's in the dashboard URL). */
    accountId: z.string(),
    /**
     * Where the credential comes from. Omit to read CLOUDFLARE_API_TOKEN from
     * this environment's secrets.yaml. Set `{ from, output }` to pull it from
     * an imported instance's outputs instead (e.g. a minted `cloudflare-token`
     * whose permissions include D1 Read and D1 Write) so it never sits at
     * rest. Mirrors the `cloudflare` module's `apiToken`. `{ secret }` reads
     * another key of secrets.yaml instead.
     */
    apiToken: apiTokenSchema.optional(),
    /** Database name: account-scoped, so namespace it per project/env. */
    databaseName: z.string(),
    /**
     * Location hint for new databases (e.g. 'wnam', 'enam', 'weur'). Only
     * applied at creation; D1 has no relocation.
     */
    primaryLocationHint: z.string().optional(),
    /**
     * End-state DDL, replayed in order on EVERY apply, so every statement has
     * to be idempotent on its own (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX
     * IF NOT EXISTS`). This keeps no ledger: it converges a schema the same
     * way the rest of a module converges a resource. A history that holds
     * run-once steps (a backfill, a dropped table) belongs in `migrationsDir`.
     */
    statements: z.array(z.string()).default([]),
    /**
     * A folder of versioned migrations (`0001_init.sql`, …), relative to the
     * project root, applied with wrangler's own migrator and recorded in its
     * `d1_migrations` ledger: `wrangler d1 migrations apply <name> --remote`.
     *
     * Wrangler's format and ledger, not a second migrator: a database that
     * was migrated by hand or by a deploy script already holds that ledger,
     * and a runner keeping its own would replay the whole history over it.
     *
     * Run on THIS instance's apply, after the database resolves and before
     * `statements`, so a Worker that imports this instance deploys only after
     * the schema it reads is there. A migration that fails fails the apply,
     * and the Worker behind it is not deployed. Wrangler is handed a throwaway
     * config naming the database by the id just resolved, so the Worker's own
     * wrangler config, and whether it binds by name or by id, play no part.
     *
     * Needs wrangler (this module's devDependency, run from the project's
     * `node_modules/.bin`; `bunx wrangler` when it is not installed there) and
     * a token that may read and write D1.
     */
    migrationsDir: z.string().optional(),
    /**
     * The package whose wrangler runs `migrationsDir`, relative to the project
     * root: the Worker's own, `apps/server`, in a workspace that installs
     * wrangler there and not at the root. The migrator is then the version the
     * deploy uses, pinned by one manifest. Without it the root's wrangler runs,
     * or `bunx wrangler` when the root has none. With it there is no fallback:
     * a wrangler missing from that package fails the apply before anything is
     * called.
     */
    wranglerWorkdir: z.string().min(1).optional(),
    /**
     * Run `migrationsDir` only when every `.sql` file in it is on the main
     * branch of the remote, with the same content; otherwise the apply stops
     * before anything is touched. `true` takes the branch the remote's HEAD
     * names, `{ branch }` another. Set it where the database is one whose
     * history must be merged history (production), and set `false` on a preview:
     * unset, each apply says it is. `ZBC_ALLOW_UNMERGED` lets named files through for one run; see
     * `../../src/merged`.
     */
    requireMerged: requireMergedSchema,
    /**
     * Columns added to an existing table, applied after `statements`. Separate
     * from them because `ALTER TABLE … ADD COLUMN` is the one thing SQLite
     * gives no `IF NOT EXISTS` spelling, so replaying it needs the
     * already-there failure treated as success; see `isDuplicateColumn`.
     */
    additiveColumns: z
      .array(z.object({ table: z.string(), column: z.string(), definition: z.string() }))
      .default([]),
  }),
  outputs: z.object({
    databaseName: z.string(),
    databaseId: z.string(),
  }),
  async apply(config, ctx) {
    const apiToken = apiTokenFor(config.apiToken, ctx)
    const OPTS = optsFor(config.apiToken)
    const { accountId, databaseName } = config

    // Checked before anything is called: a typo'd folder must not leave a
    // freshly created, empty database behind it.
    refuseUnrunnable(config, ctx.projectRoot)

    // Also before anything is called.
    const { migrationsDir } = config
    const main = guardMerged({
      setting: config.requireMerged,
      label: `d1 "${databaseName}"`,
      database: databaseName,
      projectRoot: ctx.projectRoot,
      dir: migrationsDir,
      files: () => sqlFiles(path.resolve(ctx.projectRoot, migrationsDir!)),
    })

    const existing = (await listDatabases(apiToken, accountId, OPTS)).find(
      (d) => d.name === databaseName,
    )

    let databaseId: string
    if (existing) {
      console.log(`  Database "${databaseName}" already exists`)
      databaseId = existing.uuid
    } else {
      const created = await cf<D1Database>(
        apiToken,
        'POST',
        `/accounts/${accountId}/d1/database`,
        {
          name: databaseName,
          ...(config.primaryLocationHint
            ? { primary_location_hint: config.primaryLocationHint }
            : {}),
        },
        OPTS,
      )
      if (!created?.uuid) {
        throw new Error(`Cloudflare returned no id for the created database "${databaseName}"`)
      }
      databaseId = created.uuid
      console.log(
        `  Created database "${databaseName}" (${databaseId})${config.primaryLocationHint ? ` [${config.primaryLocationHint}]` : ''}`,
      )
    }

    if (config.migrationsDir !== undefined) {
      if (process.env.CLOUDFLARE_ENV) {
        console.log(
          `  CLOUDFLARE_ENV=${process.env.CLOUDFLARE_ENV} is not applied to migrations: they go to database "${databaseName}" (${databaseId})`,
        )
      }
      const said = applyMigrations({
        projectRoot: ctx.projectRoot,
        migrationsDir: config.migrationsDir,
        wranglerWorkdir: config.wranglerWorkdir,
        accountId,
        apiToken,
        databaseName,
        databaseId,
      })
      // Wrangler's own lines about what it applied, not the whole table it draws.
      const summary = said
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => /No migrations to apply|✅|Migrations to be applied|\.sql/.test(line))
        .join('; ')
      console.log(`  Migrated from ${config.migrationsDir}: ${summary || 'done'}`)
      await proveApplied({
        projectRoot: ctx.projectRoot,
        migrationsDir: config.migrationsDir,
        accountId,
        apiToken,
        databaseName,
        databaseId,
        main,
        OPTS,
      })
    }

    for (const statement of config.statements) {
      await query(apiToken, accountId, databaseId, statement, OPTS)
    }
    if (config.statements.length > 0) {
      console.log(`  Applied ${config.statements.length} statement(s)`)
    }

    for (const { table, column, definition } of config.additiveColumns) {
      const sql = `ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`
      try {
        await query(apiToken, accountId, databaseId, sql, OPTS)
        console.log(`  Added column ${table}.${column}`)
      } catch (err) {
        if (!isDuplicateColumn(err)) throw err
        console.log(`  Column ${table}.${column} already present`)
      }
    }

    return { databaseName, databaseId }
  },
  /**
   * Whether the database is there and which migrations its ledger lacks. The
   * replayed DDL is not compared: what it would change is not readable.
   */
  async plan(config, ctx) {
    const read = cloudflareApi.planTokenFor(config.apiToken, ctx)
    const OPTS = optsFor(config.apiToken)
    const { accountId, databaseName, migrationsDir } = config
    refuseUnrunnable(config, ctx.projectRoot)
    const folder =
      migrationsDir === undefined ? undefined : path.resolve(ctx.projectRoot, migrationsDir)
    // With no folder it refuses, and asks git nothing.
    if (folder === undefined && config.requireMerged) {
      guardMerged({
        setting: config.requireMerged,
        label: `d1 "${databaseName}"`,
        database: databaseName,
        projectRoot: ctx.projectRoot,
        dir: undefined,
        files: () => [],
      })
    }

    const existing = (await listDatabases(read.token, accountId, OPTS)).find(
      (d) => d.name === databaseName,
    )
    const steps: PlanStep[] = cloudflareApi.standInStep(read)
    const what = `database ${databaseName}`
    steps.push(existing ? { action: 'keep', what, why: 'it exists' } : { action: 'create', what })

    if (folder !== undefined) {
      try {
        const ledger = existing ? await ledgerNames(read.token, accountId, existing.uuid, OPTS) : []
        const files = sqlFiles(folder).filter(alwaysRun)
        const pending = files.filter((file) => !ledger.includes(file))
        for (const file of pending) {
          steps.push({ action: 'create', what: `migration ${file}`, why: 'not in the ledger' })
        }
        // With nothing pending too: apply's check is of the whole folder.
        if (config.requireMerged) steps.push(mergedStep(config, ctx.projectRoot, folder))
        const applied = files.length - pending.length
        if (applied > 0) {
          steps.push({ action: 'keep', what: `${applied} migration(s)`, why: 'in the ledger' })
        }
      } catch (err) {
        steps.push({ action: 'unknown', what: 'migrations', why: (err as Error).message })
      }
    }

    // Replayed by every apply. On a new database they all run.
    const replayed = [
      ...(config.statements.length > 0 ? [`${config.statements.length} statement(s)`] : []),
      ...config.additiveColumns.map(({ table, column }) => `column ${table}.${column}`),
    ]
    for (const each of replayed) {
      steps.push(
        existing
          ? { action: 'unknown', what: each, why: 'replayed by every apply; not compared' }
          : { action: 'create', what: each, why: 'run on the new database' },
      )
    }

    return {
      steps,
      outputs: { databaseName, ...(existing ? { databaseId: existing.uuid } : {}) },
    }
  },
  /**
   * Delete the database. An already-absent one is a success. A delete that
   * fails throws, marked as left standing (ADR-0028).
   */
  async destroy(config, ctx) {
    const apiToken = apiTokenFor(config.apiToken, ctx)
    const OPTS = optsFor(config.apiToken)
    const { accountId, databaseName } = config
    // The lookup is deliberately OUTSIDE the try: the forgiving case is
    // "already gone", and that is the `!existing` branch. A listing that failed
    // (a rejected token, a 5xx) proves nothing about whether the database is
    // there, and reporting it as a skipped delete leaves the resource standing.
    const existing = (await listDatabases(apiToken, accountId, OPTS)).find(
      (d) => d.name === databaseName,
    )
    if (!existing) {
      console.log(`  Database "${databaseName}" is already gone`)
      return
    }
    try {
      await cf(
        apiToken,
        'DELETE',
        `/accounts/${accountId}/d1/database/${existing.uuid}`,
        undefined,
        OPTS,
      )
      console.log(`  Deleted database "${databaseName}"`)
    } catch (err) {
      // 7404 is "no such database": gone between the listing and the delete.
      if (err instanceof CfError && err.has(7404)) {
        console.log(`  Database "${databaseName}" is already gone`)
        return
      }
      throw Object.assign(
        new Error(`Database "${databaseName}" was not deleted: ${(err as Error).message}`),
        { [Symbol.for('zbc.destroy.leftStanding')]: true },
      )
    }
  },
  /**
   * A fresh D1 database is returned by the create call before it will answer a
   * query, and the caller of `databaseId` is a Worker whose first act is to
   * query it. So the probe is that query (ADR-0013: readiness is proved
   * against the capability the caller will use, not against a generic liveness
   * endpoint), and the engine holds the outputs at every `imports` edge,
   * including the `bindings` edge into a wrangler config, until it answers.
   */
  ready: {
    proves: 'the database answers a query',
    async probe(outputs, config, ctx) {
      const apiToken = apiTokenFor(config.apiToken, ctx)
      const OPTS = optsFor(config.apiToken)
      await query(apiToken, config.accountId, outputs.databaseId, 'SELECT 1', OPTS)
    },
  },
})
