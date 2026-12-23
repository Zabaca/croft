import { afterEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  incusStoragePoolModule,
  packageForDriver,
  parseDrivers,
  poolExists,
  renderCreateCommand,
} from './index'

// `incus info` prints YAML and has no --format flag, so the driver probe reads
// the shape verbatim from the daemon.
const INFO_DIR_ONLY = `config: {}
api_status: stable
environment:
  storage: dir
  storage_version: "1"
  storage_supported_drivers:
  - name: dir
    version: "1"
    remote: false
`

const INFO_WITH_BTRFS = `config: {}
environment:
  storage_supported_drivers:
  - name: btrfs
    version: "6.6.3"
    remote: false
  - name: dir
    version: "1"
    remote: false
`

const STORAGE_LIST = JSON.stringify([
  { name: 'default', driver: 'dir', config: { source: '/var/lib/incus/storage-pools/default' } },
  { name: 'sessions', driver: 'btrfs', config: { size: '200GiB' } },
])

describe('parseDrivers', () => {
  test('reads the driver names the daemon advertises', () => {
    expect(parseDrivers(INFO_WITH_BTRFS)).toEqual(['btrfs', 'dir'])
  })

  test('a box with no btrfs tooling advertises only dir', () => {
    expect(parseDrivers(INFO_DIR_ONLY)).toEqual(['dir'])
  })

  test('is empty rather than throwing when the key is absent', () => {
    expect(parseDrivers('environment: {}\n')).toEqual([])
  })
})

describe('packageForDriver', () => {
  test('maps each quota-capable driver to the apt package that enables it', () => {
    expect(packageForDriver('btrfs')).toBe('btrfs-progs')
    expect(packageForDriver('zfs')).toBe('zfsutils-linux')
    expect(packageForDriver('lvm')).toBe('lvm2')
  })

  test('dir needs no package: it is always available', () => {
    expect(packageForDriver('dir')).toBeNull()
  })
})

describe('poolExists', () => {
  test('finds a pool by exact name', () => {
    expect(poolExists(STORAGE_LIST, 'sessions')).toBe(true)
  })

  test('does not match on a prefix', () => {
    expect(poolExists(STORAGE_LIST, 'session')).toBe(false)
  })

  test('handles an empty list', () => {
    expect(poolExists('[]', 'sessions')).toBe(false)
  })
})

describe('renderCreateCommand', () => {
  test('a sized pool is loop-backed: the size is a cap, not an allocation', () => {
    expect(renderCreateCommand({ name: 'sessions', driver: 'btrfs', size: '200GiB' })).toBe(
      'sudo incus storage create sessions btrfs size=200GiB',
    )
  })

  test('a sourced pool takes the raw device instead', () => {
    expect(renderCreateCommand({ name: 'sessions', driver: 'btrfs', source: '/dev/nvme1n1' })).toBe(
      'sudo incus storage create sessions btrfs source=/dev/nvme1n1',
    )
  })
})

describe('config schema', () => {
  test('defaults to btrfs: in-tree, no DKMS, quota-capable', () => {
    expect(
      incusStoragePoolModule.configSchema.parse({ name: 'sessions', size: '200GiB' }).driver,
    ).toBe('btrfs')
  })

  test('rejects a pool that is neither sized nor sourced: incus would silently pick a default', () => {
    expect(() => incusStoragePoolModule.configSchema.parse({ name: 'sessions' })).toThrow()
  })

  test('rejects size and source together: they are different backing stories', () => {
    expect(() =>
      incusStoragePoolModule.configSchema.parse({
        name: 'sessions',
        size: '200GiB',
        source: '/dev/nvme1n1',
      }),
    ).toThrow()
  })

  test('pins the converge identity', () => {
    expect(incusStoragePoolModule.name).toBe('incus-storage-pool')
  })
})

describe('destroy', () => {
  const realPath = process.env.PATH
  const roots: string[] = []
  afterEach(() => {
    process.env.PATH = realPath
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
  })

  /**
   * A `sudo` of its own as the whole PATH, so nothing here can reach a real
   * daemon: `list` answers `listing` or fails, `delete` leaves a file behind.
   */
  function stubSudo(listing: string | { fails: string }): { deleted: () => boolean } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-stub-'))
    roots.push(root)
    const list =
      typeof listing === 'string'
        ? `printf '%s' '${listing}'`
        : `printf '%s' '${listing.fails}' >&2; exit 1`
    fs.writeFileSync(
      path.join(root, 'sudo'),
      `#!/bin/sh\ncase "$3" in\n  list) ${list} ;;\n  delete) : > '${root}/deleted' ;;\nesac\n`,
      { mode: 0o755 },
    )
    process.env.PATH = root
    return { deleted: () => fs.existsSync(path.join(root, 'deleted')) }
  }

  const config = () => incusStoragePoolModule.configSchema.parse({ name: 'sessions', size: '1GiB' })
  const ctx = { secrets: {}, imports: {}, projectRoot: '/tmp' }
  const thrown = () =>
    incusStoragePoolModule.destroy!(config(), ctx).then(
      () => undefined,
      (e: Error) => e,
    )

  test('deletes the pool it finds', async () => {
    const sudo = stubSudo(STORAGE_LIST)
    expect(await thrown()).toBeUndefined()
    expect(sudo.deleted()).toBe(true)
  })

  test('a pool that is not listed is already gone', async () => {
    const sudo = stubSudo('[]')
    expect(await thrown()).toBeUndefined()
    expect(sudo.deleted()).toBe(false)
  })

  test('a listing that fails proves nothing is gone', async () => {
    const sudo = stubSudo({ fails: 'daemon unreachable' })
    const error = await thrown()
    expect(error?.message).toContain('Pool "sessions" was not deleted')
    expect(error?.message).toContain('daemon unreachable')
    expect((error as never)?.[Symbol.for('zbc.destroy.leftStanding')]).toBe(true)
    expect(sudo.deleted()).toBe(false)
  })
})
