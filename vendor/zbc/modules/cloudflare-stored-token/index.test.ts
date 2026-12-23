import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createTestContext } from '../../src/testing'
import { buildPolicies, cloudflareStoredTokenModule, s3Probe, settle, storedValues } from './index'

/**
 * A token minted once and kept, for a holder that is not an apply. The real
 * `apply` and actions run against a stubbed Cloudflare; what is asserted is
 * what reached the API and what was stored.
 */

const ACCOUNT = 'acct-1'
const GROUPS = [
  {
    id: 'pg-r2-read',
    name: 'Workers R2 Storage Bucket Item Read',
    scopes: ['com.cloudflare.edge.r2.bucket'],
  },
  { id: 'pg-workers', name: 'Workers Scripts Write', scopes: ['com.cloudflare.api.account'] },
  { id: 'pg-dns', name: 'DNS Write', scopes: ['com.cloudflare.api.account.zone'] },
]

interface World {
  tokens: Array<{ id: string; name: string; value: string; status: string; policies?: unknown }>
  calls: Array<{ method: string; path: string; auth: string; body?: Record<string, unknown> }>
  /** Verify answers "not yet" this many times before the truth. */
  lag: number
}
const world = (over: Partial<World> = {}): World => ({ tokens: [], calls: [], lag: 0, ...over })

const realFetch = globalThis.fetch
const realList = s3Probe.list
const realSettle = { ...settle }
beforeEach(() => {
  settle.timeoutMs = 200
  settle.intervalMs = 1
})
afterEach(() => {
  globalThis.fetch = realFetch
  s3Probe.list = realList
  Object.assign(settle, realSettle)
  delete process.env.BORROWED_ROOT
})

const ok = (result: unknown) =>
  new Response(JSON.stringify({ success: true, errors: [], result }), { status: 200 })
const refused = (code: number, message: string) =>
  new Response(JSON.stringify({ success: false, errors: [{ code, message }], result: null }), {
    status: 403,
  })

function install(w: World): void {
  let n = 1
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString())
    const method = init?.method ?? 'GET'
    const auth = new Headers(init?.headers).get('authorization') ?? ''
    const body = init?.body
      ? (JSON.parse(init.body as string) as Record<string, unknown>)
      : undefined
    const path = url.pathname.replace(`/client/v4/accounts/${ACCOUNT}`, '')
    w.calls.push({ method, path, auth, body })

    if (path === '/tokens/permission_groups') return ok(GROUPS)
    if (path === '/tokens/verify') {
      if (w.lag > 0) {
        w.lag--
        return refused(1000, 'Invalid API Token')
      }
      const held = w.tokens.find((t) => `Bearer ${t.value}` === auth)
      return held ? ok({ id: held.id, status: held.status }) : refused(1000, 'Invalid API Token')
    }
    if (path === '/tokens' && method === 'GET')
      return ok(w.tokens.map(({ id, name }) => ({ id, name })))
    if (path === '/tokens' && method === 'POST') {
      const t = {
        id: `tok-${n}`,
        name: String(body?.name),
        value: `value-${n++}-long-enough`,
        status: 'active',
        policies: body?.policies,
      }
      w.tokens.push(t)
      return ok({ id: t.id, value: t.value })
    }
    const one = path.match(/^\/tokens\/([^/]+)(\/value)?$/)
    if (one && method === 'PUT') {
      const t = w.tokens.find((x) => x.id === one[1])!
      if (!one[2]) {
        t.policies = body?.policies
        return ok({ id: t.id })
      }
      t.value = `value-${n++}-long-enough`
      return ok(t.value)
    }
    throw new Error(`stub has no route for ${method} ${path}`)
  }) as typeof fetch
}

const config = (over: Record<string, unknown> = {}) =>
  cloudflareStoredTokenModule.configSchema.parse({
    accountId: ACCOUNT,
    tokenName: 'northfield reader',
    permissions: ['Workers Scripts Write'],
    store: { tokenValue: 'READER_TOKEN' },
    ...over,
  })
const ROOT = { CLOUDFLARE_ROOT_TOKEN: 'root-token-value' }
const act = (name: 'mint' | 'rotate', cfg = config(), secrets: Record<string, string> = ROOT) => {
  const ctx = createTestContext({ action: true, secrets })
  return { ctx, done: cloudflareStoredTokenModule.actions![name]!.run(cfg, ctx) }
}

describe('what the schema refuses', () => {
  const parse = (over: Record<string, unknown>) => () => config(over)
  test('a token that can do nothing', () => {
    expect(parse({ permissions: [] })).toThrow(/no permissions and no buckets/)
  })
  test('one S3 key without the other', () => {
    expect(parse({ store: { s3AccessKeyId: 'ID' } })).toThrow(/both S3 keys/)
  })
  test('only the S3 keys with no bucket to check them against', () => {
    expect(parse({ store: { s3AccessKeyId: 'ID', s3SecretAccessKey: 'SECRET' } })).toThrow(
      /buckets/,
    )
  })
})

describe('policies', () => {
  test('a bucket policy names only the declared buckets, beside the account and zone ones', () => {
    const policies = buildPolicies(
      config({
        permissions: ['Workers Scripts Write', 'DNS Write'],
        zoneIds: ['zone-1'],
        buckets: { names: ['mail', 'files'], permissions: ['Workers R2 Storage Bucket Item Read'] },
      }),
      GROUPS,
    )
    expect(policies.map((p) => p.resources)).toEqual([
      { 'com.cloudflare.api.account.acct-1': '*' },
      { 'com.cloudflare.api.account.zone.zone-1': '*' },
      {
        'com.cloudflare.edge.r2.bucket.acct-1_default_mail': '*',
        'com.cloudflare.edge.r2.bucket.acct-1_default_files': '*',
      },
    ])
  })
  test('an unknown permission group is named, with what the account offers', () => {
    expect(() => buildPolicies(config({ permissions: ['Nope'] }), GROUPS)).toThrow(
      /"Nope" not found/,
    )
  })
})

describe('storedValues', () => {
  test('the value and the S3 pair R2 derives from it, under the keys declared', () => {
    const values = storedValues(
      config({ store: { tokenValue: 'T', s3AccessKeyId: 'ID', s3SecretAccessKey: 'SECRET' } }),
      'tok-1',
      'the-value',
    )
    expect(values.T).toBe('the-value')
    expect(values.ID).toBe('tok-1')
    expect(values.SECRET).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('mint', () => {
  test('creates the token with the root, stores its value, and proves it works', async () => {
    const w = world()
    install(w)
    const { ctx, done } = act('mint')
    await done

    expect(w.tokens.map((t) => t.name)).toEqual(['northfield reader'])
    expect(ctx.secretsStored).toEqual({ READER_TOKEN: w.tokens[0]!.value })
    const create = w.calls.find((c) => c.method === 'POST' && c.path === '/tokens')!
    expect(create.auth).toBe('Bearer root-token-value')
    // Proven with the minted value, not the root.
    expect(w.calls.at(-1)).toMatchObject({
      path: '/tokens/verify',
      auth: `Bearer ${w.tokens[0]!.value}`,
    })
  })

  test('waits out the seconds a new token is refused for', async () => {
    const w = world({ lag: 2 })
    install(w)
    await act('mint').done
    expect(w.calls.filter((c) => c.path === '/tokens/verify')).toHaveLength(3)
  })

  test('a token still refused when the wait ends is an error that says it IS stored', async () => {
    const w = world({ lag: 10_000 })
    install(w)
    settle.timeoutMs = 5
    const { ctx, done } = act('mint')
    await expect(done).rejects.toThrow(/stored but still refused/)
    expect(Object.keys(ctx.secretsStored)).toEqual(['READER_TOKEN'])
  })

  test('refuses a name that exists: its value cannot be read again', async () => {
    const w = world({
      tokens: [{ id: 'tok-0', name: 'northfield reader', value: 'v', status: 'active' }],
    })
    install(w)
    const { ctx, done } = act('mint')
    await expect(done).rejects.toThrow(/already exists/)
    expect(ctx.secretsStored).toEqual({})
    expect(w.calls.some((c) => c.method === 'POST')).toBe(false)
  })

  test("the root may come from the command's environment, so it need not be in this file", async () => {
    const w = world()
    install(w)
    process.env.BORROWED_ROOT = 'borrowed-root'
    await act('mint', config({ rootTokenSecret: 'BORROWED_ROOT' }), {}).done
    expect(w.calls.find((c) => c.method === 'POST')!.auth).toBe('Bearer borrowed-root')
  })

  test('with no root anywhere it says which key it looked for, and calls nothing', async () => {
    const w = world()
    install(w)
    await expect(act('mint', config(), {}).done).rejects.toThrow(/CLOUDFLARE_ROOT_TOKEN/)
    expect(w.calls).toEqual([])
  })

  test('a value that could not be stored is said to be kept nowhere else', async () => {
    const w = world()
    install(w)
    const ctx = {
      ...createTestContext({ secrets: ROOT }),
      storeSecret: async () => {
        throw new Error('sops set failed')
      },
    }
    const error = await cloudflareStoredTokenModule.actions!.mint!.run(config(), ctx as never).then(
      () => undefined,
      (e: Error) => e,
    )
    expect(error?.message).toContain('sops set failed')
    expect(error?.message).toContain('not kept anywhere else')
    expect(error?.message).not.toContain(w.tokens[0]!.value)
  })
})

describe('rotate', () => {
  test('re-applies the policies, rolls the value, stores the new one, and is irreversible', async () => {
    const w = world()
    install(w)
    await act('mint').done
    const first = w.tokens[0]!.value
    const { ctx, done } = act(
      'rotate',
      config({ permissions: ['Workers Scripts Write', 'DNS Write'] }),
    )
    await done

    expect(w.tokens[0]!.value).not.toBe(first)
    expect(ctx.secretsStored).toEqual({ READER_TOKEN: w.tokens[0]!.value })
    expect(w.tokens[0]!.policies).toHaveLength(2)
    expect(cloudflareStoredTokenModule.actions!.rotate!.irreversible).toBe(true)
  })

  test('with nothing to rotate it says to mint', async () => {
    const w = world()
    install(w)
    await expect(act('rotate').done).rejects.toThrow(/mint/)
  })
})

describe('apply', () => {
  test('mints nothing, rolls nothing, and proves the stored value still works', async () => {
    const w = world()
    install(w)
    const minted = await (async () => {
      const { ctx, done } = act('mint')
      await done
      return ctx.secretsStored
    })()
    const before = w.calls.length
    const ctx = createTestContext({ secrets: minted })
    const out = await cloudflareStoredTokenModule.apply(config(), ctx)

    expect(out).toEqual({ tokenName: 'northfield reader', tokenId: 'tok-1' })
    expect(w.calls.slice(before).map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /tokens/verify',
    ])
    // The root is the actions' alone.
    expect(ctx.secretsRead).toEqual(['READER_TOKEN'])
  })

  test('before a mint it stops, names the missing key and the action, and calls nothing', async () => {
    const w = world()
    install(w)
    const error = await cloudflareStoredTokenModule.apply(config(), createTestContext()).then(
      () => undefined,
      (e: Error) => e,
    )
    expect(error?.message).toContain('READER_TOKEN')
    expect(error?.message).toContain('mint')
    expect(w.calls).toEqual([])
  })

  test('a token revoked in the dashboard fails the apply, not its holder', async () => {
    const w = world()
    install(w)
    const { ctx, done } = act('mint')
    await done
    w.tokens[0]!.status = 'disabled'
    await expect(
      cloudflareStoredTokenModule.apply(
        config(),
        createTestContext({ secrets: ctx.secretsStored }),
      ),
    ).rejects.toThrow(/disabled/)
  })

  test('stored as S3 keys only, it is proved by listing each declared bucket with them', async () => {
    install(world())
    const listed: Array<Record<string, string>> = []
    s3Probe.list = async (opts) => void listed.push(opts)
    const cfg = config({
      permissions: [],
      buckets: { names: ['mail', 'files'], permissions: ['Workers R2 Storage Bucket Item Read'] },
      store: { s3AccessKeyId: 'R2_ID', s3SecretAccessKey: 'R2_SECRET' },
    })
    const out = await cloudflareStoredTokenModule.apply(
      cfg,
      createTestContext({ secrets: { R2_ID: 'tok-9', R2_SECRET: 'derived-secret' } }),
    )
    expect(out.tokenId).toBe('tok-9')
    expect(listed.map((l) => [l.bucket, l.accessKeyId, l.secretAccessKey])).toEqual([
      ['mail', 'tok-9', 'derived-secret'],
      ['files', 'tok-9', 'derived-secret'],
    ])
  })
})
