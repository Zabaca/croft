import { describe, expect, test } from 'bun:test'
import { buildSshArgs, pickHost, runLocalCheck } from './index'

describe('buildSshArgs', () => {
  test('never prompts: an apply has no one to answer a passphrase or a host-key question', () => {
    const args = buildSshArgs({ host: 'exit-node', user: 'root', connectTimeout: 8 })
    expect(args).toContain('BatchMode=yes')
    expect(args.join(' ')).toContain('ConnectTimeout=8')
    expect(args).toContain('root@exit-node')
  })

  test('leaves host-key checking at its default: accepting blindly would defeat it', () => {
    expect(
      buildSshArgs({ host: 'exit-node', user: 'root', connectTimeout: 8 }).join(' '),
    ).not.toContain('StrictHostKeyChecking=no')
  })
})

describe('pickHost', () => {
  // The exit node is reachable two ways and they fail independently: the
  // tailnet name is the normal route, the public IP is what is left when the
  // tailnet is exactly what broke, which is the state this module exists to
  // repair.
  test('uses the first host that answers', async () => {
    const tried: string[] = []
    const picked = await pickHost(['exit-node', '203.0.113.10'], async (h) => {
      tried.push(h)
      return true
    })
    expect(picked.host).toBe('exit-node')
    expect(tried).toEqual(['exit-node'])
  })

  test('falls through to the next when the preferred host is unreachable', async () => {
    const picked = await pickHost(['exit-node', '203.0.113.10'], async (h) => h !== 'exit-node')
    expect(picked.host).toBe('203.0.113.10')
    expect(picked.fallback).toBe(true)
  })

  test('reports which host it settled on, so a silent fallback is not silent', async () => {
    expect((await pickHost(['exit-node'], async () => true)).fallback).toBe(false)
  })

  test('names every host it tried when none answer', async () => {
    await expect(pickHost(['exit-node', '203.0.113.10'], async () => false)).rejects.toThrow(
      /exit-node.*203\.0\.113\.10/s,
    )
  })

  test('refuses an empty host list rather than reporting a confusing failure', async () => {
    await expect(pickHost([], async () => true)).rejects.toThrow(/no host/i)
  })
})

describe('runLocalCheck', () => {
  test('a passing check returns, a failing one stops with the command named and nothing sent', () => {
    expect(() => runLocalCheck('true', process.cwd())).not.toThrow()
    expect(() => runLocalCheck('exit 3', process.cwd())).toThrow(
      /the local check failed \(exit 3\); nothing was sent to the host/,
    )
  })
})
