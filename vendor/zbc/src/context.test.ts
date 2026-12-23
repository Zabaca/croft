import { describe, expect, test } from 'bun:test'
import {
  assertCanStore,
  canStoreInEnvironment,
  canStoreSecret,
  createApplyContext,
  ensureApplyContext,
  resolveOutput,
  resolveOutputValue,
  resolveSecret,
} from './context'
import { defineModule } from './define-module'
import type { ApplyContext } from './types'
import { z } from 'zod'

/**
 * The pure half of the context: two rules over two literal records.
 *
 * These used to be seventeen copies (`ctx.secrets['X']` + a throw) and six
 * (`ctx.imports[from]?.[output]` + two throws), which is how they came to
 * disagree about what "absent" means: `!value` calls an empty string missing,
 * `=== undefined` does not, and both spellings shipped.
 */
describe('secret', () => {
  const secrets = { TOKEN: 'v', BLANK: '' }

  test('returns the value', () => {
    expect(resolveSecret(secrets, 'TOKEN')).toBe('v')
  })

  test('an absent key names the key and the file', () => {
    expect(() => resolveSecret(secrets, 'NOPE')).toThrow(/"NOPE".*secrets\.yaml/)
  })

  test('`field` names what wanted it; with an alias the two spellings differ', () => {
    expect(() =>
      resolveSecret(secrets, 'NOPE', { field: 'flySecrets entry "WALGIT_S3_ACCESS_KEY_ID"' }),
    ).toThrow(/WALGIT_S3_ACCESS_KEY_ID.*NOPE/)
  })

  test('a blank value is missing by default, and present with allowBlank', () => {
    expect(() => resolveSecret(secrets, 'BLANK')).toThrow(/empty/)
    expect(resolveSecret(secrets, 'BLANK', { allowBlank: true })).toBe('')
  })

  test('allowBlank still refuses a key that is not there at all', () => {
    expect(() => resolveSecret(secrets, 'NOPE', { allowBlank: true })).toThrow(/missing/)
  })
})

describe('output', () => {
  const imports = { db: { url: 'libsql://x', empty: '' }, tok: {} }

  test('returns the imported instance output', () => {
    expect(resolveOutput({ from: 'db', output: 'url' }, imports, 'workerVars')).toBe('libsql://x')
  })

  test('the three failures are told apart, and every message names the field', () => {
    expect(() => resolveOutput({ from: 'db' }, imports, 'serviceTokens[0]')).toThrow(
      /serviceTokens\[0\] must name both an instance \(`from`\) and an output \(`output`\)/,
    )
    expect(() => resolveOutput({ from: 'ghost', output: 'url' }, imports, 'apiToken')).toThrow(
      /apiToken references instance "ghost", which is not in this instance's imports/,
    )
    expect(() => resolveOutput({ from: 'tok', output: 'tokenValue' }, imports, 'apiToken')).toThrow(
      /apiToken references output "tokenValue" on instance "tok", which doesn't emit it/,
    )
  })

  test('a blank output is absent by default, and a real answer with allowBlank', () => {
    expect(() => resolveOutput({ from: 'db', output: 'empty' }, imports, 'f')).toThrow(
      /doesn't emit it/,
    )
    expect(resolveOutput({ from: 'db', output: 'empty' }, imports, 'f', { allowBlank: true })).toBe(
      '',
    )
  })

  test('a non-string output is not coerced, and the message says what it is instead', () => {
    // "doesn't emit it" sent the reader to the emitting module to add an output
    // it already emits. The fix is at the READING end: `outputValue`.
    expect(() => resolveOutput({ from: 'n', output: 'count' }, { n: { count: 3 } }, 'f')).toThrow(
      /f references output "count" on instance "n", which emits a number, not a string; read it with ctx\.outputValue/,
    )
  })
})

describe('outputValue', () => {
  // varnick's `client-account` emits `nameServers: string[]` annotated "Ticket
  // 05 consumes this", and could not hand it across an imports edge at all.
  const imports = { acct: { nameServers: ['a.ns.example', 'b.ns.example'], zero: 0, none: null } }

  test('returns a non-string output whole', () => {
    expect(resolveOutputValue({ from: 'acct', output: 'nameServers' }, imports, 'f')).toEqual([
      'a.ns.example',
      'b.ns.example',
    ])
  })

  test('a falsy-but-present value is a value', () => {
    expect(resolveOutputValue({ from: 'acct', output: 'zero' }, imports, 'f')).toBe(0)
  })

  test('the same three failures, told apart the same way', () => {
    expect(() => resolveOutputValue({ from: 'acct' }, imports, 'f')).toThrow(
      /f must name both an instance \(`from`\) and an output \(`output`\)/,
    )
    expect(() => resolveOutputValue({ from: 'ghost', output: 'x' }, imports, 'f')).toThrow(
      /f references instance "ghost", which is not in this instance's imports/,
    )
    expect(() => resolveOutputValue({ from: 'acct', output: 'x' }, imports, 'f')).toThrow(
      /f references output "x" on instance "acct", which doesn't emit it/,
    )
  })

  test('an output emitted as null is absent, not a value', () => {
    expect(() => resolveOutputValue({ from: 'acct', output: 'none' }, imports, 'f')).toThrow(
      /doesn't emit it/,
    )
  })
})

describe('ensureApplyContext', () => {
  test('a context from before outputValue keeps its own output, and gains the new method', () => {
    // The shape that matters is the engine's on-demand context: a `output` that
    // can apply an import. Rebuilding it to add `outputValue` would throw that
    // away silently.
    const calls: string[] = []
    const legacy = {
      secrets: {},
      imports: { acct: { nameServers: ['ada.ns.example'] } },
      projectRoot: '/root',
      secret: () => 'from-legacy',
      output: (_ref: unknown, field: string) => {
        calls.push(field)
        return 'from-legacy-output'
      },
    }

    const ctx = ensureApplyContext(legacy as unknown as ApplyContext)

    expect(ctx.output({ from: 'acct', output: 'nameServers' }, 'f')).toBe('from-legacy-output')
    expect(calls).toEqual(['f'])
    expect(ctx.outputValue({ from: 'acct', output: 'nameServers' }, 'f')).toEqual([
      'ada.ns.example',
    ])
  })
})

describe('createApplyContext', () => {
  test('keeps the three raw fields alongside the two rules', () => {
    const ctx = createApplyContext({
      secrets: { A: '1' },
      imports: { db: { url: 'u' } },
      projectRoot: '/root',
    })
    expect(ctx.secrets).toEqual({ A: '1' })
    expect(ctx.imports).toEqual({ db: { url: 'u' } })
    expect(ctx.projectRoot).toBe('/root')
    expect(ctx.secret('A')).toBe('1')
    expect(ctx.output({ from: 'db', output: 'url' }, 'f')).toBe('u')
  })

  test('reads the live records, so an engine that fills imports later is seen', () => {
    const imports: Record<string, unknown> = {}
    const ctx = createApplyContext({ secrets: {}, imports, projectRoot: '/' })
    expect(() => ctx.output({ from: 'db', output: 'url' }, 'f')).toThrow(/not in this instance/)
    imports.db = { url: 'u' }
    expect(ctx.output({ from: 'db', output: 'url' }, 'f')).toBe('u')
  })
})

describe('ensureApplyContext', () => {
  test('upgrades the three raw fields', () => {
    const ctx = ensureApplyContext({ secrets: { A: '1' }, imports: {}, projectRoot: '/' })
    expect(ctx.secret('A')).toBe('1')
  })

  test('leaves a context that already has the rules alone', () => {
    // The destroy path's context resolves imports on demand; rebuilding it
    // here would throw that away and reinstate the old `imports: {}`.
    const original = createApplyContext({ secrets: {}, imports: {}, projectRoot: '/' })
    expect(ensureApplyContext(original)).toBe(original)
  })
})

/**
 * The normalization is what lets the engine, and a module's own test, hand
 * `apply` the three raw fields and have the body still find the two rules.
 * Asserted through `defineModule` rather than through `ensureApplyContext`,
 * because it is `defineModule` doing it that every module in core relies on.
 */
describe('defineModule normalizes whatever context it is handed', () => {
  const probe = (spy: (ctx: ApplyContext) => void) =>
    defineModule({
      name: 'probe',
      configSchema: z.object({ group: z.string().default('default') }),
      outputs: z.object({}),
      apply: async (_config, ctx) => {
        spy(ctx)
        return {}
      },
      destroy: async (_config, ctx) => spy(ctx),
    })

  test('apply gets the rules from three raw fields', async () => {
    let seen: ApplyContext | undefined
    const mod = probe((ctx) => {
      seen = ctx
    })
    await mod.apply({ group: 'g' }, { secrets: { A: '1' }, imports: {}, projectRoot: '/' })
    expect(seen?.secret('A')).toBe('1')
    expect(seen?.projectRoot).toBe('/')
  })

  test('destroy gets them too', async () => {
    let seen: ApplyContext | undefined
    const mod = probe((ctx) => {
      seen = ctx
    })
    await mod.destroy!({ group: 'g' }, { secrets: { A: '1' }, imports: {}, projectRoot: '/' })
    expect(seen?.secret('A')).toBe('1')
  })

  test('a context that already has the rules is passed through, not rebuilt', async () => {
    // The engine's destroy context resolves imports on demand. Rebuilding it
    // would silently reinstate the old `imports: {}` behaviour.
    const lazy: ApplyContext = {
      ...createApplyContext({ secrets: {}, imports: {}, projectRoot: '/' }),
      output: () => 'from-the-lazy-one',
    }
    let seen: ApplyContext | undefined
    const mod = probe((ctx) => {
      seen = ctx
    })
    await mod.apply({ group: 'g' }, lazy)
    expect(seen).toBe(lazy)
    expect(seen?.output({ from: 'x', output: 'y' }, 'f')).toBe('from-the-lazy-one')
  })

  test('a module with no destroy still has none', () => {
    const mod = defineModule({
      name: 'no-destroy',
      configSchema: z.object({}),
      outputs: z.object({}),
      apply: async () => ({}),
    })
    expect(mod.destroy).toBeUndefined()
  })
})

describe('secret over a YAML-shaped record', () => {
  test('`KEY:` with no value reads as blank, not as absent', () => {
    // yaml parses a bare key to null. It is the most natural spelling of the
    // placeholder `allowBlank` exists for, and it must not reach a module as
    // `null` under a `string` type either way.
    const secrets = { KEY: null } as unknown as Record<string, string>
    expect(resolveSecret(secrets, 'KEY', { allowBlank: true })).toBe('')
    expect(() => resolveSecret(secrets, 'KEY')).toThrow(/is empty/)
  })
})

describe('storeSecret', () => {
  const input = (over: Partial<Parameters<typeof createApplyContext>[0]> = {}) => ({
    secrets: {} as Record<string, string>,
    imports: {},
    projectRoot: '/p',
    ...over,
  })

  test('with no writer it refuses, and says where a secret may be stored', async () => {
    const ctx = createApplyContext(input())
    await expect(ctx.storeSecret('ACCESS_CLIENT_SECRET', 'v')).rejects.toThrow(/outside an action/)
    await expect(ctx.storeSecret('ACCESS_CLIENT_SECRET', 'v')).rejects.toThrow(/zbc run/)
  })

  test('with a writer it writes, and the same run then reads the value back', async () => {
    const written: Array<[string, string]> = []
    const ctx = createApplyContext(
      input({ storeSecret: async (key, value) => void written.push([key, value]) }),
    )
    await ctx.storeSecret('ACCESS_CLIENT_SECRET', 'shown-once')
    expect(written).toEqual([['ACCESS_CLIENT_SECRET', 'shown-once']])
    expect(ctx.secret('ACCESS_CLIENT_SECRET')).toBe('shown-once')
  })

  test('a key no secrets.yaml would hold, or no value, is refused before the writer is asked', async () => {
    const written: string[] = []
    const ctx = createApplyContext(input({ storeSecret: async (key) => void written.push(key) }))
    await expect(ctx.storeSecret('has space', 'v')).rejects.toThrow(/not a secrets.yaml key/)
    await expect(ctx.storeSecret('9LIVES', 'v')).rejects.toThrow(/not a secrets.yaml key/)
    await expect(ctx.storeSecret('EMPTY', '')).rejects.toThrow(/no value/)
    expect(written).toEqual([])
  })

  test('a write that fails leaves the run reading what it read before', async () => {
    const ctx = createApplyContext(
      input({
        secrets: { K: 'old' },
        storeSecret: async () => {
          throw new Error('sops said no')
        },
      }),
    )
    await expect(ctx.storeSecret('K', 'new')).rejects.toThrow(/sops said no/)
    expect(ctx.secret('K')).toBe('old')
  })

  test('a full context from before storeSecret gains one that refuses', async () => {
    const { storeSecret: _, ...older } = createApplyContext(input())
    const ctx = ensureApplyContext(older as never)
    await expect(ctx.storeSecret('K', 'v')).rejects.toThrow(/outside an action/)
  })
})

describe('a storeSecret that honours { environment } says so, and one that does not is caught', () => {
  test('the engine’s own context is marked, and stores where it is told', async () => {
    const calls: unknown[][] = []
    const ctx = createApplyContext({
      secrets: {},
      imports: {},
      storeSecret: async (...args: unknown[]) => void calls.push(args),
    } as never)
    expect(canStoreInEnvironment(ctx)).toBe(true)
    // Unchanged by normalization: the mark survives it.
    expect(canStoreInEnvironment(ensureApplyContext(ctx))).toBe(true)
    await ctx.storeSecret('KEY', 'v', { environment: 'host' })
    expect(calls).toEqual([['KEY', 'v', { environment: 'host' }]])
  })

  test('a context from an older CLI keeps the secret and says which environment it really went to', async () => {
    const stored: Record<string, string> = {}
    const full = createApplyContext({ secrets: {}, imports: {} } as never)
    const old = ensureApplyContext({
      ...full,
      storeSecret: async (key: string, value: string) => {
        stored[key] = value
      },
    })
    expect(canStoreInEnvironment(old)).toBe(false)

    await old.storeSecret('HERE', 'a')
    expect(stored).toEqual({ HERE: 'a' })

    await expect(old.storeSecret('THERE', 'b', { environment: 'host' })).rejects.toThrow(
      /older than the engine[\s\S]*NOT in "host"/,
    )
    // Shown once by its provider, so it is not dropped.
    expect(stored.THERE).toBe('b')
  })

  test('a context with no writer at all is not marked as able to store anywhere', () => {
    // An apply under this engine, and an action under a CLI from before actions stored.
    const apply = createApplyContext({ secrets: {}, imports: {} } as never)
    const { storeSecret: _gone, ...before } = apply
    const ancient = ensureApplyContext(before as never)

    for (const ctx of [apply, ancient]) {
      expect(canStoreSecret(ctx)).toBe(false)
      expect(canStoreInEnvironment(ctx)).toBe(false)
      expect(() => assertCanStore(ctx)).toThrow(/cannot store a secret[\s\S]*Nothing was created/)
      expect(() => assertCanStore(ctx, 'host')).toThrow(/cannot store a secret/)
    }
  })

  test('assertCanStore passes what can store, and names the environment an older CLI cannot reach', () => {
    const now = createApplyContext({
      secrets: {},
      imports: {},
      storeSecret: async () => {},
    } as never)
    expect(() => assertCanStore(now)).not.toThrow()
    expect(() => assertCanStore(now, 'host')).not.toThrow()

    const older = ensureApplyContext({ ...now, storeSecret: async (_k: string, _v: string) => {} })
    expect(canStoreSecret(older)).toBe(true)
    expect(() => assertCanStore(older)).not.toThrow()
    expect(() => assertCanStore(older, 'host')).toThrow(
      /host environment[\s\S]*Nothing was created/,
    )
  })
})
