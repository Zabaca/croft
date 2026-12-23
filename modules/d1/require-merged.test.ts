import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import { createTestContext } from '../../src/testing'
import { d1Module } from './index'

// Each test runs git several times: seconds on a loaded machine.
setDefaultTimeout(30_000)

/**
 * `requireMerged`, against real git repositories in temporary folders: a bare
 * remote, and checkouts of it as a laptop and as CI hold one. The Cloudflare
 * API is a stubbed `fetch` and wrangler a script that records what it was
 * handed to run.
 */

/** Records each `.sql` file it is handed as applied, the way the ledger would. */
const WRANGLER = `#!/bin/sh
prev=""
for arg in "$@"; do
  if [ "$prev" = "--config" ]; then
    dir=$(sed -n 's/.*"migrations_dir":"\\([^"]*\\)".*/\\1/p' "$arg")
  fi
  prev="$arg"
done
for file in "$dir"/*.sql; do
  name=$(basename "$file")
  grep -qx "$name" "$STUB_LEDGER" 2>/dev/null || echo "$name" >> "$STUB_LEDGER"
done
echo "done"
`

const realFetch = globalThis.fetch
const outside = { ...process.env }
let base: string
let calls: string[]

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'd1-merged-')))
  // Neither this machine's git settings nor an identity it may not have.
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    STUB_LEDGER: join(base, 'ledger'),
  })
  calls = []
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input))
    calls.push(url.pathname)
    const names = fs.existsSync(process.env.STUB_LEDGER!)
      ? fs.readFileSync(process.env.STUB_LEDGER!, 'utf8').split('\n').filter(Boolean)
      : []
    const result = url.pathname.endsWith('/query')
      ? [{ success: true, results: names.map((name) => ({ name })) }]
      : [{ name: 'app-prod', uuid: 'uuid-1' }]
    return new Response(JSON.stringify({ success: true, errors: [], result }), { status: 200 })
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
  for (const key of Object.keys(process.env)) if (!(key in outside)) delete process.env[key]
  Object.assign(process.env, outside)
  fs.rmSync(base, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync('git', args, { cwd, env: process.env })
  if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr.toString()}`)
  return res.stdout.toString().trim()
}

function write(root: string, file: string, text: string): void {
  fs.mkdirSync(join(root, file, '..'), { recursive: true })
  fs.writeFileSync(join(root, file), text)
}

function commit(root: string, file: string, text: string): void {
  write(root, file, text)
  git(root, 'add', '--', file)
  git(root, 'commit', '-qm', file)
}

/** The stub is not part of the compared folder, so each checkout gets its own, untracked. */
function install(root: string): string {
  fs.mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true })
  fs.writeFileSync(join(root, 'node_modules', '.bin', 'wrangler'), WRANGLER, { mode: 0o755 })
  return root
}

const INIT = 'db/migrations/0001_init.sql'
const NEXT = 'db/migrations/0002_next.sql'

/** A remote whose main holds one migration, and a laptop's clone of it. */
function project(): { remote: string; laptop: string } {
  const remote = join(base, 'remote.git')
  git(base, 'init', '-q', '--bare', '-b', 'main', remote)
  const laptop = join(base, 'laptop')
  git(base, 'clone', '-q', remote, laptop)
  git(laptop, 'checkout', '-q', '-b', 'main')
  commit(laptop, INIT, 'CREATE TABLE a (id TEXT);\n')
  git(laptop, 'push', '-q', 'origin', 'main')
  return { remote, laptop: install(laptop) }
}

/** What CI's checkout step does: one commit deep, detached, no `origin/main`. */
function ciCheckout(remote: string, ref: string): string {
  const root = join(base, `ci-${fs.readdirSync(base).length}`)
  fs.mkdirSync(root)
  git(root, 'init', '-q')
  git(root, 'remote', 'add', 'origin', `file://${remote}`)
  git(root, 'fetch', '-q', '--depth=1', 'origin', ref)
  git(root, 'checkout', '-q', '--detach', 'FETCH_HEAD')
  // git records what it fetched as `origin/<branch>`; CI's checkout of a pull request has no such ref.
  for (const tracked of git(root, 'for-each-ref', '--format=%(refname)', 'refs/remotes').split(
    '\n',
  )) {
    if (tracked) git(root, 'update-ref', '-d', tracked)
  }
  return install(root)
}

/** Apply `db/migrations` from `root`: the error, or undefined. */
async function apply(
  root: string,
  over: Record<string, unknown> = { requireMerged: true },
): Promise<Error | undefined> {
  const config = d1Module.configSchema.parse({
    accountId: 'acct-1',
    databaseName: 'app-prod',
    migrationsDir: 'db/migrations',
    ...over,
  })
  return d1Module
    .apply(config, createTestContext({ secrets: { CLOUDFLARE_API_TOKEN: 't' }, projectRoot: root }))
    .then(
      () => undefined,
      (e: Error) => e,
    )
}

const ran = () => fs.existsSync(process.env.STUB_LEDGER!)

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

/** Refused, naming `file`, with the database neither looked up nor migrated. */
function expectRefused(error: Error | undefined, file: string): void {
  expect(error?.message).toContain('not migrating, and nothing was touched')
  expect(error?.message).toContain(file)
  expect(calls).toEqual([])
  expect(ran()).toBe(false)
}

describe('requireMerged on a laptop', () => {
  test('files that are on main run', async () => {
    const { laptop } = project()
    expect(await apply(laptop)).toBeUndefined()
    expect(ran()).toBe(true)
  })

  test('a migration committed and not pushed is refused, by name, with what to do', async () => {
    const { laptop } = project()
    commit(laptop, NEXT, 'CREATE TABLE b (id TEXT);\n')
    const error = await apply(laptop)
    expectRefused(error, '0002_next.sql (not on that branch)')
    expect(error?.message).not.toContain('0001_init.sql (')
    expect(error?.message).toContain('are not what origin/main (')
    // What to do comes first, then whose call the way past it is.
    const message = error!.message
    expect(message.indexOf('Merge them:')).toBeGreaterThan(0)
    expect(message.indexOf('ZBC_ALLOW_UNMERGED')).toBeGreaterThan(message.indexOf('Merge them:'))
    expect(message).toContain(
      `Running them unmerged on database "app-prod" is a person's decision: an agent asks its user first.`,
    )
    expect(message).toMatch(/ZBC_ALLOW_UNMERGED takes:\n {2}app-prod:0002_next\.sql@[0-9a-f]{12}$/)
    // Not a command line to paste.
    expect(message).not.toContain('ZBC_ALLOW_UNMERGED=')
  })

  test('a file git ignores is not merged either', async () => {
    const { laptop } = project()
    write(laptop, '.gitignore', 'db/migrations/0002_*\n')
    write(laptop, NEXT, 'CREATE TABLE b (id TEXT);\n')
    expectRefused(await apply(laptop), '0002_next.sql (not on that branch)')
  })

  test('a merged migration edited here is refused', async () => {
    const { laptop } = project()
    write(laptop, INIT, 'CREATE TABLE a (id TEXT, more TEXT);\n')
    expectRefused(await apply(laptop), "0001_init.sql (differs from that branch's)")
  })

  test('a checkout that is behind main runs what it has', async () => {
    const { remote, laptop } = project()
    const other = join(base, 'other')
    git(base, 'clone', '-q', remote, other)
    commit(other, NEXT, 'CREATE TABLE b (id TEXT);\n')
    git(other, 'push', '-q', 'origin', 'main')
    expect(await apply(laptop)).toBeUndefined()
    expect(ran()).toBe(true)
    // Asking did not make a full clone shallow.
    expect(git(laptop, 'rev-parse', '--is-shallow-repository')).toBe('false')
  })

  test('the remote is asked, not the checkout’s stale origin/main', async () => {
    const { remote, laptop } = project()
    const other = join(base, 'other')
    git(base, 'clone', '-q', remote, other)
    git(other, 'rm', '-q', INIT)
    git(other, 'commit', '-qm', 'withdrawn')
    git(other, 'push', '-q', 'origin', 'main')
    expectRefused(await apply(laptop), '0001_init.sql (not on that branch)')
  })

  test('a row the ledger has and this older checkout does not is said to be on main', async () => {
    const { remote, laptop } = project()
    const other = join(base, 'other')
    git(base, 'clone', '-q', remote, other)
    commit(other, NEXT, 'CREATE TABLE b (id TEXT);\n')
    git(other, 'push', '-q', 'origin', 'main')
    fs.writeFileSync(process.env.STUB_LEDGER!, '0001_init.sql\n0002_next.sql\n')
    const output = await said(async () => expect(await apply(laptop)).toBeUndefined())
    expect(output).toMatch(/0002_next\.sql \(on origin\/main \([0-9a-f]{7}\)\)/)
  })

  test('a project in a folder of its repository is compared at that folder', async () => {
    const { laptop } = project()
    commit(laptop, 'apps/shop/db/migrations/0001_shop.sql', 'CREATE TABLE s (id);\n')
    git(laptop, 'push', '-q', 'origin', 'main')
    const shop = install(join(laptop, 'apps', 'shop'))
    expect(await apply(shop)).toBeUndefined()
    write(shop, NEXT, 'CREATE TABLE b (id TEXT);\n')
    calls = []
    fs.rmSync(process.env.STUB_LEDGER!)
    expectRefused(await apply(shop), '0002_next.sql (not on that branch)')
  })

  test('{ branch } names the main branch', async () => {
    const { laptop } = project()
    commit(laptop, NEXT, 'CREATE TABLE b (id TEXT);\n')
    git(laptop, 'push', '-q', 'origin', 'main:release')
    expectRefused(await apply(laptop), '0002_next.sql')
    expect(await apply(laptop, { requireMerged: { branch: 'release' } })).toBeUndefined()

    // A refusal under it says where to merge: that branch, not main.
    calls = []
    fs.rmSync(process.env.STUB_LEDGER!)
    write(laptop, 'db/migrations/0003_later.sql', 'DROP TABLE a;\n')
    const error = await apply(laptop, { requireMerged: { branch: 'release' } })
    expectRefused(error, '0003_later.sql (not on that branch)')
    expect(error?.message).toContain('Merge them: commit, merge into release, push')
    const unread = await apply(laptop, { requireMerged: { branch: 'nowhere' } })
    expect(unread?.message).toContain('the branch nowhere could not be read')
  })

  test('a repository with no remote, or a folder that is no repository, is refused', async () => {
    const lone = install(join(base, 'lone'))
    git(base, 'init', '-q', '-b', 'main', lone)
    commit(lone, INIT, 'CREATE TABLE a (id);\n')
    expectRefused(await apply(lone), 'this repository has no remote')
    fs.rmSync(join(lone, '.git'), { recursive: true })
    expectRefused(await apply(lone), 'the main branch could not be read')
  })

  test('false, unmerged migrations run and nothing is said: a preview is for exactly those', async () => {
    const { laptop } = project()
    write(laptop, NEXT, 'CREATE TABLE b (id TEXT);\n')
    const output = await said(async () =>
      expect(await apply(laptop, { requireMerged: false })).toBeUndefined(),
    )
    expect(output).not.toContain('requireMerged')
    expect(fs.readFileSync(process.env.STUB_LEDGER!, 'utf8')).toContain('0002_next.sql')
  })

  test('unset, they run, and one line says what requireMerged would do', async () => {
    const { laptop } = project()
    write(laptop, NEXT, 'CREATE TABLE b (id TEXT);\n')
    const output = await said(async () => expect(await apply(laptop, {})).toBeUndefined())
    expect(output.split('\n').filter((line) => line.includes('requireMerged'))).toEqual([
      '  d1 "app-prod": requireMerged is unset, so migrations run whether or not they are merged. requireMerged: true lets only migrations that are on the main branch reach this database; false (a preview) silences this line.',
    ])
    expect(ran()).toBe(true)
  })

  test('a merged migration neither here nor in the database is named', async () => {
    const { remote, laptop } = project()
    const other = join(base, 'other')
    git(base, 'clone', '-q', remote, other)
    commit(other, NEXT, 'CREATE TABLE b (id TEXT);\n')
    git(other, 'push', '-q', 'origin', 'main')
    const output = await said(async () => expect(await apply(laptop)).toBeUndefined())
    expect(output).toMatch(
      /on origin\/main \([0-9a-f]{7}\) and neither in this checkout nor in the database: 0002_next\.sql\./,
    )
  })

  test('a dotfile, which older wranglers run, is guarded, and never called pending or unknown', async () => {
    const { laptop } = project()
    write(laptop, 'db/migrations/.0002_hidden.sql', 'DROP TABLE a;\n')
    expectRefused(await apply(laptop), '.0002_hidden.sql (not on that branch)')

    commit(laptop, 'db/migrations/.0002_hidden.sql', 'DROP TABLE a;\n')
    git(laptop, 'push', '-q', 'origin', 'main')
    // A newer wrangler skips it: not pending.
    expect(await apply(laptop)).toBeUndefined()
    // An older one ran it: its row has a file.
    fs.appendFileSync(process.env.STUB_LEDGER!, '.0002_hidden.sql\n')
    const output = await said(async () => expect(await apply(laptop)).toBeUndefined())
    expect(output).not.toContain('with no file')
  })
})

describe('requireMerged in a CI checkout', () => {
  test('main’s own commit runs, one commit deep and detached', async () => {
    const { remote } = project()
    const ci = ciCheckout(remote, 'main')
    expect(git(ci, 'for-each-ref', 'refs/remotes')).toBe('')
    expect(await apply(ci)).toBeUndefined()
    expect(ran()).toBe(true)
  })

  test('a pull request’s checkout with a new migration is refused', async () => {
    const { remote, laptop } = project()
    commit(laptop, NEXT, 'CREATE TABLE b (id TEXT);\n')
    git(laptop, 'push', '-q', 'origin', 'main:feature')
    expectRefused(await apply(ciCheckout(remote, 'feature')), '0002_next.sql (not on that branch)')
  })

  test('main having moved on is fetched, and nothing of the checkout’s moves', async () => {
    const { remote, laptop } = project()
    commit(laptop, 'one', '1')
    commit(laptop, 'two', '2')
    git(laptop, 'push', '-q', 'origin', 'main')
    const ci = join(base, 'deep')
    git(base, 'clone', '-q', '--depth=3', `file://${remote}`, ci)
    install(ci)
    commit(laptop, NEXT, 'CREATE TABLE b (id TEXT);\n')
    git(laptop, 'push', '-q', 'origin', 'main')
    fs.writeFileSync(join(ci, '.git', 'FETCH_HEAD'), 'as the job left it\n')
    const state = () => [
      git(ci, 'for-each-ref'),
      fs.readFileSync(join(ci, '.git', 'FETCH_HEAD'), 'utf8'),
      fs.readFileSync(join(ci, '.git', 'shallow'), 'utf8'),
    ]
    const before = state()

    expect(await apply(ci)).toBeUndefined()

    expect(state()).toEqual(before)
    // And a later step can still diff against main: fetch it, as CI would, and there is a merge base.
    git(ci, 'fetch', '-q', 'origin', 'main')
    expect(git(ci, 'merge-base', 'HEAD', 'origin/main')).toBe(git(ci, 'rev-parse', 'HEAD'))
  })

  test('a submodule whose remote is gone does not refuse a merged migration', async () => {
    const { remote, laptop } = project()
    const lib = join(base, 'lib.git')
    git(base, 'init', '-q', '--bare', '-b', 'main', lib)
    const seed = join(base, 'seed')
    git(base, 'clone', '-q', lib, seed)
    git(seed, 'checkout', '-q', '-b', 'main')
    commit(seed, 'lib.txt', 'lib')
    git(seed, 'push', '-q', 'origin', 'main')
    git(laptop, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'lib')
    git(laptop, 'commit', '-qm', 'submodule')
    git(laptop, 'push', '-q', 'origin', 'main')
    const other = join(base, 'other')
    git(base, 'clone', '-q', remote, other)
    commit(other, 'unrelated', 'x')
    git(other, 'push', '-q', 'origin', 'main')
    git(laptop, 'config', 'fetch.recurseSubmodules', 'true')
    fs.rmSync(lib, { recursive: true })

    expect((await apply(laptop))?.message).toBeUndefined()
    expect(ran()).toBe(true)
  })

  test('a fetch that fails in CI names what the job needs', async () => {
    const { remote } = project()
    const ci = ciCheckout(remote, 'main')
    fs.rmSync(remote, { recursive: true })
    process.env.CI = 'true'
    const error = await apply(ci)
    expectRefused(error, 'the main branch could not be read')
    expect(error?.message).toContain('contents: read')
    expect(error?.message).toContain('persist-credentials')
  })
})

/** The value a refusal says the override takes. */
const token = (error: Error | undefined) =>
  /ZBC_ALLOW_UNMERGED takes:\n {2}(\S+)/.exec(error!.message)![1]!

describe('ZBC_ALLOW_UNMERGED', () => {
  test('the value the refusal prints lets exactly those files through', async () => {
    const { laptop } = project()
    write(laptop, NEXT, 'CREATE TABLE b (id TEXT);\n')
    process.env.ZBC_ALLOW_UNMERGED = token(await apply(laptop))
    expect(await apply(laptop)).toBeUndefined()
    expect(fs.readFileSync(process.env.STUB_LEDGER!, 'utf8')).toContain('0002_next.sql')
  })

  test('left set, it allows no other file, no other content and no other database', async () => {
    const { laptop } = project()
    write(laptop, NEXT, 'CREATE TABLE b (id TEXT);\n')
    process.env.ZBC_ALLOW_UNMERGED = token(await apply(laptop))

    write(laptop, 'db/migrations/0003_other.sql', 'DROP TABLE a;\n')
    const error = await apply(laptop)
    expectRefused(error, '0003_other.sql')
    expect(error?.message).not.toContain('0002_next.sql (')
    fs.rmSync(join(laptop, 'db/migrations/0003_other.sql'))

    write(laptop, NEXT, 'DROP TABLE a;\n')
    expectRefused(await apply(laptop), '0002_next.sql')

    write(laptop, NEXT, 'CREATE TABLE b (id TEXT);\n')
    expectRefused(await apply(laptop, { requireMerged: true, databaseName: 'other' }), 'next.sql')
  })
})
