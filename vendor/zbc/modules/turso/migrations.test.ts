import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  test,
} from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import { createTestContext } from '../../src/testing'
import { tursoModule } from './index'

// Each test runs git several times: seconds on a loaded machine.
setDefaultTimeout(30_000)

/**
 * `migrationsDir`: the ledger read back, and `requireMerged`. The Turso API is
 * a stubbed `fetch`; the libsql client and drizzle's migrator are stand-ins
 * (both optional dependencies) that keep the ledger in memory and, as drizzle
 * does, run only entries dated later than the last one recorded.
 */

/** `__drizzle_migrations`. */
let ledger: Array<{ hash: string; created_at: number }>
let migrated: number

const sqlOf = (tag: string) => `CREATE TABLE t_${tag} (id);\n`
/** The row drizzle writes for a file as `folder` writes it: the sha256 of its text, and the entry's `when`. */
const ledgerRow = (tag: string, when: number) => ({
  hash: createHash('sha256').update(sqlOf(tag)).digest('hex'),
  created_at: when,
})

mock.module('@libsql/client', () => ({
  createClient: () => ({
    execute: async (sql: string) => ({
      rows: sql.includes('__drizzle_migrations') ? ledger : [],
    }),
    close: () => {},
  }),
}))
mock.module('drizzle-orm/libsql', () => ({ drizzle: (client: unknown) => client }))
mock.module('drizzle-orm/libsql/migrator', () => ({
  migrate: async (_db: unknown, opts: { migrationsFolder: string }) => {
    migrated++
    const journal = JSON.parse(
      fs.readFileSync(join(opts.migrationsFolder, 'meta', '_journal.json'), 'utf8'),
    ) as { entries: Array<{ tag: string; when: number }> }
    const last = Math.max(-1, ...ledger.map((row) => row.created_at))
    for (const { tag, when } of journal.entries) {
      if (when > last) ledger.push(ledgerRow(tag, when))
    }
  },
}))
afterAll(() => mock.restore())

const realFetch = globalThis.fetch
const outside = { ...process.env }
let root: string
let calls: string[]

beforeEach(() => {
  ledger = []
  migrated = 0
  calls = []
  root = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'turso-mig-')))
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  })
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    calls.push(url.pathname)
    const body = url.pathname.endsWith('/auth/tokens')
      ? { jwt: 'jwt' }
      : { databases: [{ Name: 'proj-prod', Hostname: 'proj-prod.example' }] }
    return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
  for (const key of Object.keys(process.env)) if (!(key in outside)) delete process.env[key]
  Object.assign(process.env, outside)
  fs.rmSync(root, { recursive: true, force: true })
})

function git(...args: string[]): void {
  const res = spawnSync('git', args, { cwd: root, env: process.env })
  if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr.toString()}`)
}

/** Write the folder: one `.sql` file per tag, and the journal dating each. */
function folder(entries: Array<[tag: string, when: number]>): void {
  fs.mkdirSync(join(root, 'drizzle', 'meta'), { recursive: true })
  for (const [tag] of entries) {
    fs.writeFileSync(join(root, 'drizzle', `${tag}.sql`), sqlOf(tag))
  }
  fs.writeFileSync(
    join(root, 'drizzle', 'meta', '_journal.json'),
    JSON.stringify({
      entries: entries.map(([tag, when], idx) => ({ idx, tag, when, breakpoints: true })),
    }),
  )
}

/** Commit everything and push it to the main branch of a bare remote beside the checkout. */
function merge(): void {
  if (!fs.existsSync(join(root, '.git'))) {
    git('init', '-q', '-b', 'main')
    git('init', '-q', '--bare', '-b', 'main', '.remote.git')
    fs.writeFileSync(join(root, '.gitignore'), '.remote.git\n')
    git('remote', 'add', 'origin', join(root, '.remote.git'))
  }
  git('add', '-A')
  git('commit', '-qm', 'merge')
  git('push', '-q', 'origin', 'main')
}

async function apply(over: Record<string, unknown> = {}): Promise<Error | undefined> {
  const config = tursoModule.configSchema.parse({
    orgName: 'acme',
    dbName: 'proj-prod',
    migrationsDir: 'drizzle',
    ...over,
  })
  return tursoModule
    .apply(config, createTestContext({ secrets: { TURSO_API_TOKEN: 't' }, projectRoot: root }))
    .then(
      () => undefined,
      (e: Error) => e,
    )
}

/** Everything `run` printed. */
async function said(run: () => Promise<unknown>): Promise<string> {
  const lines: string[] = []
  const { log, warn } = console
  console.log = console.warn = (...args: unknown[]) => void lines.push(args.join(' '))
  try {
    await run()
  } finally {
    console.log = log
    console.warn = warn
  }
  return lines.join('\n')
}

// The client is an optional dependency of a vendored copy.
const installed = await import('@tursodatabase/api').then(
  () => true,
  () => false,
)

describe.skipIf(!installed)('the ledger read back', () => {
  test('every entry with a row passes', async () => {
    folder([
      ['0000_a', 100],
      ['0001_b', 200],
    ])
    expect(await apply()).toBeUndefined()
    expect(ledger.map((r) => r.created_at)).toEqual([100, 200])
  })

  test('an entry drizzle skipped for its date fails the apply, with the way through', async () => {
    folder([
      ['0000_a', 100],
      ['0001_future', 900],
      ['0002_b', 300],
    ])
    ledger = [ledgerRow('0000_a', 100), ledgerRow('0001_future', 900)]
    const error = await apply()
    expect(error?.message).toContain('1 migration(s) in drizzle did not run: 0002_b (when 300)')
    expect(error?.message).toContain('the last one it recorded (900)')
    expect(error?.message).toContain(
      'this runs its SQL a second time on any database that already ran it',
    )
    expect(error?.message).toContain('That is safe only if it really ran')
    expect(error?.message).toContain(
      `INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('${ledgerRow('0002_b', 300).hash}', 300);`,
    )
  })

  test('a migration re-dated since it ran has run: its SQL is what the ledger holds', async () => {
    folder([
      ['0000_a', 100],
      ['0001_b', 200],
    ])
    ledger = [ledgerRow('0000_a', 100), ledgerRow('0001_b', 900)]
    const output = await said(async () => expect(await apply()).toBeUndefined())
    expect(output).toContain(
      're-dated since it ran, and counted as run because its SQL is the same: 0001_b (when 200, recorded as 900)',
    )
    expect(output).not.toContain('with no entry')
  })

  test('a re-dated row is not lent to a new migration given its old date', async () => {
    folder([
      ['0000_a', 100],
      ['0001_b', 200],
      ['0002_c', 900],
    ])
    ledger = [ledgerRow('0000_a', 100), ledgerRow('0001_b', 900), ledgerRow('other', 1000)]
    expect((await apply())?.message).toContain('did not run: 0002_c (when 900)')
  })

  /** The `changed` warnings an apply prints; it has to pass. */
  const changed = async () =>
    (await said(async () => expect(await apply()).toBeUndefined()))
      .split('\n')
      .filter((line) => line.includes('its SQL does not match what the ledger recorded'))
      .map((line) => /: (\S+): its SQL/.exec(line)![1])

  test('a file edited after it ran counts as run, and is said', async () => {
    folder([['0000_a', 100]])
    ledger = [{ hash: 'as it was', created_at: 100 }]
    expect(await changed()).toEqual(['0000_a'])
  })

  test('a new migration with the date of a row whose entry is gone is said', async () => {
    folder([
      ['0000_a', 100],
      ['0001_new', 200],
    ])
    ledger = [ledgerRow('0000_a', 100), ledgerRow('removed', 200)]
    expect(await changed()).toEqual(['0001_new'])
  })

  test('a squash given the last recorded date, with more SQL in it, is said', async () => {
    folder([['0000_squash', 200]])
    ledger = [ledgerRow('0000_a', 100), ledgerRow('0001_b', 200)]
    expect(await changed()).toEqual(['0000_squash'])
  })

  test('line endings alone are not other SQL, whichever side has CRLF', async () => {
    folder([['0000_a', 100]])
    const file = join(root, 'drizzle', '0000_a.sql')
    const crlf = sqlOf('0000_a').replace(/\n/g, '\r\n')
    // Ran from a checkout with LF, applied from one with CRLF.
    fs.writeFileSync(file, crlf)
    ledger = [ledgerRow('0000_a', 100)]
    expect(await changed()).toEqual([])
    // And the other way round, re-dated as well: the hash is all there is to match on.
    fs.writeFileSync(file, sqlOf('0000_a'))
    ledger = [{ hash: createHash('sha256').update(crlf).digest('hex'), created_at: 900 }]
    const output = await said(async () => expect(await apply()).toBeUndefined())
    expect(output).toContain('counted as run because its SQL is the same')
    expect(output).not.toContain('is not what ran')
  })

  test('a .sql file the journal does not name is said', async () => {
    folder([['0000_a', 100]])
    fs.writeFileSync(join(root, 'drizzle', '0001_loose.sql'), 'DROP TABLE t;\n')
    const output = await said(async () => expect(await apply()).toBeUndefined())
    expect(output).toContain(
      '0001_loose.sql in drizzle has no entry in meta/_journal.json, so drizzle does not run it.',
    )
  })

  test('requireMerged unset says what it would do; false says nothing', async () => {
    folder([['0000_a', 100]])
    expect(await said(() => apply())).toContain('turso "proj-prod": requireMerged is unset')
    expect(await said(() => apply({ requireMerged: false }))).not.toContain('requireMerged')
  })

  test('a row with no journal entry is said, and does not fail the apply', async () => {
    folder([['0000_a', 100]])
    ledger = [ledgerRow('0000_a', 100), ledgerRow('gone', 555)]
    const output = await said(async () => expect(await apply()).toBeUndefined())
    expect(output).toContain(
      'the ledger lists 1 migration(s) with no entry in drizzle/meta/_journal.json (created_at 555)',
    )
  })
})

describe.skipIf(!installed)('requireMerged', () => {
  test('a merged folder runs', async () => {
    folder([['0000_a', 100]])
    merge()
    expect(await apply({ requireMerged: true })).toBeUndefined()
    expect(migrated).toBe(1)
  })

  test('an unmerged migration is refused before anything is called', async () => {
    folder([['0000_a', 100]])
    merge()
    folder([
      ['0000_a', 100],
      ['0001_b', 200],
    ])
    const error = await apply({ requireMerged: true })
    expect(error?.message).toContain('0001_b.sql (not on that branch)')
    expect(error?.message).not.toContain('0000_a.sql (')
    expect(calls).toEqual([])
    expect(migrated).toBe(0)
  })

  test('a merged file re-dated in the journal here is refused', async () => {
    folder([['0000_a', 100]])
    merge()
    folder([['0000_a', 101]])
    const error = await apply({ requireMerged: true })
    expect(error?.message).toContain(
      '0000_a.sql (its entry in meta/_journal.json is not on that branch)',
    )
    expect(migrated).toBe(0)
  })

  test('an override printed for one journal difference lets no later one through', async () => {
    folder([['0000_a', 100]])
    merge()
    const takes = async () =>
      /ZBC_ALLOW_UNMERGED takes:\n {2}(\S+)/.exec(
        (await apply({ requireMerged: true }))!.message,
      )![1]!
    folder([['0000_a', 101]])
    process.env.ZBC_ALLOW_UNMERGED = await takes()
    expect(await apply({ requireMerged: true })).toBeUndefined()

    ledger = []
    folder([['0000_a', 102]])
    expect((await apply({ requireMerged: true }))?.message).toContain('0000_a.sql (its entry in')
    expect(migrated).toBe(1)
  })

  test('a merged migration neither here nor in the database is named', async () => {
    folder([
      ['0000_a', 100],
      ['0001_b', 200],
    ])
    merge()
    folder([['0000_a', 100]])
    fs.rmSync(join(root, 'drizzle', '0001_b.sql'))
    const output = await said(async () =>
      expect(await apply({ requireMerged: true })).toBeUndefined(),
    )
    expect(output).toMatch(
      /on origin\/main \([0-9a-f]{7}\) and neither in this checkout nor in the database: 0001_b\./,
    )
  })

  test('without migrationsDir it is refused', async () => {
    const error = await apply({ requireMerged: true, migrationsDir: undefined })
    expect(error?.message).toContain('declares no migrationsDir')
  })
})
