import { afterEach, describe, expect, test } from 'bun:test'
import { cloudflareZoneModule } from './index'

/**
 * End-to-end tests for the cloudflare-zone module, at the provisioning seam:
 * given a declared zone and a recorded API surface, the right calls are made.
 *
 * Same pattern as `vendor/zbc/modules/cloudflare-token/index.test.ts`: the
 * REAL `apply` runs against a stubbed `globalThis.fetch`. The difference is
 * that this stub is a tiny in-memory Cloudflare DNS: POST/PATCH/DELETE mutate
 * its record store. That is what makes the no-op assertion honest: apply
 * twice against one stub and the second pass sees the world the first pass
 * left behind, so "zero mutating calls" means the converge really settled.
 *
 * Nothing here touches the network (spec: "nothing in the test suite may
 * require network access to Cloudflare").
 */

interface RecordedCall {
  method: string
  url: string
  body?: Record<string, unknown>
  authorization?: string
}

interface CfRecord {
  id: string
  type: string
  name: string
  content: string
  ttl: number
  proxied?: boolean
  priority?: number
  data?: Record<string, unknown>
}

interface CfSetting {
  id: string
  value: string
  editable?: boolean
}

interface StubState {
  /** zone name → the zone as the API would report it. `POST /zones` adds to it. */
  zones?: Record<string, { id: string; accountId: string; nameServers?: string[]; status?: string }>
  /** zone id → its records. Mutated in place by POST/PATCH/DELETE. */
  records?: Record<string, CfRecord[]>
  /** zone id → its settings, as `GET /zones/:id/settings` reports them. */
  settings?: Record<string, CfSetting[]>
  /** First-match override: return a CF envelope to short-circuit a route. */
  override?: (method: string, url: string) => unknown | undefined
}

/**
 * What Cloudflare stores for a written SRV, as read back live on 2026-09-30:
 * `content` is `weight port target` with no priority, and priority is a field
 * of its own. The write sends only `data`; the stub derives the rest the same
 * way, so a second apply compares against the shape the real API returns.
 */
function srvFields(data: Record<string, unknown>): Partial<CfRecord> {
  return {
    content: `${data.weight} ${data.port} ${data.target}`,
    priority: data.priority as number,
    data,
  }
}

const realFetch = globalThis.fetch
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/** A stub zone as `GET /zones` and `POST /zones` report it. */
const zoneView = (name: string, zone: NonNullable<StubState['zones']>[string]) => ({
  id: zone.id,
  name,
  status: zone.status ?? 'active',
  account: { id: zone.accountId },
  name_servers: zone.nameServers ?? ['ns1.example', 'ns2.example'],
})

function installFetchStub(state: StubState): { calls: RecordedCall[]; state: StubState } {
  const calls: RecordedCall[] = []
  const envelope = (result: unknown, extra: Record<string, unknown> = {}) => ({
    success: true,
    errors: [],
    result,
    ...extra,
  })
  let nextId = 1

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = init?.method ?? 'GET'
    const headers = (init?.headers ?? {}) as Record<string, string>
    const call: RecordedCall = { method, url, authorization: headers['Authorization'] }
    if (init?.body) call.body = JSON.parse(init.body as string)
    calls.push(call)

    const respond = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), { status })

    const overridden = state.override?.(method, url)
    if (overridden !== undefined) return respond(overridden)

    const u = new URL(url)
    const path = u.pathname

    if (method === 'GET' && path === '/client/v4/zones') {
      const name = u.searchParams.get('name') ?? ''
      const zone = state.zones?.[name]
      return respond(envelope(zone ? [zoneView(name, zone)] : []))
    }
    if (method === 'POST' && path === '/client/v4/zones') {
      // A new zone, as Cloudflare answers it: pending, with its own pair.
      const body = call.body as { name: string; account: { id: string } }
      const zone = {
        id: `zone-created-${nextId++}`,
        accountId: body.account.id,
        nameServers: ['ana.ns.cloudflare.com', 'bob.ns.cloudflare.com'],
        status: 'pending',
      }
      state.zones = { ...state.zones, [body.name]: zone }
      return respond(envelope(zoneView(body.name, zone)))
    }

    const listMatch = /^\/client\/v4\/zones\/([^/]+)\/dns_records$/.exec(path)
    if (listMatch && method === 'GET') {
      const zoneId = listMatch[1]!
      const all = state.records?.[zoneId] ?? []
      return respond(
        envelope(all, {
          result_info: { page: 1, per_page: 100, count: all.length, total_pages: 1 },
        }),
      )
    }
    if (listMatch && method === 'POST') {
      const zoneId = listMatch[1]!
      const body = call.body as Record<string, unknown>
      const created: CfRecord = {
        id: `rec-new-${nextId++}`,
        type: String(body.type),
        name: String(body.name),
        content: String(body.content),
        ttl: Number(body.ttl ?? 1),
        proxied: body.proxied as boolean | undefined,
        priority: body.priority as number | undefined,
        ...(body.data ? srvFields(body.data as Record<string, unknown>) : {}),
      }
      state.records ??= {}
      ;(state.records[zoneId] ??= []).push(created)
      return respond(envelope(created))
    }

    const oneMatch = /^\/client\/v4\/zones\/([^/]+)\/dns_records\/([^/]+)$/.exec(path)
    if (oneMatch) {
      const [, zoneId, recordId] = oneMatch as unknown as [string, string, string]
      const list = state.records?.[zoneId] ?? []
      const index = list.findIndex((r) => r.id === recordId)
      if (index < 0) {
        return respond({
          success: false,
          errors: [{ message: `record ${recordId} not found` }],
          result: null,
        })
      }
      if (method === 'PATCH' || method === 'PUT') {
        const body = call.body as Record<string, unknown>
        const updated: CfRecord = {
          ...list[index]!,
          type: String(body.type ?? list[index]!.type),
          name: String(body.name ?? list[index]!.name),
          content: String(body.content ?? list[index]!.content),
          ttl: Number(body.ttl ?? list[index]!.ttl),
          proxied: 'proxied' in body ? (body.proxied as boolean) : list[index]!.proxied,
          priority: 'priority' in body ? (body.priority as number) : list[index]!.priority,
          ...(body.data ? srvFields(body.data as Record<string, unknown>) : {}),
        }
        list[index] = updated
        return respond(envelope(updated))
      }
      if (method === 'DELETE') {
        list.splice(index, 1)
        return respond(envelope({ id: recordId }))
      }
    }

    const settingsMatch = /^\/client\/v4\/zones\/([^/]+)\/settings$/.exec(path)
    if (settingsMatch && method === 'GET') {
      return respond(envelope(state.settings?.[settingsMatch[1]!] ?? []))
    }

    const oneSettingMatch = /^\/client\/v4\/zones\/([^/]+)\/settings\/([^/]+)$/.exec(path)
    if (oneSettingMatch && method === 'PATCH') {
      const [, zoneId, settingId] = oneSettingMatch as unknown as [string, string, string]
      const setting = (state.settings?.[zoneId] ?? []).find((s) => s.id === settingId)
      if (!setting) {
        return respond({
          success: false,
          errors: [{ message: `setting ${settingId} not found` }],
          result: null,
        })
      }
      setting.value = String((call.body as Record<string, unknown>).value)
      return respond(envelope(setting))
    }

    return respond({
      success: false,
      errors: [{ message: `no stub route: ${method} ${path}` }],
      result: null,
    })
  }) as typeof fetch

  return { calls, state }
}

afterEach(() => {
  globalThis.fetch = realFetch
})

const ZONE = 'example.test'
const ZONES = { [ZONE]: { id: 'zone-1', accountId: 'acct-1' } }

const ctx = (imports?: Record<string, unknown>) => ({
  secrets: {},
  imports: imports ?? { 'zone-token': { tokenValue: 'dns-tok' } },
  projectRoot: '/tmp',
})

function parseConfig(overrides: Record<string, unknown> = {}) {
  return cloudflareZoneModule.configSchema.parse({
    accountId: 'acct-1',
    zone: ZONE,
    apiToken: { from: 'zone-token', output: 'tokenValue' },
    records: [],
    ...overrides,
  })
}

async function runApply(opts: {
  config?: Record<string, unknown>
  state?: StubState
  imports?: Record<string, unknown>
  stub?: { calls: RecordedCall[]; state: StubState }
}): Promise<{ result?: Record<string, unknown>; error?: Error; calls: RecordedCall[] }> {
  const stub = opts.stub ?? installFetchStub({ zones: ZONES, ...opts.state })
  const before = stub.calls.length
  let result: Record<string, unknown> | undefined
  let error: Error | undefined
  try {
    result = (await cloudflareZoneModule.apply(
      parseConfig(opts.config),
      ctx(opts.imports),
    )) as Record<string, unknown>
  } catch (e) {
    error = e as Error
  }
  return { result, error, calls: stub.calls.slice(before) }
}

const mutations = (calls: RecordedCall[]) => calls.filter((c) => MUTATING.has(c.method))
const byMethod = (calls: RecordedCall[], method: string) => calls.filter((c) => c.method === method)

/** Capture console.log for the duration of `fn`. */
async function captureLog(fn: () => Promise<unknown>): Promise<string> {
  const lines: string[] = []
  const realLog = console.log
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(' '))
  try {
    await fn()
  } finally {
    console.log = realLog
  }
  return lines.join('\n')
}

const APEX_AAAA = { type: 'AAAA', name: '@', content: '100::', proxied: true }
const WWW_AAAA = { type: 'AAAA', name: 'www', content: '100::', proxied: true }

describe('cloudflare-zone apply: create path', () => {
  test('declared records absent from the zone are created, and nothing else is called', async () => {
    const { result, error, calls } = await runApply({
      config: {
        records: [
          APEX_AAAA,
          WWW_AAAA,
          { type: 'TXT', name: '_proof', content: 'hello', ttl: 300 },
          { type: 'MX', name: '@', content: 'mx.example.net', priority: 10 },
        ],
      },
      state: { records: { 'zone-1': [] } },
    })
    expect(error).toBeUndefined()

    const posts = byMethod(calls, 'POST')
    expect(posts).toHaveLength(4)
    expect(byMethod(calls, 'PATCH')).toHaveLength(0)
    expect(byMethod(calls, 'DELETE')).toHaveLength(0)

    // Relative names are expanded to FQDNs; `@` means the apex.
    expect(posts[0]!.body).toEqual({
      type: 'AAAA',
      name: 'example.test',
      content: '100::',
      ttl: 1,
      proxied: true,
    })
    expect(posts[1]!.body).toEqual({
      type: 'AAAA',
      name: 'www.example.test',
      content: '100::',
      ttl: 1,
      proxied: true,
    })
    // A TXT record must not carry `proxied` at all: Cloudflare has no such
    // concept for it, and sending `false` would look like a deliberate choice.
    expect(posts[2]!.body).toEqual({
      type: 'TXT',
      name: '_proof.example.test',
      content: 'hello',
      ttl: 300,
    })
    expect(posts[3]!.body).toEqual({
      type: 'MX',
      name: 'example.test',
      content: 'mx.example.net',
      ttl: 1,
      priority: 10,
    })

    expect(result?.zoneId).toBe('zone-1')
    expect(result?.zoneName).toBe(ZONE)
    expect(result?.created).toBe(4)
    expect(result?.updated).toBe(0)
    expect(result?.deleted).toBe(0)
    expect(result?.changed).toBe(true)
    expect(result?.undeclared).toEqual([])
  })

  test('every call carries the imported instance’s token as a Bearer', async () => {
    const { calls } = await runApply({
      config: { records: [APEX_AAAA] },
      state: { records: { 'zone-1': [] } },
    })
    expect(calls.length).toBeGreaterThan(0)
    for (const c of calls) expect(c.authorization).toBe('Bearer dns-tok')
  })
})

describe('cloudflare-zone apply: the no-op criterion', () => {
  test('a second converge with no changes issues ZERO mutating calls and reports no drift', async () => {
    const stub = installFetchStub({ zones: ZONES, records: { 'zone-1': [] } })
    const config = {
      records: [
        APEX_AAAA,
        WWW_AAAA,
        // Deliberately an SPF record: once created it is structurally
        // indistinguishable from one cloudflare-email provisioned, so this is
        // the case where a naive "never touch anything SPF-shaped" rule would
        // make the second apply diverge forever.
        { type: 'TXT', name: '@', content: 'v=spf1 -all', ttl: 300 },
        { type: 'MX', name: '@', content: 'mx.example.net', priority: 10 },
      ],
    }

    const first = await runApply({ config, stub })
    expect(first.error).toBeUndefined()
    expect(mutations(first.calls)).toHaveLength(4)

    const second = await runApply({ config, stub })
    expect(second.error).toBeUndefined()
    expect(mutations(second.calls)).toHaveLength(0)
    expect(second.result?.changed).toBe(false)
    expect(second.result?.created).toBe(0)
    expect(second.result?.updated).toBe(0)
    expect(second.result?.undeclared).toEqual([])
  })
})

describe('cloudflare-zone apply: updates, not delete-then-create', () => {
  test('a changed record value produces a PATCH on the same record id', async () => {
    const { error, calls, result } = await runApply({
      config: { records: [{ type: 'A', name: 'www', content: '203.0.113.9', proxied: true }] },
      state: {
        records: {
          'zone-1': [
            {
              id: 'rec-www',
              type: 'A',
              name: 'www.example.test',
              content: '203.0.113.1',
              ttl: 1,
              proxied: true,
            },
          ],
        },
      },
    })
    expect(error).toBeUndefined()
    const patches = byMethod(calls, 'PATCH')
    expect(patches).toHaveLength(1)
    expect(patches[0]!.url).toContain('/dns_records/rec-www')
    expect(patches[0]!.body).toMatchObject({ content: '203.0.113.9' })
    expect(byMethod(calls, 'POST')).toHaveLength(0)
    expect(byMethod(calls, 'DELETE')).toHaveLength(0)
    expect(result?.updated).toBe(1)
  })

  test('a flipped `proxied` is an update, not a recreate', async () => {
    const { calls } = await runApply({
      config: {
        records: [{ type: 'CNAME', name: 'www', content: 'origin.example.net', proxied: false }],
      },
      state: {
        records: {
          'zone-1': [
            {
              id: 'rec-www',
              type: 'CNAME',
              name: 'www.example.test',
              content: 'origin.example.net',
              ttl: 1,
              proxied: true,
            },
          ],
        },
      },
    })
    expect(byMethod(calls, 'PATCH')).toHaveLength(1)
    expect(byMethod(calls, 'DELETE')).toHaveLength(0)
    expect(byMethod(calls, 'POST')).toHaveLength(0)
  })

  test('round-robin: an unchanged sibling is left alone and only the changed one is patched', async () => {
    const { calls } = await runApply({
      config: {
        records: [
          { type: 'A', name: '@', content: '203.0.113.1', proxied: false },
          { type: 'A', name: '@', content: '203.0.113.9', proxied: false },
        ],
      },
      state: {
        records: {
          'zone-1': [
            { id: 'rec-a1', type: 'A', name: ZONE, content: '203.0.113.1', ttl: 1, proxied: false },
            { id: 'rec-a2', type: 'A', name: ZONE, content: '203.0.113.2', ttl: 1, proxied: false },
          ],
        },
      },
    })
    const patches = byMethod(calls, 'PATCH')
    expect(patches).toHaveLength(1)
    expect(patches[0]!.url).toContain('rec-a2')
    expect(byMethod(calls, 'POST')).toHaveLength(0)
    expect(byMethod(calls, 'DELETE')).toHaveLength(0)
  })
})

describe('cloudflare-zone apply: drift and deletion gating', () => {
  const strayState = (): StubState => ({
    zones: ZONES,
    records: {
      'zone-1': [
        {
          id: 'rec-www',
          type: 'A',
          name: 'www.example.test',
          content: '203.0.113.1',
          ttl: 1,
          proxied: true,
        },
        {
          id: 'rec-stray',
          type: 'A',
          name: 'stray.example.test',
          content: '198.51.100.7',
          ttl: 1,
          proxied: false,
        },
      ],
    },
  })
  const declared = { records: [{ type: 'A', name: 'www', content: '203.0.113.1', proxied: true }] }

  test('a record present in Cloudflare but not declared is reported as drift', async () => {
    const { result, error } = await runApply({ config: declared, state: strayState() })
    expect(error).toBeUndefined()
    expect(result?.undeclared).toEqual(['A stray.example.test -> 198.51.100.7'])
  })

  test('with allowDelete false (the default) the undeclared record is PRINTED and not deleted', async () => {
    const stub = installFetchStub(strayState())
    const log = await captureLog(() => runApply({ config: declared, stub }))
    expect(log).toContain('stray.example.test')
    expect(log.toLowerCase()).toContain('allowdelete')
    expect(byMethod(mutations(stub.calls), 'DELETE')).toHaveLength(0)
    expect(stub.state.records!['zone-1']).toHaveLength(2)
  })

  test('with allowDelete true the undeclared record is deleted', async () => {
    const stub = installFetchStub(strayState())
    const { result, error } = await runApply({
      config: { ...declared, allowDelete: true },
      stub,
    })
    expect(error).toBeUndefined()
    const deletes = byMethod(stub.calls, 'DELETE')
    expect(deletes).toHaveLength(1)
    expect(deletes[0]!.url).toContain('/dns_records/rec-stray')
    expect(result?.deleted).toBe(1)
    expect(stub.state.records!['zone-1']).toHaveLength(1)
  })
})

describe('cloudflare-zone apply: email-provisioned records are never deleted', () => {
  // Exactly what `vendor/zbc/modules/cloudflare-email` provisions server-side
  // when a domain is onboarded for sending. None of it is declared here, and
  // an authoritative zone module that deleted undeclared records would take
  // outbound mail with it.
  const emailRecords = (): CfRecord[] => [
    {
      id: 'rec-spf',
      type: 'TXT',
      name: ZONE,
      content: 'v=spf1 include:_spf.mx.cloudflare.net ~all',
      ttl: 1,
    },
    { id: 'rec-dmarc', type: 'TXT', name: `_dmarc.${ZONE}`, content: 'v=DMARC1; p=none;', ttl: 1 },
    {
      id: 'rec-dkim',
      type: 'TXT',
      name: `cf2024-1._domainkey.${ZONE}`,
      content: 'v=DKIM1; p=MIGf',
      ttl: 1,
    },
    {
      id: 'rec-dkim-cname',
      type: 'CNAME',
      name: `cf2a._domainkey.${ZONE}`,
      content: 'cf2a.dkim.cloudflare.net',
      ttl: 1,
      proxied: false,
    },
    {
      id: 'rec-bounce',
      type: 'MX',
      name: `_bounce.${ZONE}`,
      content: 'route1.mx.cloudflare.net',
      ttl: 1,
      priority: 10,
    },
    {
      id: 'rec-mx',
      type: 'MX',
      name: ZONE,
      content: 'route2.mx.cloudflare.net',
      ttl: 1,
      priority: 20,
    },
  ]

  test('with allowDelete TRUE, every email-provisioned record survives', async () => {
    const stub = installFetchStub({
      zones: ZONES,
      records: {
        'zone-1': [
          ...emailRecords(),
          {
            id: 'rec-stray',
            type: 'A',
            name: `x.${ZONE}`,
            content: '198.51.100.7',
            ttl: 1,
            proxied: false,
          },
        ],
      },
    })
    const { result, error } = await runApply({
      config: { allowDelete: true, records: [] },
      stub,
    })
    expect(error).toBeUndefined()

    const deleted = byMethod(stub.calls, 'DELETE').map((c) => c.url)
    expect(deleted).toHaveLength(1)
    expect(deleted[0]).toContain('rec-stray')

    const survivors = stub.state.records!['zone-1']!.map((r) => r.id).sort()
    expect(survivors).toEqual([
      'rec-bounce',
      'rec-dkim',
      'rec-dkim-cname',
      'rec-dmarc',
      'rec-mx',
      'rec-spf',
    ])
    expect(result?.emailProvisioned).toHaveLength(6)
    // The email records are not even reported as drift: they have an owner,
    // it is just not this module. Only the genuinely stray record is.
    expect(result?.undeclared).toEqual(['A x.example.test -> 198.51.100.7'])
  })

  test('email-provisioned records are never rewritten, only left alone', async () => {
    const stub = installFetchStub({ zones: ZONES, records: { 'zone-1': emailRecords() } })
    // A declared TXT at the apex must not be paired against the SPF record.
    await runApply({
      config: {
        allowDelete: true,
        records: [{ type: 'TXT', name: '@', content: 'google-site-verification=abc', ttl: 1 }],
      },
      stub,
    })
    expect(byMethod(stub.calls, 'PATCH')).toHaveLength(0)
    const spf = stub.state.records!['zone-1']!.find((r) => r.id === 'rec-spf')
    expect(spf?.content).toBe('v=spf1 include:_spf.mx.cloudflare.net ~all')
  })

  test('a declared record matching the live email-provisioned one converges as unchanged', async () => {
    // The CLAUDE.md import workflow: copy what exists into the repo, apply,
    // confirm the re-apply is a no-op. It must work for these records too, or
    // an SPF can only ever be dashboard state.
    const stub = installFetchStub({ zones: ZONES, records: { 'zone-1': emailRecords() } })
    const { error, calls } = await runApply({
      config: {
        allowDelete: true,
        records: [
          { type: 'TXT', name: '@', content: 'v=spf1 include:_spf.mx.cloudflare.net ~all' },
        ],
      },
      stub,
    })
    expect(error).toBeUndefined()
    expect(mutations(calls)).toHaveLength(0)
  })

  test('declaring a second SPF beside the email module’s is refused before any mutation', async () => {
    const stub = installFetchStub({ zones: ZONES, records: { 'zone-1': emailRecords() } })
    const { error } = await runApply({
      config: {
        records: [
          { type: 'TXT', name: '@', content: 'v=spf1 include:_spf.google.com ~all', ttl: 1 },
        ],
      },
      stub,
    })
    expect(error).toBeDefined()
    expect(error!.message).toContain('SPF')
    expect(error!.message).toContain('cloudflare-email')
    expect(mutations(stub.calls)).toHaveLength(0)
  })
})

describe('cloudflare-zone configSchema: `proxied` is required, and only where it means something', () => {
  for (const type of ['A', 'AAAA', 'CNAME'] as const) {
    test(`${type} without \`proxied\` is rejected`, () => {
      expect(() =>
        parseConfig({ records: [{ type, name: 'www', content: 'x.example.net' }] }),
      ).toThrow()
    })

    test(`${type} with \`proxied\` parses`, () => {
      expect(() =>
        parseConfig({ records: [{ type, name: 'www', content: 'x.example.net', proxied: false }] }),
      ).not.toThrow()
    })
  }

  test('TXT with `proxied` is rejected: the flag has no meaning there', () => {
    expect(() =>
      parseConfig({ records: [{ type: 'TXT', name: '@', content: 'hi', proxied: true }] }),
    ).toThrow()
  })

  test('MX without a priority is rejected', () => {
    expect(() =>
      parseConfig({ records: [{ type: 'MX', name: '@', content: 'mx.example.net' }] }),
    ).toThrow()
  })

  test('a proxied record with an explicit non-auto TTL is rejected', () => {
    expect(() =>
      parseConfig({
        records: [{ type: 'A', name: 'www', content: '203.0.113.1', proxied: true, ttl: 300 }],
      }),
    ).toThrow(/ttl/i)
  })
})

describe('cloudflare-zone apply: hard errors are fail-fast', () => {
  test('the token reference must resolve; a bad one throws before any call', async () => {
    const stub = installFetchStub({ zones: ZONES })
    const { error } = await runApply({ imports: {}, stub })
    expect(error).toBeDefined()
    expect(error!.message).toContain('zone-token')
    expect(stub.calls).toHaveLength(0)
  })

  test('an unknown zone is a hard error naming it, with no mutation', async () => {
    const { error, calls } = await runApply({
      config: { zone: 'ghost.example' },
      state: { zones: {} },
    })
    expect(error).toBeDefined()
    expect(error!.message).toContain('ghost.example')
    expect(mutations(calls)).toHaveLength(0)
  })

  test('a zone owned by another account is refused: zones are per account', async () => {
    const { error, calls } = await runApply({
      config: { accountId: 'acct-other' },
      state: { zones: ZONES },
    })
    expect(error).toBeDefined()
    expect(error!.message).toContain('acct-other')
    expect(error!.message).toContain('acct-1')
    expect(mutations(calls)).toHaveLength(0)
  })

  test('a CF error envelope surfaces the API message', async () => {
    const { error } = await runApply({
      config: { records: [APEX_AAAA] },
      state: {
        records: { 'zone-1': [] },
        override: (method, url) =>
          method === 'POST' && url.includes('/dns_records')
            ? { success: false, errors: [{ message: 'record already exists' }], result: null }
            : undefined,
      },
    })
    expect(error).toBeDefined()
    expect(error!.message).toContain('record already exists')
  })
})

const isZoneCreate = (c: RecordedCall) => c.method === 'POST' && c.url.endsWith('/zones')

describe('cloudflare-zone apply: creating the zone', () => {
  const NEW = 'new-client.test'

  test('with createIfAbsent false (the default) an absent zone is an error naming the key, and nothing is created', async () => {
    const { error, calls } = await runApply({ config: { zone: NEW }, state: { zones: {} } })
    expect(error?.message).toContain(NEW)
    expect(error?.message).toContain('createIfAbsent')
    expect(mutations(calls)).toHaveLength(0)
  })

  test('with createIfAbsent true an absent zone is created in the declared account, then its records', async () => {
    const { result, error, calls } = await runApply({
      config: { zone: NEW, createIfAbsent: true, records: [APEX_AAAA] },
      state: { zones: {} },
    })
    expect(error).toBeUndefined()
    const posts = byMethod(calls, 'POST')
    expect(posts).toHaveLength(2)
    expect(posts[0]!.url).toBe('https://api.cloudflare.com/client/v4/zones')
    expect(posts[0]!.body).toEqual({ name: NEW, account: { id: 'acct-1' }, type: 'full' })
    // The record lands in the zone just created.
    expect(posts[1]!.url).toMatch(/\/zones\/zone-created-\d+\/dns_records$/)
    expect(result!.zoneCreated).toBe(true)
    expect(result!.zoneStatus).toBe('pending')
    expect(result!.nameServers).toEqual(['ana.ns.cloudflare.com', 'bob.ns.cloudflare.com'])
  })

  test('the apply after the creating one finds the zone and mutates nothing', async () => {
    const stub = installFetchStub({ zones: {} })
    const config = { zone: NEW, createIfAbsent: true, records: [APEX_AAAA] }
    const first = await runApply({ config, stub })
    expect(first.error).toBeUndefined()
    const second = await runApply({ config, stub })
    expect(second.error).toBeUndefined()
    expect(mutations(second.calls)).toHaveLength(0)
    expect(second.result!.zoneCreated).toBe(false)
    expect(second.result!.zoneId).toBe(first.result!.zoneId)
  })

  test('a zone that already exists is never created, whatever createIfAbsent says', async () => {
    const { result, error, calls } = await runApply({ config: { createIfAbsent: true } })
    expect(error).toBeUndefined()
    expect(calls.filter(isZoneCreate)).toHaveLength(0)
    expect(result!.zoneCreated).toBe(false)
    expect(result!.zoneStatus).toBe('active')
  })

  test('a zone in another account is refused before any create, even with createIfAbsent', async () => {
    const { error, calls } = await runApply({
      config: { accountId: 'acct-other', createIfAbsent: true },
      state: { zones: ZONES },
    })
    expect(error?.message).toContain('acct-other')
    expect(mutations(calls)).toHaveLength(0)
  })

  test('a refused create says the zone may exist where the token cannot read it, and writes no record', async () => {
    const { error, calls } = await runApply({
      config: { zone: NEW, createIfAbsent: true, records: [APEX_AAAA] },
      state: {
        zones: {},
        override: (method, url) =>
          method === 'POST' && url.endsWith('/zones')
            ? {
                success: false,
                errors: [{ code: 1061, message: `${NEW} already exists` }],
                result: null,
              }
            : undefined,
      },
    })
    expect(error?.message).toContain('already exists')
    expect(error?.message).toContain('Zone Read')
    expect(calls.filter((c) => c.url.includes('/dns_records'))).toHaveLength(0)
  })

  test('every apply prints the nameservers and status; only a pending zone points at the registrar', async () => {
    const pending = await captureLog(() =>
      runApply({ config: { zone: NEW, createIfAbsent: true }, state: { zones: {} } }),
    )
    expect(pending).toContain(`Created zone ${NEW}`)
    expect(pending).toContain('Nameservers (pending): ana.ns.cloudflare.com, bob.ns.cloudflare.com')
    expect(pending).toContain('registrar')
    const active = await captureLog(() => runApply({}))
    expect(active).toContain('Nameservers (active): ns1.example, ns2.example')
    expect(active).not.toContain('registrar')
  })

  test('an apply that creates the zone and then refuses still printed the pair, and says the zone exists', async () => {
    let outcome: Awaited<ReturnType<typeof runApply>> | undefined
    // The new zone reports no settings, so the declared one is refused in the
    // plan, after the create and before any record is written.
    const log = await captureLog(async () => {
      outcome = await runApply({
        config: {
          zone: NEW,
          createIfAbsent: true,
          records: [APEX_AAAA],
          settings: { always_use_https: 'on' },
        },
        state: { zones: {} },
      })
    })
    expect(outcome!.error?.message).toContain('created the zone itself (pending)')
    expect(outcome!.error?.message).not.toContain('exactly as the last apply left it')
    expect(log).toContain('Nameservers (pending): ana.ns.cloudflare.com, bob.ns.cloudflare.com')
    expect(
      outcome!.calls.filter((c) => c.url.includes('/dns_records') && c.method === 'POST'),
    ).toHaveLength(0)
  })
})

describe('cloudflare-zone apply: zone settings', () => {
  const insecure = (): StubState => ({
    zones: ZONES,
    records: { 'zone-1': [] },
    settings: {
      'zone-1': [
        { id: 'always_use_https', value: 'off', editable: true },
        { id: 'ssl', value: 'full', editable: true },
      ],
    },
  })

  test('a declared setting whose live value differs is patched, and nothing else is', async () => {
    const { error, calls } = await runApply({
      config: { settings: { always_use_https: 'on' } },
      state: insecure(),
    })
    expect(error).toBeUndefined()

    const patches = byMethod(calls, 'PATCH')
    expect(patches).toHaveLength(1)
    expect(patches[0]!.url).toBe(
      'https://api.cloudflare.com/client/v4/zones/zone-1/settings/always_use_https',
    )
    expect(patches[0]!.body).toEqual({ value: 'on' })
    expect(byMethod(calls, 'POST')).toHaveLength(0)
    expect(byMethod(calls, 'DELETE')).toHaveLength(0)
  })

  test('a second apply over the settled zone mutates nothing', async () => {
    const stub = installFetchStub(insecure())
    const first = await runApply({ config: { settings: { always_use_https: 'on' } }, stub })
    expect(first.error).toBeUndefined()
    const second = await runApply({ config: { settings: { always_use_https: 'on' } }, stub })
    expect(second.error).toBeUndefined()
    expect(mutations(second.calls)).toHaveLength(0)
  })

  test('a setting the zone reports as not editable refuses before anything is written', async () => {
    const state = insecure()
    state.settings!['zone-1']!.push({ id: 'min_tls_version', value: '1.0', editable: false })
    const { error, calls } = await runApply({
      config: {
        records: [APEX_AAAA],
        settings: { always_use_https: 'on', min_tls_version: '1.2' },
      },
      state,
    })
    expect(error?.message).toContain('min_tls_version')
    expect(error?.message).toContain('editable')
    // Nothing was written: not the setting that WAS editable, and not the record.
    expect(mutations(calls)).toHaveLength(0)
  })

  test('a setting Cloudflare does not report at all refuses rather than guessing', async () => {
    const state = insecure()
    state.settings!['zone-1'] = [{ id: 'ssl', value: 'full', editable: true }]
    const { error, calls } = await runApply({
      config: { settings: { always_use_https: 'on' } },
      state,
    })
    expect(error?.message).toContain('always_use_https')
    expect(mutations(calls)).toHaveLength(0)
  })

  test('a not-editable setting that is ALREADY the declared value converges rather than refusing', async () => {
    const state = insecure()
    // Cloudflare reports the effective value of a plan-gated setting alongside
    // `editable: false`. Nothing needs writing, so nothing should refuse.
    state.settings!['zone-1']!.push({ id: 'min_tls_version', value: '1.2', editable: false })
    const { result, error, calls } = await runApply({
      config: { records: [APEX_AAAA], settings: { min_tls_version: '1.2' } },
      state,
    })
    expect(error).toBeUndefined()
    expect(byMethod(calls, 'PATCH')).toHaveLength(0)
    expect(result!.settingsChanged).toEqual([])
    // The record half of the same instance still applied.
    expect(byMethod(calls, 'POST')).toHaveLength(1)
  })

  test('a setting whose declared value is undefined is not a declaration', async () => {
    // The environment-conditional style this repo already uses:
    // `always_use_https: process.env.X ? 'on' : undefined`.
    const { result, error, calls } = await runApply({
      config: { settings: { always_use_https: undefined } },
      state: insecure(),
    })
    expect(error).toBeUndefined()
    expect(mutations(calls)).toHaveLength(0)
    expect(calls.filter((c) => c.url.includes('/settings'))).toHaveLength(0)
    expect(result!.settingsChanged).toEqual([])
  })

  test('an instance declaring no settings never asks the settings API anything', async () => {
    const { error, calls } = await runApply({
      config: { records: [APEX_AAAA] },
      state: insecure(),
    })
    expect(error).toBeUndefined()
    expect(calls.filter((c) => c.url.includes('/settings'))).toHaveLength(0)
  })

  test('outputs name the settings that changed, and leave the rest out', async () => {
    const { result, error } = await runApply({
      config: { settings: { always_use_https: 'on', ssl: 'full' } },
      state: insecure(),
    })
    expect(error).toBeUndefined()
    expect(result!.settingsChanged).toEqual(['always_use_https: off => on'])
    expect(result!.changed).toBe(true)
  })
})

/**
 * The record Outlook uses to find a mail server, as a client zone carries it.
 * `liveAutodiscover` is that record exactly as `GET /dns_records` returned it
 * on 2026-09-30: the dashboard shows `10 10 443 target`, the API's `content`
 * drops the priority and reports it beside.
 */
const AUTODISCOVER = {
  type: 'SRV',
  name: '_autodiscover._tcp',
  priority: 10,
  weight: 10,
  port: 443,
  target: 'autodiscover.hostingplatform.com',
}
const liveAutodiscover = (overrides: Partial<CfRecord> = {}): CfRecord => ({
  id: 'rec-srv',
  type: 'SRV',
  name: `_autodiscover._tcp.${ZONE}`,
  content: '10 443 autodiscover.hostingplatform.com',
  priority: 10,
  data: { port: 443, priority: 10, target: 'autodiscover.hostingplatform.com', weight: 10 },
  ttl: 1,
  proxied: false,
  ...overrides,
})

describe('cloudflare-zone configSchema: SRV', () => {
  test('a complete SRV parses, with the automatic TTL by default', () => {
    const config = parseConfig({ records: [AUTODISCOVER] })
    expect(config.records[0]).toEqual({ ...AUTODISCOVER, ttl: 1 } as never)
  })

  test('SRV with `proxied` is rejected; an SRV cannot pass through the proxy', () => {
    expect(() => parseConfig({ records: [{ ...AUTODISCOVER, proxied: false }] })).toThrow()
  })

  test('SRV with a `content` string is rejected; its fields are declared one by one', () => {
    expect(() =>
      parseConfig({
        records: [{ ...AUTODISCOVER, content: '10 10 443 autodiscover.hostingplatform.com' }],
      }),
    ).toThrow()
  })

  for (const field of ['priority', 'weight', 'port', 'target'] as const) {
    test(`SRV without \`${field}\` is rejected`, () => {
      const { [field]: _, ...rest } = AUTODISCOVER
      expect(() => parseConfig({ records: [rest] })).toThrow()
    })
  }

  for (const field of ['priority', 'weight', 'port'] as const) {
    for (const value of [-1, 65536, 1.5]) {
      test(`SRV with ${field} ${value} is rejected`, () => {
        expect(() => parseConfig({ records: [{ ...AUTODISCOVER, [field]: value }] })).toThrow()
      })
    }
  }
})

describe('cloudflare-zone apply: SRV', () => {
  test('a declared SRV is created from `data`, not `content`', async () => {
    const { error, calls } = await runApply({
      config: { records: [AUTODISCOVER] },
      state: { records: { 'zone-1': [] } },
    })
    expect(error).toBeUndefined()
    const posts = byMethod(calls, 'POST')
    expect(posts).toHaveLength(1)
    // No `content` (Cloudflare derives it), no `proxied`, no top-level priority.
    expect(posts[0]!.body).toEqual({
      type: 'SRV',
      name: '_autodiscover._tcp.example.test',
      ttl: 1,
      data: { priority: 10, weight: 10, port: 443, target: 'autodiscover.hostingplatform.com' },
    })
  })

  test('a second converge over a created SRV issues ZERO mutating calls', async () => {
    const stub = installFetchStub({ zones: ZONES, records: { 'zone-1': [] } })
    const first = await runApply({ config: { records: [AUTODISCOVER] }, stub })
    expect(mutations(first.calls)).toHaveLength(1)
    const second = await runApply({ config: { records: [AUTODISCOVER] }, stub })
    expect(second.error).toBeUndefined()
    expect(mutations(second.calls)).toHaveLength(0)
    expect(second.result?.changed).toBe(false)
  })

  // The adoption case: the record already exists, and declaring it must be a
  // no-op however Cloudflare or the operator spelled the target.
  const spellings: Array<[string, { live: string; declared: string }]> = [
    [
      'as the API returns it',
      { live: 'autodiscover.hostingplatform.com', declared: 'autodiscover.hostingplatform.com' },
    ],
    [
      'with a trailing dot live',
      { live: 'autodiscover.hostingplatform.com.', declared: 'autodiscover.hostingplatform.com' },
    ],
    [
      'with a trailing dot declared',
      { live: 'autodiscover.hostingplatform.com', declared: 'autodiscover.hostingplatform.com.' },
    ],
    [
      'uppercased live',
      { live: 'AutoDiscover.HostingPlatform.com', declared: 'autodiscover.hostingplatform.com' },
    ],
    [
      'uppercased declared',
      { live: 'autodiscover.hostingplatform.com', declared: 'AUTODISCOVER.HOSTINGPLATFORM.COM' },
    ],
  ]
  for (const [label, { live, declared }] of spellings) {
    test(`declaring the live SRV ${label} converges with ZERO mutating calls`, async () => {
      const { result, error, calls } = await runApply({
        config: { records: [{ ...AUTODISCOVER, target: declared }] },
        state: { records: { 'zone-1': [liveAutodiscover({ content: `10 443 ${live}` })] } },
      })
      expect(error).toBeUndefined()
      expect(mutations(calls)).toHaveLength(0)
      expect(result?.changed).toBe(false)
      expect(result?.undeclared).toEqual([])
    })
  }

  // Priority is the case most likely to be missed: it is not in `content`.
  for (const change of [{ port: 8443 }, { weight: 20 }, { priority: 0 }]) {
    const [field, value] = Object.entries(change)[0]!
    test(`a changed ${field} is a PATCH on the same record id, and then settles`, async () => {
      const stub = installFetchStub({ zones: ZONES, records: { 'zone-1': [liveAutodiscover()] } })
      const wanted = { ...AUTODISCOVER, ...change }
      const { result, error, calls } = await runApply({ config: { records: [wanted] }, stub })
      expect(error).toBeUndefined()
      const patches = byMethod(calls, 'PATCH')
      expect(patches).toHaveLength(1)
      expect(patches[0]!.url).toContain('/dns_records/rec-srv')
      expect((patches[0]!.body as { data: Record<string, unknown> }).data).toEqual({
        priority: wanted.priority,
        weight: wanted.weight,
        port: wanted.port,
        target: wanted.target,
      })
      expect((patches[0]!.body as { data: Record<string, unknown> }).data[field]).toBe(value)
      expect(byMethod(calls, 'POST')).toHaveLength(0)
      expect(byMethod(calls, 'DELETE')).toHaveLength(0)
      expect(result?.updated).toBe(1)

      const again = await runApply({ config: { records: [wanted] }, stub })
      expect(mutations(again.calls)).toHaveLength(0)
    })
  }

  test('an undeclared SRV is drift, printed with all four numbers, and not email-provisioned', async () => {
    const stub = installFetchStub({ zones: ZONES, records: { 'zone-1': [liveAutodiscover()] } })
    const { result, error } = await runApply({ config: { records: [] }, stub })
    expect(error).toBeUndefined()
    expect(result?.undeclared).toEqual([
      'SRV _autodiscover._tcp.example.test -> 10 10 443 autodiscover.hostingplatform.com',
    ])
    expect(result?.emailProvisioned).toEqual([])
    expect(byMethod(stub.calls, 'DELETE')).toHaveLength(0)
  })

  test('an undeclared SRV is deleted only with allowDelete', async () => {
    const stub = installFetchStub({ zones: ZONES, records: { 'zone-1': [liveAutodiscover()] } })
    const { result, error } = await runApply({ config: { records: [], allowDelete: true }, stub })
    expect(error).toBeUndefined()
    const deletes = byMethod(stub.calls, 'DELETE')
    expect(deletes).toHaveLength(1)
    expect(deletes[0]!.url).toContain('/dns_records/rec-srv')
    expect(result?.deleted).toBe(1)
  })
})
