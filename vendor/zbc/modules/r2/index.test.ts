import { afterEach, describe, expect, test } from 'bun:test'
import { lifecycleBody, r2Module } from './index'

/**
 * The r2 module had no test until 2026-09-02, which is how it kept a private
 * copy of the Cloudflare envelope long after `../cloudflare-api` existed: there
 * was nothing to notice that the copy and the seam had drifted.
 *
 * These drive the REAL apply/destroy against a stubbed `globalThis.fetch`, so
 * what is asserted is what reached the API: a converge that creates nothing
 * when the bucket is already there, a create when it is not, the scope hint on
 * a 10000, and a destroy that says when the bucket is still there.
 */

/** What the engine reads to let an ephemeral apply go on past a delete that failed. */
const LEFT_STANDING = Symbol.for('zbc.destroy.leftStanding')

interface RecordedCall {
  method: string
  path: string
  body?: Record<string, unknown>
}

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

/** Stub the API with a fixed set of existing buckets, recording every call. */
function installFetchStub(opts: {
  buckets?: string[]
  /** First-match override: `[payload, status]` short-circuits a route. */
  override?: (method: string, path: string) => [unknown, number] | undefined
}): RecordedCall[] {
  const calls: RecordedCall[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString())
    const method = init?.method ?? 'GET'
    const call: RecordedCall = { method, path: url.pathname }
    if (init?.body) call.body = JSON.parse(init.body as string)
    calls.push(call)

    const respond = (result: unknown, status = 200) =>
      new Response(JSON.stringify({ success: true, errors: [], result }), { status })

    const overridden = opts.override?.(method, url.pathname)
    if (overridden) return new Response(JSON.stringify(overridden[0]), { status: overridden[1] })

    if (method === 'GET' && url.pathname.endsWith('/r2/buckets')) {
      return respond({ buckets: (opts.buckets ?? []).map((name) => ({ name })) })
    }
    return respond(null)
  }) as typeof fetch
  return calls
}

const CTX = { secrets: { CLOUDFLARE_API_TOKEN: 'tok' }, imports: {}, projectRoot: '/tmp' }
const config = (over: Record<string, unknown> = {}) =>
  r2Module.configSchema.parse({ accountId: 'acct-1', bucketName: 'proj-prod', ...over })

const creates = (calls: RecordedCall[]) =>
  calls.filter((c) => c.method === 'POST' && c.path.endsWith('/r2/buckets'))

describe('apply converges', () => {
  test('an existing bucket is left alone: no create, no delete', async () => {
    const calls = installFetchStub({ buckets: ['proj-prod', 'other'] })
    const out = await r2Module.apply(config(), CTX)

    expect(out).toEqual({ bucketName: 'proj-prod' })
    expect(creates(calls)).toHaveLength(0)
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0)
  })

  test('a missing bucket is created, with the location hint when one is given', async () => {
    const calls = installFetchStub({ buckets: ['other'] })
    await r2Module.apply(config({ locationHint: 'wnam' }), CTX)

    expect(creates(calls)).toHaveLength(1)
    expect(creates(calls)[0]!.body).toEqual({ name: 'proj-prod', locationHint: 'wnam' })
  })

  test('a rejected token names the one scope this module needs', async () => {
    const calls = installFetchStub({
      override: () => [
        {
          success: false,
          result: null,
          errors: [{ code: 10000, message: 'Authentication error' }],
        },
        403,
      ],
    })

    let error: Error | undefined
    try {
      await r2Module.apply(config(), CTX)
    } catch (e) {
      error = e as Error
    }

    expect(error).toBeDefined()
    expect(error!.message).toContain('Account → Workers R2 Storage: Edit')
    expect(error!.message).toContain('https://dash.cloudflare.com/profile/api-tokens')
    // Nothing was created off the back of a failed listing.
    expect(creates(calls)).toHaveLength(0)
  })
})

const refused = (status: number, code: number, message: string) => ({
  override: (method: string): [unknown, number] | undefined =>
    method === 'DELETE'
      ? [{ success: false, result: null, errors: [{ code, message }] }, status]
      : undefined,
})

describe('destroy', () => {
  test('deletes the bucket', async () => {
    const calls = installFetchStub({ buckets: ['proj-prod'] })
    await r2Module.destroy!(config(), CTX)

    const deletes = calls.filter((c) => c.method === 'DELETE')
    expect(deletes).toHaveLength(1)
    expect(deletes[0]!.path).toBe('/client/v4/accounts/acct-1/r2/buckets/proj-prod')
  })

  const thrown = () =>
    r2Module.destroy!(config(), CTX).then(
      () => undefined,
      (e: Error) => e,
    )

  test('a bucket that is already gone is a success', async () => {
    installFetchStub(refused(404, 10006, 'The specified bucket does not exist.'))
    expect(await thrown()).toBeUndefined()
  })

  test.each([
    ['a non-empty bucket', 409, 10008, 'The bucket you tried to delete is not empty'],
    ['a rejected token', 403, 10000, 'Authentication error'],
    ['a server error', 500, 10001, 'internal'],
  ])('%s is a failed destroy, and says the bucket stands', async (_what, status, code, message) => {
    installFetchStub(refused(status, code, message))
    const error = await thrown()
    expect(error?.message).toContain('Bucket "proj-prod" was not deleted')
    expect((error as never)?.[LEFT_STANDING]).toBe(true)
  })

  test('a network failure is a failed destroy', async () => {
    globalThis.fetch = (async () => {
      throw new Error('ECONNRESET')
    }) as unknown as typeof fetch
    expect((await thrown())?.message).toContain('ECONNRESET')
  })
})

describe('apiToken', () => {
  /** Every Authorization header the API saw, wrapped around the usual stub. */
  function recordTokens(): string[] {
    const tokens: string[] = []
    const stub = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      tokens.push(new Headers(init?.headers).get('authorization') ?? '')
      return stub(input, init)
    }) as typeof fetch
    return tokens
  }
  const rejected = () =>
    installFetchStub({
      override: () => [
        {
          success: false,
          result: null,
          errors: [{ code: 10000, message: 'Authentication error' }],
        },
        403,
      ],
    })
  const minted = { ...CTX, imports: { 'bucket-token': { tokenValue: 'minted-tok' } } }
  const fromImport = { apiToken: { from: 'bucket-token', output: 'tokenValue' } }

  test('an imported token is the one apply and destroy use', async () => {
    installFetchStub({ buckets: [] })
    const tokens = recordTokens()
    await r2Module.apply(config(fromImport), minted)
    await r2Module.destroy!(config(fromImport), minted)
    expect(new Set(tokens)).toEqual(new Set(['Bearer minted-tok']))
  })

  test('a named secret is read in place of CLOUDFLARE_API_TOKEN', async () => {
    installFetchStub({ buckets: [] })
    const tokens = recordTokens()
    await r2Module.apply(config({ apiToken: { secret: 'CLIENT_R2_TOKEN' } }), {
      ...CTX,
      secrets: { CLIENT_R2_TOKEN: 'client-tok' },
    })
    expect(new Set(tokens)).toEqual(new Set(['Bearer client-tok']))
  })

  test('an instance that is not imported fails before any call', async () => {
    const calls = installFetchStub({ buckets: [] })
    const error = await r2Module
      .apply(config({ apiToken: { from: 'ghost', output: 'tokenValue' } }), CTX)
      .then(
        () => undefined,
        (e: Error) => e,
      )
    expect(error?.message).toContain('ghost')
    expect(calls).toHaveLength(0)
  })

  test('a rejected imported token is named by where it came from, not as CLOUDFLARE_API_TOKEN', async () => {
    rejected()
    const error = await r2Module.apply(config(fromImport), minted).then(
      () => undefined,
      (e: Error) => e,
    )
    expect(error?.message).toContain('bucket-token')
    expect(error?.message).toContain('Workers R2 Storage: Edit')
    expect(error?.message).not.toContain('CLOUDFLARE_API_TOKEN')
  })

  test('a rejected named secret is named by its key', async () => {
    rejected()
    const error = await r2Module
      .apply(config({ apiToken: { secret: 'CLIENT_R2_TOKEN' } }), {
        ...CTX,
        secrets: { CLIENT_R2_TOKEN: 'client-tok' },
      })
      .then(
        () => undefined,
        (e: Error) => e,
      )
    expect(error?.message).toContain('CLIENT_R2_TOKEN')
    expect(error?.message).not.toContain('CLOUDFLARE_API_TOKEN')
  })
})

describe('lifecycle', () => {
  test('days become maxAge seconds under the declared prefix, and an absent prefix is the whole bucket', () => {
    expect(
      lifecycleBody([
        { id: 'tapes-90d', prefix: 'tapes/', deleteAfterDays: 90, enabled: true },
        { id: 'all', deleteAfterDays: 1, enabled: false },
      ]),
    ).toEqual({
      rules: [
        {
          id: 'tapes-90d',
          enabled: true,
          conditions: { prefix: 'tapes/' },
          deleteObjectsTransition: { condition: { type: 'Age', maxAge: 7776000 } },
        },
        {
          id: 'all',
          enabled: false,
          conditions: { prefix: '' },
          deleteObjectsTransition: { condition: { type: 'Age', maxAge: 86400 } },
        },
      ],
    })
  })

  test('declared rules are PUT whole on every apply; an absent key sends nothing', async () => {
    const puts = (calls: RecordedCall[]) => calls.filter((c) => c.path.endsWith('/lifecycle'))

    const untouched = installFetchStub({ buckets: ['proj-prod'] })
    await r2Module.apply(config(), CTX)
    expect(puts(untouched)).toHaveLength(0)

    const declared = installFetchStub({ buckets: ['proj-prod'] })
    await r2Module.apply(
      config({ lifecycle: [{ id: 'old', prefix: 'tmp/', deleteAfterDays: 30 }] }),
      CTX,
    )
    expect(puts(declared)).toEqual([
      {
        method: 'PUT',
        path: '/client/v4/accounts/acct-1/r2/buckets/proj-prod/lifecycle',
        body: lifecycleBody([{ id: 'old', prefix: 'tmp/', deleteAfterDays: 30, enabled: true }]),
      },
    ])

    // No rules is a declaration too, and is sent.
    const cleared = installFetchStub({ buckets: ['proj-prod'] })
    await r2Module.apply(config({ lifecycle: [] }), CTX)
    expect(puts(cleared)[0]?.body).toEqual({ rules: [] })
  })
})
