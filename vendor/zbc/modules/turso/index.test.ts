import { afterEach, describe, expect, test } from 'bun:test'
import { tursoModule } from './index'

/**
 * `destroy` against a stubbed Turso API. It used to answer every failure of the
 * delete with "not found; skipping", a rejected token and a dropped connection
 * included.
 */

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/** The delete answers `deleted`; the listing answers `listed` (names), or fails. */
function installFetch(deleted: () => Response, listed: string[] | (() => Response)): string[] {
  const calls: string[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    const method = init?.method ?? 'GET'
    calls.push(`${method} ${url.pathname}`)
    if (method === 'DELETE') return deleted()
    if (typeof listed === 'function') return listed()
    return json({ databases: listed.map((Name) => ({ Name, Hostname: `${Name}.example` })) })
  }) as typeof fetch
  return calls
}

const ctx = { secrets: { TURSO_API_TOKEN: 'tok' }, imports: {}, projectRoot: '/tmp' }
const config = () => tursoModule.configSchema.parse({ orgName: 'acme', dbName: 'proj-prod' })
const thrown = () =>
  tursoModule.destroy!(config(), ctx).then(
    () => undefined,
    (e: Error) => e,
  )

// The client is an optional dependency of a vendored copy: a project with no
// turso instance has not installed it.
const installed = await import('@tursodatabase/api').then(
  () => true,
  () => false,
)

describe.skipIf(!installed)('turso destroy', () => {
  test('deletes the database', async () => {
    const calls = installFetch(() => json({ database: 'proj-prod' }), [])
    expect(await thrown()).toBeUndefined()
    expect(calls).toEqual(['DELETE /v1/organizations/acme/databases/proj-prod'])
  })

  test('a database the organisation no longer lists is already gone', async () => {
    installFetch(() => json({ error: 'database not found' }, 404), ['another'])
    expect(await thrown()).toBeUndefined()
  })

  test('a delete that failed on a database still listed is a failed destroy', async () => {
    installFetch(() => json({ error: 'internal error' }, 500), ['proj-prod'])
    const error = await thrown()
    expect(error?.message).toContain('Database "proj-prod" was not deleted')
    expect((error as never)?.[Symbol.for('zbc.destroy.leftStanding')]).toBe(true)
  })

  test('a rejected token is not "not found": the listing fails too', async () => {
    const unauthorized = () => json({ error: 'invalid token' }, 401)
    installFetch(unauthorized, unauthorized)
    expect((await thrown())?.message).toContain('was not deleted')
  })

  test('a network failure is a failed destroy', async () => {
    globalThis.fetch = (async () => {
      throw new Error('ECONNRESET')
    }) as unknown as typeof fetch
    expect((await thrown())?.message).toContain('ECONNRESET')
  })
})
