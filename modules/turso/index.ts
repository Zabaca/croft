import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { z } from 'zod'
import { defineModule } from '../../src/define-module'
import { guardMerged, type MainFolder, requireMergedSchema } from '../../src/merged'

/**
 * Retry `probe` until it stops throwing.
 *
 * WHY, stated carefully, because THREE confident explanations for this have
 * already been wrong (two mine, one a reviewer's). On 2026-08-01 a preview
 * deploy 404'd connecting to a database created 326ms earlier. The root cause
 * was never established. What IS established, each checked rather than
 * reasoned:
 *
 *   - Only the fastest run failed. Four creates, by create-to-connect gap:
 *     326ms 404, 662ms OK, 1263ms OK, 1414ms OK.
 *   - The `<db>-<org>.turso.io` URL the old code built was NOT the cause. It
 *     still answers 200, and two earlier previews created databases and
 *     migrated through it fine.
 *   - A create-then-connect race did NOT reproduce from a workstation: three
 *     fresh databases answered at ~140ms. That rules it out from here, not
 *     from CI, which runs on a different network.
 *
 * So: a bounded retry for a transient failure whose mechanism is unknown, not
 * a fix for a diagnosed bug. If it fires, capture the timing and the response
 * body, because that is the evidence nobody has yet. Do not write a cause into
 * this comment without evidence that survives someone trying to break it.
 *
 * Probes reachability rather than retrying migrate() itself, so a genuine
 * migration error still fails on the first try instead of being attempted
 * `attempts` times and reported as a timeout.
 */
export async function waitUntilReachable(
  probe: () => Promise<unknown>,
  {
    attempts = 10,
    delayMs = 2000,
    sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)),
  } = {},
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await probe()
      return
    } catch (err) {
      if (attempt >= attempts) {
        throw new Error(`still unreachable after ${attempt} attempts: ${err}`, { cause: err })
      }
      if (attempt === 1) console.log('  Waiting for the database endpoint to come up...')
      await sleep(delayMs)
    }
  }
}

/**
 * `@libsql/client` and `drizzle-orm` are turso's OPTIONAL dependencies, and this
 * is the seam that keeps them optional.
 *
 * Only the `migrationsDir` branch of `apply` touches them, so `registry.json`
 * lists them under `optionalDependencies` and `zbc add turso` does not pull
 * drizzle into a repository that has no migrations to run. A plain
 * `await import('@libsql/client')` contradicts that: it is a module TypeScript
 * must resolve at compile time, so every consumer that took the module at its
 * word and skipped them compiles three unresolvable imports; `modules/` is the
 * tree they vendor, so the errors are theirs, not just ours.
 *
 * Going through a specifier the compiler cannot fold to a literal moves that
 * resolution to runtime, where the branch has already established the package is
 * installed. The types below are the price: the surface used is written out here
 * rather than read off the real package, so it has to be kept honest by hand.
 * Both are small and neither is on a version we pin.
 */
const importOptional = <T>(specifier: string): Promise<T> => import(specifier) as Promise<T>

/** The one function this module calls in `@libsql/client`, and the two it calls on the result. */
interface LibsqlClientModule {
  createClient(config: { url: string; authToken?: string }): LibsqlClient
}

interface LibsqlClient {
  execute(sql: string): Promise<{ rows: Array<Record<string, unknown>> }>
  close(): void
}

/** The handle is opaque here: it is created and then handed straight to `migrate`. */
interface DrizzleLibsqlModule {
  drizzle(client: LibsqlClient): unknown
}

interface DrizzleMigratorModule {
  migrate(db: unknown, config: { migrationsFolder: string }): Promise<void>
}

/** What `meta/_journal.json` says of one migration; drizzle runs these and nothing else. */
interface JournalEntry {
  tag: string
  when: number
  breakpoints?: boolean
}

const JOURNAL = 'meta/_journal.json'

/** The entry that runs a `.sql` file of the folder. */
const entryOf = (entries: JournalEntry[], file: string) =>
  entries.find((e) => `${e.tag}.sql` === file)

function journalEntries(text: string): JournalEntry[] {
  return (JSON.parse(text) as { entries: JournalEntry[] }).entries
}

function readJournal(folder: string): JournalEntry[] {
  const file = path.join(folder, JOURNAL)
  if (!fs.existsSync(file)) throw new Error(`${folder} has no ${JOURNAL}`)
  return journalEntries(fs.readFileSync(file, 'utf8'))
}

/** What of an entry decides whether and how its file runs. */
const runsAs = (entry: JournalEntry) => JSON.stringify([entry.tag, entry.when, entry.breakpoints])

/** What drizzle records of a file it ran, beside the entry's `when`. */
const sqlHash = (sql: string) => createHash('sha256').update(sql).digest('hex')

/**
 * The hashes one SQL text can have been recorded under: drizzle hashes the
 * bytes, and a checkout may end its lines either way.
 */
function sqlHashes(sql: string): Set<string> {
  const lf = sql.replace(/\r\n/g, '\n')
  return new Set([sql, lf, lf.replace(/\n/g, '\r\n')].map(sqlHash))
}

interface LedgerRow {
  hash: string
  at: number
}

/** A journal entry with its file's hash as it reads here, and every hash that is the same SQL. */
type FiledEntry = JournalEntry & { hash: string; hashes: Set<string> }

/**
 * Which row of drizzle's ledger records which journal entry. A row is the
 * entry's own when its `hash` (the file) and `created_at` (the entry's `when`)
 * both are, and one that has only the hash was re-dated after it ran.
 *
 * One that has only the date ran OTHER SQL. It still counts as run, because
 * drizzle will not run the file (its date is not later than the row's) and an
 * edit to a migration that ran looks like this. So do a new migration given the
 * date of a row whose entry is gone, and a squash dated at the last one it
 * replaces: the ledger holds a hash and a date, which cannot tell the three
 * apart, and a squash dated that way is how one is meant to be recorded. So
 * each is warned about, and none fails the apply.
 *
 * Matched in that order, so a row goes to the entry that has most of it.
 */
function compareLedger(entries: FiledEntry[], rows: LedgerRow[]) {
  const unmatched = [...rows]
  const ranAs = new Map<FiledEntry, LedgerRow>()
  const same: Array<(e: FiledEntry, r: LedgerRow) => boolean> = [
    (e, r) => e.hashes.has(r.hash) && r.at === e.when,
    (e, r) => e.hashes.has(r.hash),
    (e, r) => r.at === e.when,
  ]
  for (const matches of same) {
    for (const entry of entries) {
      if (ranAs.has(entry)) continue
      const at = unmatched.findIndex((row) => matches(entry, row))
      if (at >= 0) ranAs.set(entry, unmatched.splice(at, 1)[0]!)
    }
  }
  return {
    pending: entries.filter((entry) => !ranAs.has(entry)),
    redated: entries.flatMap((entry) => {
      const row = ranAs.get(entry)
      return row && row.at !== entry.when ? [{ entry, row }] : []
    }),
    changed: entries.filter((entry) => {
      const row = ranAs.get(entry)
      return row !== undefined && !entry.hashes.has(row.hash)
    }),
    orphans: unmatched,
  }
}

/**
 * Read `__drizzle_migrations` back and throw unless every journal entry has a
 * row. drizzle runs only entries dated later than the last one it recorded, so
 * one dated earlier is skipped and `migrate()` still succeeds.
 */
async function proveApplied(
  client: LibsqlClient,
  folder: string,
  opts: { label: string; dir: string; main: MainFolder | undefined },
): Promise<void> {
  const entries = readJournal(folder).map((entry) => {
    const sql = fs.readFileSync(path.join(folder, `${entry.tag}.sql`), 'utf8')
    return { ...entry, hash: sqlHash(sql), hashes: sqlHashes(sql) }
  })
  let rows: LedgerRow[]
  try {
    const read = await client.execute('SELECT hash, created_at FROM __drizzle_migrations')
    rows = read.rows.map((row) => ({ hash: String(row.hash), at: Number(row.created_at) }))
  } catch (err) {
    throw new Error(
      `${opts.label}: drizzle reported success, and the ledger (__drizzle_migrations) could not be ` +
        `read back, so nothing shows the migrations ran: ${(err as Error).message}`,
      { cause: err },
    )
  }
  const { pending, redated, changed, orphans } = compareLedger(entries, rows)

  const unlisted = fs
    .readdirSync(folder)
    .filter((name) => name.endsWith('.sql') && !entries.some((e) => `${e.tag}.sql` === name))
  if (unlisted.length > 0) {
    console.warn(
      `  ⚠ ${opts.label}: ${unlisted.join(', ')} in ${opts.dir} has no entry in ${JOURNAL}, so ` +
        'drizzle does not run it.',
    )
  }

  if (redated.length > 0) {
    console.warn(
      `  ⚠ ${opts.label}: re-dated since it ran, and counted as run because its SQL is the same: ` +
        redated
          .map(({ entry, row }) => `${entry.tag} (when ${entry.when}, recorded as ${row.at})`)
          .join(', '),
    )
  }

  for (const entry of changed) {
    console.warn(
      `  ⚠ ${opts.label}: ${entry.tag}: its SQL does not match what the ledger recorded. The ledger has ` +
        `another hash under its date (${entry.when}), so it counts as run and nothing in the file runs ` +
        'here. If any of it still has to, put that in a new migration.',
    )
  }

  if (orphans.length > 0) {
    console.warn(
      `  ⚠ ${opts.label}: the ledger lists ${orphans.length} migration(s) with no entry in ` +
        `${opts.dir}/${JOURNAL} (created_at ${orphans.map((r) => r.at).join(', ')}). This checkout ` +
        'is behind, or they ran from another branch, or their entries were removed.',
    )
  }

  // A checkout behind the main branch passes `requireMerged` with fewer
  // migrations than were merged, and nothing else would say one has not run.
  const { main } = opts
  const mainJournal = main?.read(JOURNAL)
  const behind = (mainJournal === undefined ? [] : journalEntries(mainJournal)).filter((entry) => {
    if (entries.some((e) => e.tag === entry.tag)) return false
    const sql = main!.read(`${entry.tag}.sql`)
    const hashes = sql === undefined ? undefined : sqlHashes(sql)
    return !rows.some((row) => row.at === entry.when || hashes?.has(row.hash))
  })
  if (behind.length > 0) {
    console.warn(
      `  ⚠ ${opts.label}: on ${main!.ref} and neither in this checkout nor in the database: ` +
        `${behind.map((e) => e.tag).join(', ')}. This checkout is behind: bring it up to date and ` +
        'apply again to run them.',
    )
  }

  if (pending.length > 0) {
    const newest = Math.max(...rows.map((row) => row.at), 0)
    const records = pending.map(
      (entry) =>
        `INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('${entry.hash}', ${entry.when});`,
    )
    throw new Error(
      `${opts.label}: ${pending.length} migration(s) in ${opts.dir} did not run: ` +
        `${pending.map((e) => `${e.tag} (when ${e.when})`).join(', ')}. drizzle runs only entries ` +
        `dated later than the last one it recorded (${newest}). To run one, give it a later "when" ` +
        `in ${JOURNAL} and apply again. Know that this runs its SQL a second time on any database ` +
        'that already ran it.\nIf its SQL did run on this database (by hand) and was never ' +
        'recorded, record it instead. That is safe only if it really ran: a recorded migration is ' +
        'never run.\n  ' +
        records.join('\n  '),
    )
  }
  console.log(`  Ledger read back: none of ${entries.length} migration(s) is pending`)
}

export const tursoModule = defineModule({
  name: 'turso',
  configSchema: z.object({
    orgName: z.string(),
    dbName: z.string(),
    group: z.string().default('default'),
    primaryLocation: z.string().default('iad'),
    /**
     * Path to a Drizzle migrations folder, relative to the monorepo root
     * (resolved via ctx.projectRoot). When provided, apply() runs migrations
     * after database creation. Idempotent.
     */
    migrationsDir: z.string().optional(),
    /**
     * Run `migrationsDir` only when every migration the journal names (its
     * `.sql` file and its journal entry) is on the main branch of the remote;
     * otherwise the apply stops before anything is touched. `true` takes the
     * branch the remote's HEAD names, `{ branch }` another. Set it on
     * production and `false` on a preview: unset, each apply says it is. `ZBC_ALLOW_UNMERGED` lets named
     * files through for one run; see `../../src/merged`.
     */
    requireMerged: requireMergedSchema,
  }),
  outputs: z.object({
    databaseUrl: z.string(),
    authToken: z.string(),
  }),
  async apply(config, ctx) {
    const apiToken = ctx.secret('TURSO_API_TOKEN')
    const label = `turso "${config.dbName}"`

    // Before anything is called: a database must not be left behind a folder
    // that cannot run.
    const { migrationsDir } = config
    const folder = migrationsDir ? path.resolve(ctx.projectRoot, migrationsDir) : ''
    const main = guardMerged({
      setting: config.requireMerged,
      label,
      database: config.dbName,
      projectRoot: ctx.projectRoot,
      dir: migrationsDir || undefined,
      files: () => readJournal(folder).map((e) => `${e.tag}.sql`),
      // The entry decides whether and how the file runs, so it is merged too.
      decidedBy: {
        here: (file) => runsAs(entryOf(readJournal(folder), file)!),
        there: (file, branch) => {
          const text = branch.read(JOURNAL)
          const entry = text === undefined ? undefined : entryOf(journalEntries(text), file)
          return entry && runsAs(entry)
        },
        why: `its entry in ${JOURNAL} is not on that branch`,
      },
    })

    // Imported here rather than at the top of the file, the way the migration
    // dependencies below already are: a consumer that vendors zbc-core but
    // declares no turso instance never installs `@tursodatabase/api`, and an
    // eager import makes merely *loading* this module throw for them, which
    // took `reachable.test.ts` down with it, a test that touches no client at
    // all. Nothing needs the API client until an apply actually runs.
    const { createClient } = await import('@tursodatabase/api')
    const turso = createClient({ org: config.orgName, token: apiToken })

    // Check if database already exists
    const databases = await turso.databases.list()
    const existing = databases.find((db) => db.name === config.dbName)
    let hostname = existing?.hostname

    if (existing) {
      console.log(`  Database "${config.dbName}" already exists`)

      if (existing.group && existing.group !== config.group) {
        console.warn(`  ⚠ Drift: group is "${existing.group}" but config says "${config.group}"`)
      }
      if (existing.primaryRegion && existing.primaryRegion !== config.primaryLocation) {
        console.warn(
          `  ⚠ Drift: location is "${existing.primaryRegion}" but config says "${config.primaryLocation}"`,
        )
      }
    } else {
      // Ensure group exists
      try {
        const groups = await turso.groups.list()
        const groupExists = groups.some((g) => g.name === config.group)
        if (!groupExists) {
          await turso.groups.create(config.group, config.primaryLocation)
          console.log(`  Created group "${config.group}" at ${config.primaryLocation}`)
        }
      } catch {
        // Group may already exist; continue
      }

      const created = await turso.databases.create(config.dbName, { group: config.group })
      // Use the hostname the API RETURNS rather than rebuilding it. The old
      // code guessed `<db>-<org>.turso.io`; the API hands back a
      // region-qualified name (`...-zabaca.aws-us-west-2.turso.io`).
      //
      // HYGIENE, NOT A FIX. Both forms currently answer 200, so the guess did
      // not cause the 2026-08-01 failure; an earlier version of this comment
      // said it did and was wrong. The reason to stop guessing is that the
      // format is not ours to depend on, not that it is broken today.
      hostname = created.hostname
      console.log(`  Created database "${config.dbName}" in group "${config.group}"`)
    }
    if (!hostname) throw new Error(`Turso returned no hostname for "${config.dbName}"`)

    // Generate an auth token
    const tokenResponse = await turso.databases.createToken(config.dbName, {
      authorization: 'full-access',
    })

    const databaseUrl = `libsql://${hostname}`

    if (config.migrationsDir) {
      const { createClient: createLibsqlClient } =
        await importOptional<LibsqlClientModule>('@libsql/client')
      const { drizzle } = await importOptional<DrizzleLibsqlModule>('drizzle-orm/libsql')
      const { migrate } = await importOptional<DrizzleMigratorModule>('drizzle-orm/libsql/migrator')

      const migrationClient = createLibsqlClient({
        url: databaseUrl,
        authToken: tokenResponse.jwt,
      })
      const migrationDb = drizzle(migrationClient)

      await waitUntilReachable(() => migrationClient.execute('select 1'))

      console.log(`  Applying migrations from ${folder}`)
      await migrate(migrationDb, { migrationsFolder: folder })
      await proveApplied(migrationClient, folder, { label, dir: config.migrationsDir, main })
      console.log(`  ✓ Migrations applied`)

      migrationClient.close()
    }

    return {
      databaseUrl,
      authToken: tokenResponse.jwt,
    }
  },
  async destroy(config, ctx) {
    const apiToken = ctx.secret('TURSO_API_TOKEN')

    const { createClient } = await import('@tursodatabase/api')
    const turso = createClient({ org: config.orgName, token: apiToken })

    try {
      await turso.databases.delete(config.dbName)
      console.log(`  Deleted database "${config.dbName}"`)
    } catch (err) {
      // Gone is what the listing says, not what the delete's error says: the
      // client's errors differ by version, and a listing that fails too (a
      // rejected token, no network) proves nothing.
      const listed = await turso.databases.list().catch(() => undefined)
      if (listed && !listed.some((db) => db.name === config.dbName)) {
        console.log(`  Database "${config.dbName}" is already gone`)
        return
      }
      throw Object.assign(
        new Error(`Database "${config.dbName}" was not deleted: ${(err as Error).message}`),
        { [Symbol.for('zbc.destroy.leftStanding')]: true },
      )
    }
  },
})
