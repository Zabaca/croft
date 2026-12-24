import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { execSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  cloudflareModule,
  deleteLookup,
  declaredCustomDomains,
  patchRoutes,
  routeUrl,
  undeclaredCustomDomains,
} from './index'

/**
 * End-to-end resolver tests for the cloudflare module.
 *
 * These exercise the REAL `apply`, not `resolveWorkerValue` in isolation: a stub
 * `wrangler` binary is dropped at `<workdir>/node_modules/.bin/wrangler` (which
 * `resolveWrangler` prefers over `bunx`), so every wrangler invocation (the
 * `deploy` and each `secret put`) is recorded to a log file. The tests assert
 * on what actually reached wrangler: `--var` flags on the deploy call, secret
 * values piped via stdin, and, for the fail-fast contract, that a bad
 * reference throws WITHOUT wrangler ever being run (no half-applied worker).
 */

/**
 * POSIX-sh stub. Records each call (argv + stdin) to $STUB_LOG, and prints what
 * wrangler 4.129.0 prints, including, crucially, WHICH SCRIPT each subcommand
 * resolved from the flags it was handed, since that is the thing under test:
 *
 *   - `deploy` → `Deployed <script> triggers` + a `<script>.workers.dev` URL,
 *     where `<script>` is `--name` when given, else `<config name>-<--env>`,
 *     else the config name (`my-worker`). `deploy` honours `--name` on its own.
 *   - `secret put` → `Creating the secret for the Worker "<script>"` and
 *     `Success! Uploaded secret <KEY>`, where `<script>` comes from wrangler's
 *     `getLegacyScriptName`: `name && env ? name-env : name ?? config.name`.
 *     That last rule is the bug being tested: a stub that ignored it would let
 *     a module passing BOTH flags look correct.
 *
 *   - `deploy --help` → a help text naming `--secrets-file`, as wrangler's
 *     does, unless `$STUB_NO_SECRETS_FILE` is set (a wrangler too old for it).
 *   - `deploy --secrets-file <path>` → the file's contents are logged, since
 *     the module deletes it the moment the deploy returns.
 *
 * `$STUB_NO_URL` leaves the workers.dev line out, as wrangler does for a Worker
 * that has routes.
 *
 * `$STUB_DEPLOY_FAIL` makes a deploy exit 1 after reading its secrets file;
 * `$STUB_DEPLOY_SLEEP` makes it mark `<log>.started` and wait, so a signal can
 * arrive while the deploy runs.
 *
 * `$STUB_SECRET_SILENT` makes `secret put` print nothing (exit 0 anyway, as
 * wrangler does when it silently creates a draft worker) and
 * `$STUB_SECRET_WORKER` forces the script in the `Creating …` line, so the
 * mismatch guard can be exercised against a module that is already correct.
 */
const STUB_WRANGLER = `#!/bin/sh
input="$(cat)"
{
  printf '<<<CALL\\n'
  printf 'argv=%s\\n' "$*"
  printf 'token=%s\\n' "$CLOUDFLARE_API_TOKEN"
  printf 'stdin=%s\\n' "$input"
  printf 'CALL>>>\\n'
} >> "$STUB_LOG"

# Recover the --name / --env this call was handed.
flag_name=""
flag_env=""
flag_config=""
flag_secrets=""
flag_help=""
prev=""
for arg in "$@"; do
  case "$prev" in
    --name) flag_name="$arg" ;;
    --env) flag_env="$arg" ;;
    --config) flag_config="$arg" ;;
    --secrets-file) flag_secrets="$arg" ;;
  esac
  [ "$arg" = "--help" ] && flag_help=1
  prev="$arg"
done

if [ "$1" = "delete" ] && [ -n "$STUB_DELETE_WARNS" ]; then
  printf '%s\\n' "$STUB_DELETE_WARNS" >&2
  exit 0
fi

if [ "$1" = "delete" ] && [ -n "$STUB_DELETE_SAYS" ]; then
  printf '%s\\n' "$STUB_DELETE_SAYS" >&2
  exit 1
fi

if [ "$1" = "deploy" ] && [ -n "$flag_help" ]; then
  printf 'wrangler deploy [PATH]\n'
  printf '      --var  A key-value pair to be injected into the script as a variable\n'
  [ -n "$STUB_NO_SECRETS_FILE" ] || printf '      --secrets-file  Path to a file containing secrets to upload with the version\n'
  exit 0
fi

if [ -n "$flag_secrets" ]; then
  {
    printf '<<<SECRETS\n'
    cat "$flag_secrets"
    printf '\nSECRETS>>>\n'
    ls -l "$flag_secrets" | cut -c1-10
  } >> "$STUB_LOG"
fi

# Record the config file wrangler was actually handed, contents and all: the
# generated copy is deleted the moment deploy returns, so this log is the only
# place the patched bindings can be observed from outside the module.
if [ -n "$flag_config" ]; then
  {
    printf '<<<CFG\n'
    cat "$flag_config"
    printf '\nCFG>>>\n'
  } >> "$STUB_LOG"
fi

if [ "$1" = "deploy" ]; then
  # deploy: --name wins outright; otherwise the legacy <config name>-<env>.
  if [ -n "$flag_name" ]; then script="$flag_name"
  elif [ -n "$flag_env" ]; then script="my-worker-$flag_env"
  else script=my-worker
  fi
  if [ -n "$STUB_DEPLOY_SLEEP" ]; then
    : > "$STUB_LOG.started"
    exec sleep 30
  fi
  if [ -n "$STUB_DEPLOY_FAIL" ]; then
    printf 'Error: the upload was rejected\\n' >&2
    exit 1
  fi
  printf 'Total Upload: 1 KiB / gzip: 1 KiB\\n'
  printf 'Deployed %s triggers (1.23 sec)\\n' "$script"
  [ -n "$STUB_NO_URL" ] || printf 'https://%s.workers.dev\\n' "$script"
fi

if [ "$1" = "secret" ] && [ "$2" = "put" ] && [ -z "$STUB_SECRET_SILENT" ]; then
  # secret put: wrangler's getLegacyScriptName CONCATENATES name and env.
  if [ -n "$flag_name" ] && [ -n "$flag_env" ]; then script="$flag_name-$flag_env"
  elif [ -n "$flag_name" ]; then script="$flag_name"
  elif [ -n "$flag_env" ]; then script="my-worker-$flag_env"
  else script=my-worker
  fi
  [ -z "$STUB_SECRET_WORKER" ] || script="$STUB_SECRET_WORKER"
  printf 'Creating the secret for the Worker "%s"\\n' "$script"
  printf 'Success! Uploaded secret %s\\n' "$3"
fi
exit 0
`

interface WranglerCall {
  argv: string[]
  token: string
  stdin: string
}

/** Parse the stub's log into an ordered list of `{ argv, token, stdin }` calls. */
function parseCalls(log: string): WranglerCall[] {
  const calls: WranglerCall[] = []
  const re = /<<<CALL\nargv=(.*)\ntoken=(.*)\nstdin=([\s\S]*?)\nCALL>>>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(log)) !== null) {
    calls.push({ argv: m[1].length ? m[1].split(' ') : [], token: m[2], stdin: m[3] })
  }
  return calls
}

/**
 * The `--config` files the stub was handed, parsed, in call order. Plain JSON:
 * the module writes the generated copy with `JSON.stringify`, so comments and
 * trailing commas are already gone by the time wrangler sees it.
 */
function parseConfigs(log: string): Array<Record<string, unknown>> {
  const configs: Array<Record<string, unknown>> = []
  const re = /<<<CFG\n([\s\S]*?)\nCFG>>>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(log)) !== null) {
    configs.push(JSON.parse(m[1]) as Record<string, unknown>)
  }
  return configs
}

/** The `--secrets-file` contents the stub was handed, parsed, in call order. */
function parseSecretsFiles(log: string): Array<Record<string, string>> {
  const files: Array<Record<string, string>> = []
  const re = /<<<SECRETS\n([\s\S]*?)\nSECRETS>>>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(log)) !== null) {
    files.push(JSON.parse(m[1]) as Record<string, string>)
  }
  return files
}

const createdRoots: string[] = []
const stubEnvKeys = new Set<string>()

afterEach(() => {
  delete process.env.STUB_LOG
  for (const key of stubEnvKeys) delete process.env[key]
  stubEnvKeys.clear()
  for (const root of createdRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/** Run `apply` against a fresh stubbed workdir; capture calls even on throw. */
async function runApply(opts: {
  config?: Record<string, unknown>
  secrets?: Record<string, string>
  /** Replace the secrets map entirely (no default CLOUDFLARE_API_TOKEN). */
  bareSecrets?: Record<string, string>
  imports?: Record<string, unknown>
  /** Extra env for the stub (STUB_SECRET_SILENT / STUB_SECRET_WORKER). */
  stubEnv?: Record<string, string>
  /** Written to `<workdir>/wrangler.jsonc`, the package's own wrangler config. */
  wranglerConfig?: string
  /** Run against the freshly-created project root before `apply` (e.g. `git init`). */
  prepare?: (root: string) => void
  /** Started alongside `apply`, awaited after it: for a signal while it runs. */
  during?: (where: { logPath: string }) => Promise<void>
}): Promise<{
  result?: { deployUrl: string }
  error?: Error
  calls: WranglerCall[]
  configs: Array<Record<string, unknown>>
  secretsFiles: Array<Record<string, string>>
  log: string
  root: string
}> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-stub-'))
  createdRoots.push(root)
  const binDir = path.join(root, 'node_modules', '.bin')
  fs.mkdirSync(binDir, { recursive: true })
  const stubPath = path.join(binDir, 'wrangler')
  fs.writeFileSync(stubPath, STUB_WRANGLER, { mode: 0o755 })
  fs.chmodSync(stubPath, 0o755)

  if (opts.wranglerConfig !== undefined) {
    fs.writeFileSync(path.join(root, 'wrangler.jsonc'), opts.wranglerConfig)
  }

  const logPath = path.join(root, 'calls.log')
  process.env.STUB_LOG = logPath
  for (const [k, v] of Object.entries(opts.stubEnv ?? {})) {
    process.env[k] = v
    stubEnvKeys.add(k)
  }

  // Parse through the schema so defaults (workerSecrets/workerVars → []) and the
  // union validation apply exactly as the engine would.
  const config = cloudflareModule.configSchema.parse({
    workdir: '.',
    accountId: 'acct-1',
    ...opts.config,
  })
  const ctx = {
    secrets: opts.bareSecrets ?? { CLOUDFLARE_API_TOKEN: 'cf-token', ...opts.secrets },
    imports: opts.imports ?? {},
    projectRoot: root,
  }
  opts.prepare?.(root)

  let result: { deployUrl: string } | undefined
  let error: Error | undefined
  const during = opts.during?.({ logPath })
  try {
    result = (await cloudflareModule.apply(config, ctx)) as { deployUrl: string }
  } catch (e) {
    error = e as Error
  }
  await during
  const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : ''
  return {
    result,
    error,
    calls: parseCalls(log),
    configs: parseConfigs(log),
    secretsFiles: parseSecretsFiles(log),
    log,
    root,
  }
}

/** Run `destroy` against the same stubbed workdir; capture calls even on throw. */
async function runDestroy(opts: {
  config?: Record<string, unknown>
  secrets?: Record<string, string>
  bareSecrets?: Record<string, string>
  imports?: Record<string, unknown>
  files?: Record<string, string>
}): Promise<{ error?: Error; calls: WranglerCall[] }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-stub-'))
  createdRoots.push(root)
  const binDir = path.join(root, 'node_modules', '.bin')
  fs.mkdirSync(binDir, { recursive: true })
  const stubPath = path.join(binDir, 'wrangler')
  fs.writeFileSync(stubPath, STUB_WRANGLER, { mode: 0o755 })
  fs.chmodSync(stubPath, 0o755)

  for (const [file, text] of Object.entries(opts.files ?? {})) {
    fs.writeFileSync(path.join(root, file), text)
  }

  const logPath = path.join(root, 'calls.log')
  process.env.STUB_LOG = logPath

  const config = cloudflareModule.configSchema.parse({
    workdir: '.',
    accountId: 'acct-1',
    ...opts.config,
  })
  const ctx = {
    secrets: opts.bareSecrets ?? { CLOUDFLARE_API_TOKEN: 'cf-token', ...opts.secrets },
    imports: opts.imports ?? {},
    projectRoot: root,
  }

  let error: Error | undefined
  try {
    await cloudflareModule.destroy!(config, ctx)
  } catch (e) {
    error = e as Error
  }
  const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : ''
  return { error, calls: parseCalls(log) }
}

const deployCall = (calls: WranglerCall[]) =>
  calls.find((c) => c.argv[0] === 'deploy' && !c.argv.includes('--help'))
/** The path a deploy was handed with `--secrets-file`, if any. */
const secretsFileArg = (calls: WranglerCall[]) => {
  const argv = deployCall(calls)?.argv ?? []
  const i = argv.indexOf('--secrets-file')
  return i >= 0 ? argv[i + 1] : undefined
}
/** A wrangler too old for `deploy --secrets-file`. */
const OLD_WRANGLER = { STUB_NO_SECRETS_FILE: '1' }
const secretCalls = (calls: WranglerCall[]) =>
  calls.filter((c) => c.argv[0] === 'secret' && c.argv[1] === 'put')

describe('cloudflare apply: sanity', () => {
  test('the stub binary is actually invoked (deploy + URL parsed)', async () => {
    const { result, error, calls } = await runApply({})
    expect(error).toBeUndefined()
    expect(result?.deployUrl).toBe('https://my-worker.workers.dev')
    expect(deployCall(calls)).toBeDefined()
    expect(secretCalls(calls)).toHaveLength(0)
  })
})

describe('cloudflare apply: plain-name resolution (secrets.yaml)', () => {
  test('workerSecrets plain name → uploaded with the deploy, in a file only the deploy reads', async () => {
    const { error, calls, secretsFiles, log } = await runApply({
      config: { workerSecrets: ['MY_SECRET'] },
      secrets: { MY_SECRET: 's3cr3t' },
    })
    expect(error).toBeUndefined()
    expect(secretsFiles).toEqual([{ MY_SECRET: 's3cr3t' }])
    expect(secretCalls(calls)).toHaveLength(0)
    // Readable by this user alone, and gone once the deploy returned.
    expect(log).toContain('-rw-------')
    expect(fs.existsSync(secretsFileArg(calls)!)).toBe(false)
    // The value is in the file, never on the deploy command line.
    expect(deployCall(calls)?.argv.join(' ')).not.toContain('s3cr3t')
  })

  test('workerSecrets plain name, older wrangler → secret put with value piped via stdin', async () => {
    const { error, calls } = await runApply({
      config: { workerSecrets: ['MY_SECRET'] },
      secrets: { MY_SECRET: 's3cr3t' },
      stubEnv: OLD_WRANGLER,
    })
    expect(error).toBeUndefined()
    expect(secretsFileArg(calls)).toBeUndefined()
    const secrets = secretCalls(calls)
    expect(secrets).toHaveLength(1)
    expect(secrets[0].argv).toEqual(['secret', 'put', 'MY_SECRET'])
    expect(secrets[0].stdin).toBe('s3cr3t')
    // Secret value never rides on the deploy command line.
    expect(deployCall(calls)?.argv.join(' ')).not.toContain('s3cr3t')
  })

  test('workerVars plain name → --var NAME:VALUE on the deploy call', async () => {
    const { error, calls } = await runApply({
      config: { workerVars: ['PUBLIC_CFG'] },
      secrets: { PUBLIC_CFG: 'hello' },
    })
    expect(error).toBeUndefined()
    const deploy = deployCall(calls)
    const i = deploy!.argv.indexOf('--var')
    expect(i).toBeGreaterThanOrEqual(0)
    expect(deploy!.argv[i + 1]).toBe('PUBLIC_CFG:hello')
    expect(secretCalls(calls)).toHaveLength(0)
  })
})

describe('cloudflare apply: import-reference resolution (ctx.imports)', () => {
  test('workerVars { name, from, output } → resolved value as --var under NAME', async () => {
    const { error, calls } = await runApply({
      config: { workerVars: [{ name: 'DB_URL', from: 'main-db', output: 'databaseUrl' }] },
      imports: { 'main-db': { databaseUrl: 'libsql://x.turso.io', authToken: 'tok' } },
    })
    expect(error).toBeUndefined()
    const deploy = deployCall(calls)
    const i = deploy!.argv.indexOf('--var')
    // A colon-bearing value (libsql:// URL) must survive intact after NAME:.
    expect(deploy!.argv[i + 1]).toBe('DB_URL:libsql://x.turso.io')
  })

  test('workerSecrets { name, from, output } → uploaded with the deploy under NAME', async () => {
    const { error, calls, secretsFiles } = await runApply({
      config: { workerSecrets: [{ name: 'DB_TOKEN', from: 'main-db', output: 'authToken' }] },
      imports: { 'main-db': { databaseUrl: 'libsql://x.turso.io', authToken: 'tok-123' } },
    })
    expect(error).toBeUndefined()
    expect(secretsFiles).toEqual([{ DB_TOKEN: 'tok-123' }])
    expect(deployCall(calls)?.argv.join(' ')).not.toContain('tok-123')
  })

  test('workerSecrets { name, from, output }, older wrangler → secret put NAME via stdin', async () => {
    const { error, calls } = await runApply({
      config: { workerSecrets: [{ name: 'DB_TOKEN', from: 'main-db', output: 'authToken' }] },
      imports: { 'main-db': { databaseUrl: 'libsql://x.turso.io', authToken: 'tok-123' } },
      stubEnv: OLD_WRANGLER,
    })
    expect(error).toBeUndefined()
    const secrets = secretCalls(calls)
    expect(secrets).toHaveLength(1)
    expect(secrets[0].argv).toEqual(['secret', 'put', 'DB_TOKEN'])
    expect(secrets[0].stdin).toBe('tok-123')
    // An imported auth token must not leak onto the deploy command line.
    expect(deployCall(calls)?.argv.join(' ')).not.toContain('tok-123')
  })
})

describe('cloudflare apply: apiToken from an imported instance', () => {
  test('apiToken { from, output } → wrangler runs with the imported value, not secrets.yaml', async () => {
    const { error, calls } = await runApply({
      config: { apiToken: { from: 'deploy-token', output: 'tokenValue' } },
      imports: { 'deploy-token': { tokenValue: 'minted-tok', tokenId: 'tok-1' } },
    })
    expect(error).toBeUndefined()
    const deploy = deployCall(calls)
    expect(deploy?.token).toBe('minted-tok')
  })

  test('omitted apiToken keeps the secrets.yaml fallback', async () => {
    const { error, calls } = await runApply({})
    expect(error).toBeUndefined()
    expect(deployCall(calls)?.token).toBe('cf-token')
  })

  test('apiToken referencing an instance not in imports → fail-fast, no wrangler', async () => {
    const { error, calls } = await runApply({
      config: { apiToken: { from: 'ghost', output: 'tokenValue' } },
      imports: {},
    })
    expect(error).toBeDefined()
    expect(error!.message).toContain('ghost')
    expect(error!.message).toContain('apiToken')
    expect(calls).toHaveLength(0)
  })

  test('apiToken referencing an output the instance does not emit → fail-fast', async () => {
    const { error, calls } = await runApply({
      config: { apiToken: { from: 'deploy-token', output: 'missing' } },
      imports: { 'deploy-token': { tokenValue: 'minted-tok' } },
    })
    expect(error).toBeDefined()
    expect(error!.message).toContain('missing')
    expect(error!.message).toContain('deploy-token')
    expect(calls).toHaveLength(0)
  })

  test('no apiToken config and no CLOUDFLARE_API_TOKEN secret → clear error, no wrangler', async () => {
    const { error, calls } = await runApply({ bareSecrets: {} })
    expect(error).toBeDefined()
    expect(error!.message).toContain('CLOUDFLARE_API_TOKEN')
    expect(calls).toHaveLength(0)
  })
})

describe('cloudflare apply: hard errors are fail-fast (no wrangler runs)', () => {
  test('reference to an instance not in imports throws, naming both', async () => {
    const { error, calls } = await runApply({
      config: { workerVars: [{ name: 'X', from: 'ghost', output: 'y' }] },
      imports: {},
    })
    expect(error).toBeDefined()
    expect(error!.message).toContain('ghost')
    expect(error!.message).toContain('X')
    expect(error!.message).toContain('imports')
    expect(calls).toHaveLength(0) // fail-fast: wrangler never ran
  })

  test('reference to an output the instance does not emit throws, naming both', async () => {
    const { error, calls } = await runApply({
      config: { workerSecrets: [{ name: 'X', from: 'main-db', output: 'missing' }] },
      imports: { 'main-db': { databaseUrl: 'libsql://x.turso.io' } },
    })
    expect(error).toBeDefined()
    expect(error!.message).toContain('missing')
    expect(error!.message).toContain('main-db')
    // Regression guard: a bad workerSecrets ref must NOT deploy first.
    expect(calls).toHaveLength(0)
  })

  test('plain name missing from secrets.yaml throws before deploy', async () => {
    const { error, calls } = await runApply({
      config: { workerSecrets: ['NOPE'] },
    })
    expect(error).toBeDefined()
    expect(error!.message).toContain('NOPE')
    expect(error!.message).toContain('secrets.yaml')
    expect(calls).toHaveLength(0)
  })
})

// Guard: the stub must be a POSIX-sh script so spawnSync can exec it directly.
test('stub wrangler is executable on this platform', () => {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-probe-'))
  try {
    const p = path.join(probe, 'wrangler')
    fs.writeFileSync(p, STUB_WRANGLER, { mode: 0o755 })
    fs.chmodSync(p, 0o755)
    const out = execSync(`STUB_LOG=/dev/null ${p} deploy`, { encoding: 'utf8' })
    expect(out).toMatch(/Deployed\s+\S+\s+triggers/)
  } finally {
    fs.rmSync(probe, { recursive: true, force: true })
  }
})

describe('routeUrl', () => {
  test('names the origin a concrete route answers on', () => {
    expect(routeUrl(['zbc.zabaca.com/*'])).toBe('https://zbc.zabaca.com')
    expect(routeUrl(['zbc.zabaca.com/api/*'])).toBe('https://zbc.zabaca.com')
  })

  test('a wildcard host is a set, not an address', () => {
    // `https://*.example.com` looks like a URL and resolves to nothing, so a
    // dependent reading deployUrl would get a string it cannot fetch.
    expect(routeUrl(['*.example.com/*'])).toBe('')
    expect(routeUrl(['*.example.com/*', 'real.example.com/*'])).toBe('https://real.example.com')
  })

  test('no routes means no url, not a fabricated one', () => {
    expect(routeUrl([])).toBe('')
  })
})

/**
 * A route that names its zone.
 *
 * `--route` carries a pattern and nothing else, and wrangler then finds the
 * zone by walking the pattern's host. That lookup was not enough for one
 * project, whose zone also carries custom hostnames for other people's
 * domains: its route was refused until it said which zone it belonged to, so
 * it declared the route in the package's wrangler config, the one place this
 * module says a route must not live. These pin the other way: the route stays
 * in the instance and reaches wrangler in the file it deploys.
 */
/** Run `fn` and return what it wrote with console.warn. */
const warnings = async (fn: () => unknown): Promise<string[]> => {
  const seen: string[] = []
  const original = console.warn
  console.warn = (...args: unknown[]) => void seen.push(args.join(' '))
  try {
    await fn()
  } finally {
    console.warn = original
  }
  return seen
}
const entry = (zoneName: string) => [{ pattern: 'api.example.com/*', zoneName }]

describe('cloudflare apply: a route may name its zone', () => {
  const PLAIN_CONFIG = `{
  // The package's own config declares no route: routes are the instance's.
  "name": "my-worker",
}`
  const ZONE_ID = '0123456789abcdef0123456789abcdef'
  const routeFlags = (calls: WranglerCall[]) =>
    (deployCall(calls)?.argv ?? []).filter((_, i, argv) => argv[i - 1] === '--route')
  /** Parse the config the way the engine does, returning the refusal's text. */
  const refusal = (routes: unknown): string => {
    const parsed = cloudflareModule.configSchema.safeParse({
      workdir: '.',
      accountId: 'acct-1',
      routes,
    })
    return parsed.success ? '' : parsed.error.issues.map((i) => i.message).join('\n')
  }

  test('a plain pattern is still a --route flag, with no generated config', async () => {
    const { error, calls, configs } = await runApply({
      wranglerConfig: PLAIN_CONFIG,
      config: { routes: ['api.example.com/*'] },
    })
    expect(error).toBeUndefined()
    expect(routeFlags(calls)).toEqual(['api.example.com/*'])
    expect(configs).toHaveLength(0)
  })

  test('{ pattern, zoneName } reaches wrangler as zone_name, in the config it deploys', async () => {
    const { error, calls, configs } = await runApply({
      wranglerConfig: PLAIN_CONFIG,
      config: { routes: [{ pattern: 'api.example.com/*', zoneName: 'example.com' }] },
    })
    expect(error).toBeUndefined()
    expect(configs).toHaveLength(1)
    expect(configs[0].routes).toEqual([{ pattern: 'api.example.com/*', zone_name: 'example.com' }])
    // Everything else about the package's config survives the round-trip.
    expect(configs[0].name).toBe('my-worker')
    // --route has no way to carry a zone, so none is passed: a flag beside the
    // file would replace the file's routes and drop the zone again.
    expect(routeFlags(calls)).toEqual([])
    // The deploy read the generated copy, and it is gone afterwards.
    const deploy = deployCall(calls)!
    const cfgPath = deploy.argv[deploy.argv.indexOf('--config') + 1]
    expect(cfgPath).toBeDefined()
    expect(fs.existsSync(cfgPath)).toBe(false)
  })

  test('{ pattern, zoneId } reaches wrangler as zone_id', async () => {
    const { error, configs } = await runApply({
      wranglerConfig: PLAIN_CONFIG,
      config: { routes: [{ pattern: 'api.example.com/*', zoneId: ZONE_ID }] },
    })
    expect(error).toBeUndefined()
    expect(configs[0].routes).toEqual([{ pattern: 'api.example.com/*', zone_id: ZONE_ID }])
  })

  test('the zone can come from an imported instance, by id or by name', async () => {
    const { error, configs } = await runApply({
      wranglerConfig: PLAIN_CONFIG,
      config: {
        routes: [
          { pattern: 'api.example.com/*', zoneId: { from: 'zone', output: 'zoneId' } },
          { pattern: 'www.example.com/*', zoneName: { from: 'zone', output: 'zoneName' } },
        ],
      },
      imports: { zone: { zoneId: ZONE_ID, zoneName: 'example.com' } },
    })
    expect(error).toBeUndefined()
    expect(configs[0].routes).toEqual([
      { pattern: 'api.example.com/*', zone_id: ZONE_ID },
      { pattern: 'www.example.com/*', zone_name: 'example.com' },
    ])
  })

  test('a zone reference to an instance not in imports fails before wrangler runs', async () => {
    const { error, calls } = await runApply({
      wranglerConfig: PLAIN_CONFIG,
      config: {
        routes: [{ pattern: 'api.example.com/*', zoneId: { from: 'ghost', output: 'zoneId' } }],
      },
    })
    expect(error).toBeDefined()
    expect(error!.message).toContain('ghost')
    expect(error!.message).toContain('api.example.com/*')
    expect(calls).toHaveLength(0)
  })

  test('an imported value that is not a zone id fails before wrangler runs', async () => {
    const { error, calls } = await runApply({
      wranglerConfig: PLAIN_CONFIG,
      config: {
        routes: [{ pattern: 'api.example.com/*', zoneId: { from: 'zone', output: 'zoneName' } }],
      },
      imports: { zone: { zoneName: 'example.com' } },
    })
    expect(error).toBeDefined()
    expect(error!.message).toContain('api.example.com/*')
    expect(error!.message).toContain('zoneName')
    expect(calls).toHaveLength(0)
  })

  test('one zoned route moves every route into the file, in the order declared', async () => {
    const { error, calls, configs } = await runApply({
      wranglerConfig: PLAIN_CONFIG,
      config: {
        routes: [
          'plain.example.org/*',
          { pattern: 'api.example.com/*', zoneName: 'example.com' },
          'other.example.org/*',
        ],
      },
    })
    expect(error).toBeUndefined()
    expect(configs[0].routes).toEqual([
      'plain.example.org/*',
      { pattern: 'api.example.com/*', zone_name: 'example.com' },
      'other.example.org/*',
    ])
    expect(routeFlags(calls)).toEqual([])
  })

  test("the instance's routes replace the file's own, as --route does", async () => {
    const { error, configs } = await runApply({
      wranglerConfig: `{
  "name": "my-worker",
  "route": "left-behind.example.com/*",
}`,
      config: { routes: [{ pattern: 'api.example.com/*', zoneName: 'example.com' }] },
    })
    expect(error).toBeUndefined()
    expect(configs[0].routes).toEqual([{ pattern: 'api.example.com/*', zone_name: 'example.com' }])
    // wrangler refuses a block holding both `route` and `routes`.
    expect('route' in configs[0]).toBe(false)
  })

  test('with wranglerEnv, the routes go on that env block and leave the top level alone', async () => {
    const { error, configs } = await runApply({
      wranglerConfig: `{
  "name": "my-worker",
  "routes": ["staging.example.com/*"],
  "env": { "production": { "route": "old.example.com/*" } },
}`,
      config: {
        wranglerEnv: 'production',
        routes: [{ pattern: 'api.example.com/*', zoneName: 'example.com' }],
      },
    })
    expect(error).toBeUndefined()
    const env = configs[0].env as { production: Record<string, unknown> }
    expect(env.production.routes).toEqual([
      { pattern: 'api.example.com/*', zone_name: 'example.com' },
    ])
    expect('route' in env.production).toBe(false)
    expect(configs[0].routes).toEqual(['staging.example.com/*'])
  })

  test('with wranglerEnv and no such block, the top level is what wrangler deploys', () => {
    // wrangler reads the top-level block for an environment the file does not
    // declare, so a block made up here would change what else it deploys.
    const config: Record<string, unknown> = { name: 'my-worker' }
    patchRoutes(config, [{ pattern: 'api.example.com/*', zone_name: 'example.com' }], 'preview')
    expect(config.routes).toEqual([{ pattern: 'api.example.com/*', zone_name: 'example.com' }])
    expect(config.env).toBeUndefined()
  })

  test('zoned routes and bindings share the one generated config', async () => {
    const { error, configs } = await runApply({
      wranglerConfig: `{
  "name": "my-worker",
  "d1_databases": [{ "binding": "DB", "database_id": "PLACEHOLDER" }],
}`,
      config: {
        routes: [{ pattern: 'api.example.com/*', zoneName: 'example.com' }],
        bindings: [{ type: 'd1_databases', binding: 'DB', field: 'database_id', value: 'db-1' }],
      },
    })
    expect(error).toBeUndefined()
    expect(configs).toHaveLength(1)
    expect(configs[0].routes).toEqual([{ pattern: 'api.example.com/*', zone_name: 'example.com' }])
    expect((configs[0].d1_databases as Array<Record<string, string>>)[0].database_id).toBe('db-1')
  })

  test('a zoned route with no wrangler.jsonc to carry it fails before wrangler runs', async () => {
    const { error, calls } = await runApply({
      config: { routes: [{ pattern: 'api.example.com/*', zoneName: 'example.com' }] },
    })
    expect(error).toBeDefined()
    expect(error!.message).toContain('wrangler.jsonc')
    expect(error!.message).toContain('routes')
    expect(calls).toHaveLength(0)
  })

  test('deployUrl still answers from the pattern of a zoned route', async () => {
    const { result } = await runApply({
      wranglerConfig: PLAIN_CONFIG,
      config: { routes: [{ pattern: 'api.example.com/*', zoneName: 'example.com' }] },
      stubEnv: { STUB_NO_URL: '1' },
    })
    expect(result?.deployUrl).toBe('https://api.example.com')
  })

  describe('what the schema refuses', () => {
    test('nothing, for the shapes above', () => {
      expect(
        refusal([
          'api.example.com/*',
          { pattern: 'api.example.com/*', zoneName: 'example.com' },
          { pattern: 'api.example.com/*', zoneId: ZONE_ID },
          { pattern: 'api.example.com/*', zoneId: { from: 'zone', output: 'zoneId' } },
        ]),
      ).toBe('')
    })

    test('a route naming its zone twice: wrangler takes one or the other', () => {
      expect(
        refusal([{ pattern: 'api.example.com/*', zoneName: 'example.com', zoneId: ZONE_ID }]),
      ).toContain('not both')
    })

    test('an object with no zone: that is what the plain string is for', () => {
      expect(refusal([{ pattern: 'api.example.com/*' }])).toContain('plain string')
    })

    test("wrangler's own spelling, naming the key to write instead", () => {
      const message = refusal([{ pattern: 'api.example.com/*', zone_name: 'example.com' }])
      expect(message).toContain('zone_name')
      expect(message).toContain('zoneName')
    })

    test('a custom domain, which this key deliberately is not', () => {
      expect(refusal([{ pattern: 'api.example.com', custom_domain: true }])).toContain(
        'custom_domain',
      )
    })

    test('a pattern where the zone name goes, and a name where the id goes', () => {
      expect(refusal([{ pattern: 'api.example.com/*', zoneName: 'example.com/*' }])).toContain(
        'zoneName',
      )
      expect(refusal([{ pattern: 'api.example.com/*', zoneId: 'example.com' }])).toContain('zoneId')
    })

    test('an empty pattern', () => {
      expect(refusal([{ pattern: '', zoneName: 'example.com' }])).toContain('pattern')
    })
  })

  describe('a zone name that looks like a subdomain warns, and is never refused', () => {
    test('a subdomain warns at config time, naming the domain it may be under', async () => {
      let message = ''
      const seen = await warnings(() => (message = refusal(entry('api.example.com'))))
      expect(message).toBe('')
      expect(seen).toHaveLength(1)
      expect(seen[0]).toContain('looks like a subdomain of "example.com"')
    })

    test('a subdomain of a two-part suffix warns too', async () => {
      const seen = await warnings(() => refusal(entry('api.example.co.uk')))
      expect(seen[0]).toContain('"example.co.uk"')
    })

    test('names the check cannot tell from a subdomain are accepted, with the same warning', async () => {
      // Real zones: a name under a suffix the check does not know, or an
      // Enterprise subdomain zone. The check cannot see which, so it never refuses.
      for (const name of ['example.asn.au', 'example.school.nz', 'example.eu.com']) {
        let message = 'unset'
        await warnings(() => (message = refusal(entry(name))))
        expect(message).toBe('')
      }
    })

    test('a registered domain does not warn', async () => {
      for (const name of ['example.com', 'example.co.uk', 'example.com.au', 'example.de']) {
        expect(await warnings(() => refusal(entry(name)))).toEqual([])
      }
    })

    test('a zone name that is a pattern is still refused', () => {
      expect(refusal(entry('example.com/*'))).toContain('zoneName')
    })

    test('a subdomain read from an import warns when applied, and the deploy goes ahead', async () => {
      let outcome: Awaited<ReturnType<typeof runApply>> | undefined
      const seen = await warnings(async () => {
        outcome = await runApply({
          wranglerConfig: PLAIN_CONFIG,
          config: {
            routes: [
              { pattern: 'api.example.com/*', zoneName: { from: 'zone', output: 'zoneName' } },
            ],
          },
          imports: { zone: { zoneName: 'api.example.com' } },
        })
      })
      expect(outcome!.error).toBeUndefined()
      expect(outcome!.configs[0].routes).toEqual([
        { pattern: 'api.example.com/*', zone_name: 'api.example.com' },
      ])
      expect(seen.some((w) => w.includes('looks like a subdomain'))).toBe(true)
    })
  })

  /**
   * A package a build tool wrote a config for. The Vite plugin builds the Worker
   * into `dist/<name>/` with a wrangler config beside it and points
   * `.wrangler/deploy/config.json` at that config; a plain deploy follows the
   * pointer, and one given `--config` does not. The source config of such a
   * package is a shell (no `main`, bindings with other values), so a zoned
   * route patched into it would deploy the shell.
   */
  describe('a package with a built config', () => {
    const SOURCE_CONFIG = `{
  "name": "my-worker",
  "compatibility_date": "2026-01-01",
  "d1_databases": [{ "binding": "DB", "database_id": "source-placeholder" }],
}`
    const BUILT = {
      name: 'my-worker',
      main: 'index.js',
      assets: { directory: '../client' },
      compatibility_date: '2026-01-01',
      d1_databases: [{ binding: 'DB', database_id: 'built-placeholder' }],
      kv_namespaces: [{ binding: 'CACHE', id: 'built-kv' }],
    }
    /** Write the built config and the pointer the way the Vite plugin does. */
    const built =
      (
        config: Record<string, unknown> = BUILT,
        pointerTarget = '../../dist/my_worker/wrangler.json',
      ) =>
      (root: string) => {
        fs.mkdirSync(path.join(root, 'dist', 'my_worker'), { recursive: true })
        fs.writeFileSync(
          path.join(root, 'dist', 'my_worker', 'wrangler.json'),
          JSON.stringify(config),
        )
        fs.mkdirSync(path.join(root, '.wrangler', 'deploy'), { recursive: true })
        fs.writeFileSync(
          path.join(root, '.wrangler', 'deploy', 'config.json'),
          JSON.stringify({ configPath: pointerTarget }),
        )
      }
    const configArg = (calls: WranglerCall[]) => {
      const argv = deployCall(calls)?.argv ?? []
      return argv[argv.indexOf('--config') + 1]
    }

    test('the zoned routes are patched into the built config, written beside it', async () => {
      const { error, calls, configs, root } = await runApply({
        wranglerConfig: SOURCE_CONFIG,
        prepare: built(),
        config: { routes: [{ pattern: 'api.example.com/*', zoneName: 'example.com' }] },
      })
      expect(error).toBeUndefined()
      expect(configs).toHaveLength(1)
      // What the build produced is what deploys: its entry, assets and bindings.
      expect(configs[0].main).toBe('index.js')
      expect(configs[0].assets).toEqual({ directory: '../client' })
      expect(configs[0].d1_databases).toEqual([{ binding: 'DB', database_id: 'built-placeholder' }])
      expect(configs[0].kv_namespaces).toEqual([{ binding: 'CACHE', id: 'built-kv' }])
      expect(configs[0].routes).toEqual([
        { pattern: 'api.example.com/*', zone_name: 'example.com' },
      ])
      // Beside the built config, so its relative paths still resolve, and gone after.
      const generated = configArg(calls)
      expect(fs.realpathSync(path.dirname(generated))).toBe(
        fs.realpathSync(path.join(root, 'dist', 'my_worker')),
      )
      expect(fs.existsSync(generated)).toBe(false)
      // The built config itself is untouched.
      expect(
        JSON.parse(fs.readFileSync(path.join(root, 'dist', 'my_worker', 'wrangler.json'), 'utf8')),
      ).toEqual(BUILT)
      expect(routeFlags(calls)).toEqual([])
    })

    test('bindings are patched into the built config too', async () => {
      const { error, configs } = await runApply({
        wranglerConfig: SOURCE_CONFIG,
        prepare: built(),
        config: {
          bindings: [{ type: 'd1_databases', binding: 'DB', field: 'database_id', value: 'db-1' }],
          routes: [{ pattern: 'api.example.com/*', zoneId: '0123456789abcdef0123456789abcdef' }],
        },
      })
      expect(error).toBeUndefined()
      expect((configs[0].d1_databases as Array<Record<string, string>>)[0].database_id).toBe('db-1')
      expect(configs[0].main).toBe('index.js')
    })

    test('a binding the built config does not declare fails before wrangler runs', async () => {
      const { error, calls } = await runApply({
        wranglerConfig: SOURCE_CONFIG,
        prepare: built({ name: 'my-worker', main: 'index.js' }),
        config: {
          bindings: [{ type: 'd1_databases', binding: 'DB', field: 'database_id', value: 'db-1' }],
        },
      })
      expect(error!.message).toContain('DB')
      expect(calls).toHaveLength(0)
    })

    test('plain patterns still go as --route, and the pointer is left to wrangler', async () => {
      const { error, calls, configs } = await runApply({
        wranglerConfig: SOURCE_CONFIG,
        prepare: built(),
        config: { routes: ['api.example.com/*'] },
      })
      expect(error).toBeUndefined()
      expect(configs).toHaveLength(0)
      expect(routeFlags(calls)).toEqual(['api.example.com/*'])
      expect(deployCall(calls)!.argv).not.toContain('--config')
    })

    test('a package with no pointer still patches its own wrangler.jsonc', async () => {
      const { error, configs } = await runApply({
        wranglerConfig: SOURCE_CONFIG,
        config: { routes: [{ pattern: 'api.example.com/*', zoneName: 'example.com' }] },
      })
      expect(error).toBeUndefined()
      expect(configs[0].main).toBeUndefined()
      expect((configs[0].d1_databases as Array<Record<string, string>>)[0].database_id).toBe(
        'source-placeholder',
      )
    })

    test('the built config needs no wrangler.jsonc beside it', async () => {
      const { error, configs } = await runApply({
        prepare: built(),
        config: { routes: [{ pattern: 'api.example.com/*', zoneName: 'example.com' }] },
      })
      expect(error).toBeUndefined()
      expect(configs[0].main).toBe('index.js')
    })

    test('wranglerEnv is not passed with the built config, which has only the one environment', async () => {
      const { error, calls, configs } = await runApply({
        wranglerConfig: SOURCE_CONFIG,
        prepare: built({ ...BUILT, targetEnvironment: 'preview' }),
        config: {
          wranglerEnv: 'preview',
          routes: [{ pattern: 'api.example.com/*', zoneName: 'example.com' }],
        },
      })
      expect(error).toBeUndefined()
      expect(deployCall(calls)!.argv).not.toContain('--env')
      expect(configs[0].routes).toEqual([
        { pattern: 'api.example.com/*', zone_name: 'example.com' },
      ])
    })

    test('wranglerEnv still goes to wrangler when no config is generated', async () => {
      const { error, calls } = await runApply({
        wranglerConfig: SOURCE_CONFIG,
        prepare: built({ ...BUILT, targetEnvironment: 'preview' }),
        config: { wranglerEnv: 'preview', routes: ['api.example.com/*'] },
      })
      expect(error).toBeUndefined()
      const argv = deployCall(calls)!.argv
      expect(argv[argv.indexOf('--env') + 1]).toBe('preview')
    })

    test('a build for another environment is refused before wrangler runs', async () => {
      const { error, calls } = await runApply({
        wranglerConfig: SOURCE_CONFIG,
        prepare: built({ ...BUILT, targetEnvironment: 'production' }),
        config: {
          wranglerEnv: 'preview',
          routes: [{ pattern: 'api.example.com/*', zoneName: 'example.com' }],
        },
      })
      expect(error!.message).toContain('production')
      expect(error!.message).toContain('preview')
      expect(calls).toHaveLength(0)
    })

    test('a build made without CLOUDFLARE_ENV holds no environment, and a preview apply of it is refused', async () => {
      // No targetEnvironment: wrangler would take this config's name and routes
      // whatever --env says, deploying over the production worker.
      for (const routes of [
        [{ pattern: 'api.example.com/*', zoneName: 'example.com' }],
        ['a.example.com/*'],
      ]) {
        const { error, calls } = await runApply({
          wranglerConfig: SOURCE_CONFIG,
          prepare: built(),
          config: { wranglerEnv: 'preview', routes },
        })
        expect(error!.message).toContain('preview')
        expect(error!.message).toContain('no CLOUDFLARE_ENV')
        expect(calls).toHaveLength(0)
      }
    })

    test('a build for an environment is refused by an instance that names none', async () => {
      const { error, calls } = await runApply({
        wranglerConfig: SOURCE_CONFIG,
        prepare: built({ ...BUILT, targetEnvironment: 'preview' }),
        config: { routes: [{ pattern: 'api.example.com/*', zoneName: 'example.com' }] },
      })
      expect(error!.message).toContain('preview')
      expect(calls).toHaveLength(0)
    })

    test('a build made without CLOUDFLARE_ENV serves an instance that names none', async () => {
      const { error } = await runApply({
        wranglerConfig: SOURCE_CONFIG,
        prepare: built(),
        config: { routes: [{ pattern: 'api.example.com/*', zoneName: 'example.com' }] },
      })
      expect(error).toBeUndefined()
    })

    test('a build made without CLOUDFLARE_ENV does not serve wranglerEnv production: it holds the top-level config', async () => {
      const { error, calls } = await runApply({
        wranglerConfig: SOURCE_CONFIG,
        prepare: built(),
        config: {
          wranglerEnv: 'production',
          routes: [{ pattern: 'api.example.com/*', zoneName: 'example.com' }],
        },
      })
      expect(error!.message).toContain('"production"')
      expect(error!.message).toContain('CLOUDFLARE_ENV=production')
      expect(calls).toHaveLength(0)
    })

    test('an assets-only build: the copy is not written into the assets directory', async () => {
      const ASSETS_ONLY = {
        name: 'my-worker',
        compatibility_date: '2026-01-01',
        assets: { directory: '.' },
      }
      const { error, calls, configs, root } = await runApply({
        prepare: (r) => {
          const dir = path.join(r, 'dist', 'client')
          fs.mkdirSync(dir, { recursive: true })
          fs.writeFileSync(path.join(dir, 'wrangler.json'), JSON.stringify(ASSETS_ONLY))
          fs.writeFileSync(path.join(dir, 'index.html'), '<html></html>')
          fs.mkdirSync(path.join(r, '.wrangler', 'deploy'), { recursive: true })
          fs.writeFileSync(
            path.join(r, '.wrangler', 'deploy', 'config.json'),
            JSON.stringify({ configPath: '../../dist/client/wrangler.json' }),
          )
        },
        config: { routes: [{ pattern: 'api.example.com/*', zoneName: 'example.com' }] },
      })
      expect(error).toBeUndefined()
      const assetsDir = fs.realpathSync(path.join(root, 'dist', 'client'))
      const generated = configArg(calls)
      // Outside the assets directory, so wrangler uploads the same files as before.
      const rel = path.relative(assetsDir, fs.realpathSync(path.dirname(generated)))
      expect(rel.startsWith('..')).toBe(true)
      // The patched copy still points at the same assets.
      expect(
        fs.realpathSync(
          configs[0].assets ? (configs[0].assets as { directory: string }).directory : '',
        ),
      ).toBe(assetsDir)
      expect(configs[0].routes).toEqual([
        { pattern: 'api.example.com/*', zone_name: 'example.com' },
      ])
      // The assets directory holds what it held, and the copy is gone.
      expect(fs.readdirSync(assetsDir).toSorted()).toEqual(['index.html', 'wrangler.json'])
      expect(fs.existsSync(generated)).toBe(false)
    })

    test('a pointer to a config that is not there is refused, naming both', async () => {
      const { error, calls } = await runApply({
        wranglerConfig: SOURCE_CONFIG,
        prepare: (root) => {
          fs.mkdirSync(path.join(root, '.wrangler', 'deploy'), { recursive: true })
          fs.writeFileSync(
            path.join(root, '.wrangler', 'deploy', 'config.json'),
            JSON.stringify({ configPath: '../../dist/gone/wrangler.json' }),
          )
        },
        config: { routes: [{ pattern: 'api.example.com/*', zoneName: 'example.com' }] },
      })
      expect(error!.message).toContain('config.json')
      expect(error!.message).toContain('does not exist')
      expect(calls).toHaveLength(0)
    })
  })
})

/**
 * Teardown resolves its credential the same way `apply` does.
 *
 * It used to be twenty lines that could not: the engine handed `destroy` an
 * empty `imports`, so the `apiToken` reference was wrapped in a swallowed catch
 * and fell back to a `CLOUDFLARE_API_TOKEN` in secrets.yaml, a second copy at
 * rest of a credential `cloudflare-token` mints fresh and never persists. The
 * engine now applies the referenced instance on demand, so the reference is the
 * answer and the fallback is gone.
 */
describe('cloudflare destroy: the same credential rule as apply', () => {
  test('an apiToken reference is used, not secrets.yaml', async () => {
    const { error, calls } = await runDestroy({
      config: { apiToken: { from: 'deploy-token', output: 'tokenValue' } },
      imports: { 'deploy-token': { tokenValue: 'minted-tok' } },
      secrets: { CLOUDFLARE_API_TOKEN: 'stale-from-secrets' },
    })
    expect(error).toBeUndefined()
    expect(calls[0]?.argv[0]).toBe('delete')
    expect(calls[0]?.token).toBe('minted-tok')
  })

  test('an unresolvable apiToken reference fails by name; it no longer falls back', async () => {
    const { error, calls } = await runDestroy({
      config: { apiToken: { from: 'deploy-token', output: 'tokenValue' } },
      imports: {},
      secrets: { CLOUDFLARE_API_TOKEN: 'stale-from-secrets' },
    })
    expect(error?.message).toContain('deploy-token')
    expect(error?.message).toContain('apiToken')
    expect(calls).toHaveLength(0)
  })

  test('no apiToken config still reads secrets.yaml', async () => {
    const { error, calls } = await runDestroy({})
    expect(error).toBeUndefined()
    expect(calls[0]?.token).toBe('cf-token')
  })

  test('no apiToken config and no secret names the secret, and deletes nothing', async () => {
    const { error, calls } = await runDestroy({ bareSecrets: {} })
    expect(error?.message).toContain('CLOUDFLARE_API_TOKEN')
    expect(calls).toHaveLength(0)
  })
})

const refusal = (code: number, text: string) =>
  `A request to the Cloudflare API (/accounts/acct-1/workers/services/w) failed.\n\n  ${text} [code: ${code}]`

/**
 * What wrangler 4.110.0 to 4.123.0 print when the token cannot list KV
 * namespaces. The Worker is deleted FIRST; the listing that looks for a
 * leftover Workers Sites namespace then fails the command.
 */
const KV_AFTER_DELETE = [
  '⛅️ wrangler 4.110.0',
  '────────────────────',
  '',
  'Getting User settings...',
  "👋 You are logged in with an Account API Token, associated with the account owner@example.com's Account.",
  '',
  '\u001b[31m✘ \u001b[41;31m[\u001b[41;97mERROR\u001b[41;31m]\u001b[0m \u001b[1mA request to the Cloudflare API (/accounts/acct-1/storage/kv/namespaces) failed.\u001b[0m',
  '',
  '  Authentication error [code: 10000]',
  '',
  '',
  '🪵  Logs were written to "/home/runner/.config/.wrangler/logs/wrangler-x.log"',
].join('\n')

/**
 * Cloudflare's answers to "is there a Worker of this name", in turn (the last
 * one repeats); records what was asked.
 */
function worker(...answers: Array<[status: number, code?: number]>): string[] {
  const asked: string[] = []
  globalThis.fetch = (async (input: string | URL | Request) => {
    asked.push(new URL(input instanceof Request ? input.url : input.toString()).pathname)
    const [status, code] = answers[Math.min(asked.length, answers.length) - 1]!
    const ok = status < 300
    return new Response(
      JSON.stringify({
        success: ok,
        errors: ok ? [] : [{ code, message: `stub ${code}` }],
        result: ok ? {} : null,
      }),
      { status },
    )
  }) as typeof fetch
  return asked
}

describe('cloudflare destroy: a failed `wrangler delete` is checked against Cloudflare', () => {
  const realFetch = globalThis.fetch
  const realSleep = deleteLookup.sleep
  let waited: number[] = []
  beforeEach(() => {
    waited = []
    deleteLookup.sleep = async (ms) => void waited.push(ms)
  })
  afterEach(() => {
    globalThis.fetch = realFetch
    deleteLookup.sleep = realSleep
    delete process.env.STUB_DELETE_SAYS
  })

  async function destroy(opts: Parameters<typeof runDestroy>[0] = {}) {
    process.env.STUB_DELETE_SAYS = KV_AFTER_DELETE
    const lines: string[] = []
    const log = console.log
    console.log = (...args: unknown[]) => void lines.push(args.join(' '))
    try {
      const { error } = await runDestroy(opts)
      return { error, log: lines.join('\n') }
    } finally {
      console.log = log
    }
  }

  const SERVICES = '/client/v4/accounts/acct-1/workers/services/'

  test('a Worker Cloudflare no longer has is gone, and what wrangler said is printed', async () => {
    const asked = worker([404, 10090])
    const { error, log } = await destroy({ config: { workerName: 'app-pr-7' } })

    expect(error).toBeUndefined()
    expect(asked).toEqual([`${SERVICES}app-pr-7`])
    expect(log).toContain('Worker "app-pr-7" is gone')
    expect(log).toContain('storage/kv/namespaces')
  })

  test('a Worker Cloudflare still has is standing', async () => {
    worker([200])
    const { error } = await destroy({ config: { workerName: 'app-pr-7' } })

    expect(error?.message).toContain('Worker was not deleted: Cloudflare still has "app-pr-7"')
    expect((error as never)?.[Symbol.for('zbc.destroy.leftStanding')]).toBe(true)
  })

  test('it is asked again before a Worker is called standing', async () => {
    const asked = worker([200])
    const { error } = await destroy({ config: { workerName: 'app-pr-7' } })

    expect(error?.message).toContain('Cloudflare still has "app-pr-7"')
    expect(asked).toHaveLength(4)
    expect(waited).toEqual([1000, 2000, 4000])
  })

  test('a Worker gone by a later asking is gone', async () => {
    const asked = worker([200], [200], [404, 10090])
    const { error, log } = await destroy({ config: { workerName: 'app-pr-7' } })

    expect(error).toBeUndefined()
    expect(asked).toHaveLength(3)
    expect(waited).toEqual([1000, 2000])
    expect(log).toContain('Worker "app-pr-7" is gone')
  })

  test('a later asking that fails is a failed lookup', async () => {
    worker([200], [403, 10000])
    const { error } = await destroy({ config: { workerName: 'app-pr-7' } })

    expect(error?.message).toContain('asking Cloudflare whether "app-pr-7" exists failed')
    expect((error as never)?.[Symbol.for('zbc.destroy.leftStanding')]).toBe(true)
  })

  test('an answer that it is gone is not asked for twice', async () => {
    const asked = worker([404, 10090])
    await destroy({ config: { workerName: 'app-pr-7' } })

    expect(asked).toHaveLength(1)
    expect(waited).toEqual([])
  })

  test('a lookup that fails is standing, and says the lookup failed', async () => {
    worker([403, 10000])
    const { error } = await destroy({ config: { workerName: 'app-pr-7' } })

    expect(error?.message).toContain('asking Cloudflare whether "app-pr-7" exists failed')
    expect(error?.message).toContain('10000')
    expect((error as never)?.[Symbol.for('zbc.destroy.leftStanding')]).toBe(true)
  })

  test.each([
    ['wrangler.jsonc', '{ // c\n  "name": "app",\n}', undefined, 'app'],
    ['wrangler.jsonc', '{ "name": "app" }', 'preview', 'app-preview'],
    [
      'wrangler.json',
      '{ "name": "app", "env": { "preview": { "name": "pre" } } }',
      'preview',
      'pre',
    ],
    ['wrangler.toml', 'name = "app"\n[env.preview]\nvars = {}\n', 'preview', 'app-preview'],
  ])('with no workerName the name is read from %s', async (file, text, wranglerEnv, name) => {
    const asked = worker([404, 10007])
    const { error } = await destroy({ files: { [file]: text }, config: { wranglerEnv } })

    expect(error).toBeUndefined()
    expect(asked).toEqual([`${SERVICES}${name}`])
  })

  test('with no name to ask with, it is standing and nothing is asked', async () => {
    const asked = worker([404, 10090])
    const { error } = await destroy()

    expect(error?.message).toContain('no name for it could be read')
    expect(asked).toEqual([])
  })

  test('a warning from a delete that worked is passed on, and containers are named', async () => {
    process.env.STUB_DELETE_WARNS =
      '▲ [WARNING] Something outlives this Worker.\n\n  Remove it by hand.'
    const lines: string[] = []
    const log = console.log
    console.log = (...args: unknown[]) => void lines.push(args.join(' '))
    try {
      const { error } = await runDestroy({
        files: { 'wrangler.jsonc': '{ "name": "app", "containers": [{ "class_name": "C" }] }' },
      })
      expect(error).toBeUndefined()
    } finally {
      console.log = log
      delete process.env.STUB_DELETE_WARNS
    }
    const said = lines.join('\n')
    expect(said).toContain('Something outlives this Worker.')
    expect(said).toContain('Remove it by hand.')
    expect(said).toContain('wrangler containers delete')
  })
})

describe('cloudflare destroy: gone is not the same as not deleted', () => {
  afterEach(() => {
    delete process.env.STUB_DELETE_SAYS
  })

  test.each([
    [10007, 'This Worker does not exist on your account.'],
    [10090, 'workers.api.error.service_not_found'],
  ])('a Worker wrangler reports as absent (%d) is already gone', async (code, text) => {
    process.env.STUB_DELETE_SAYS = refusal(code, text)
    const { error, calls } = await runDestroy({})
    expect(calls[0]?.argv[0]).toBe('delete')
    expect(error).toBeUndefined()
  })

  test.each([
    ['a rejected token', refusal(10000, 'Authentication error')],
    ['a network failure', 'fetch failed: ECONNRESET'],
  ])('%s is a failed destroy, and says the Worker stands', async (_what, output) => {
    process.env.STUB_DELETE_SAYS = output
    const { error } = await runDestroy({})
    expect(error?.message).toContain('Worker was not deleted')
    expect(error?.message).toContain(output.split('\n')[0]!)
    expect((error as never)?.[Symbol.for('zbc.destroy.leftStanding')]).toBe(true)
  })
})

/**
 * Which script a secret lands on.
 *
 * wrangler's secret commands resolve their target through `getLegacyScriptName`
 * (`args.name && args.env ? `${args.name}-${args.env}` : args.name ?? config.name`),
 * so passing BOTH flags targets `<workerName>-<wranglerEnv>`, a script no
 * deploy ever created. `deploy` and `delete` do not go through that function and
 * honour `--name` on its own, which is why only the secret push was wrong.
 */
describe('cloudflare apply: a secret lands on the script that was deployed', () => {
  test('workerName + wranglerEnv → secret put targets --name alone', async () => {
    const { error, calls } = await runApply({
      config: {
        workerName: 'acme-widgets',
        wranglerEnv: 'production',
        workerSecrets: ['GCAL_TOKEN'],
      },
      secrets: { GCAL_TOKEN: 'g-tok' },
      stubEnv: OLD_WRANGLER,
    })
    expect(error).toBeUndefined()
    const secret = secretCalls(calls)[0]
    // Both flags together would target `acme-widgets-production`.
    expect(secret.argv).toEqual(['secret', 'put', 'GCAL_TOKEN', '--name', 'acme-widgets'])
    // The deploy call is unchanged: `deploy` honours --name alongside --env.
    expect(deployCall(calls)!.argv).toContain('--env')
    expect(deployCall(calls)!.argv).toContain('--name')
  })

  // Regression guard rather than fix coverage: with no workerName the argv is
  // what it always was. It is here because the fix reorders the two branches,
  // and this is the branch that must keep working.
  test('wranglerEnv alone still selects the named environment', async () => {
    const { error, calls } = await runApply({
      config: { wranglerEnv: 'preview', workerSecrets: ['MY_SECRET'] },
      secrets: { MY_SECRET: 's3cr3t' },
      stubEnv: OLD_WRANGLER,
    })
    expect(error).toBeUndefined()
    expect(secretCalls(calls)[0].argv).toEqual(['secret', 'put', 'MY_SECRET', '--env', 'preview'])
  })
})

/**
 * The success-theater guard the deploy path already had, on the secret push.
 *
 * `wrangler secret put` exits 0 even when the script it targeted does not
 * exist (it creates a draft worker and reports success), so the exit code
 * alone says nothing about where the secret landed.
 */
describe('cloudflare apply: a silent secret push is a failed apply', () => {
  test('secret put exits 0 with no confirmation → apply throws, naming the secret', async () => {
    const { error } = await runApply({
      config: { workerSecrets: ['MY_SECRET'] },
      secrets: { MY_SECRET: 's3cr3t' },
      stubEnv: { ...OLD_WRANGLER, STUB_SECRET_SILENT: '1' },
    })
    expect(error).toBeDefined()
    expect(error!.message).toContain('MY_SECRET')
  })

  test('secret put reporting a different worker than the deploy → apply throws, naming both', async () => {
    const { error } = await runApply({
      config: { workerName: 'acme-widgets', workerSecrets: ['GCAL_TOKEN'] },
      secrets: { GCAL_TOKEN: 'g-tok' },
      // The deploy created `acme-widgets`; wrangler reports it wrote the
      // secret to the name the OLD both-flags call would have produced. The
      // module cannot generate this any more, so the stub forces it; the guard
      // is what stands between a future regression and another silent apply.
      stubEnv: { ...OLD_WRANGLER, STUB_SECRET_WORKER: 'acme-widgets-production' },
    })
    expect(error).toBeDefined()
    // Names the script it wrote to, the script the deploy created, and the key.
    expect(error!.message).toContain('"acme-widgets-production"')
    expect(error!.message).toContain('"acme-widgets"')
    expect(error!.message).toContain('GCAL_TOKEN')
  })
})

/**
 * zbc#23: a secret new in this apply reaches the containers this apply rolls.
 *
 * The deploy with `--containers-rollout immediate` restarts the containers on
 * the version it creates. A `secret put` after it makes a later version those
 * containers never saw, so the secret arrived only with the next apply. The
 * secrets now ride on the deploy that rolls them.
 */
describe('cloudflare apply: secrets ride on the deploy that rolls the containers', () => {
  test('an immediate rollout and the secrets are one deploy call, with no push after it', async () => {
    const { error, calls, secretsFiles } = await runApply({
      config: {
        immediateContainerRollout: true,
        workerSecrets: ['RUNNER_TOKEN', { name: 'DB_TOKEN', from: 'main-db', output: 'authToken' }],
      },
      secrets: { RUNNER_TOKEN: 'r-tok' },
      imports: { 'main-db': { authToken: 'tok-123' } },
    })
    expect(error).toBeUndefined()
    const deploy = deployCall(calls)!
    expect(deploy.argv.join(' ')).toContain('--containers-rollout immediate')
    expect(deploy.argv).toContain('--secrets-file')
    expect(secretsFiles).toEqual([{ RUNNER_TOKEN: 'r-tok', DB_TOKEN: 'tok-123' }])
    expect(secretCalls(calls)).toHaveLength(0)
  })

  test('with no secrets, wrangler is not asked whether it takes them', async () => {
    const { error, calls } = await runApply({ config: { immediateContainerRollout: true } })
    expect(error).toBeUndefined()
    expect(calls.map((c) => c.argv.join(' '))).toEqual(['deploy --containers-rollout immediate'])
  })

  test('an older wrangler still gets every secret, after the deploy, and the apply says why', async () => {
    const lines: string[] = []
    const log = console.log
    console.log = (...args: unknown[]) => lines.push(args.join(' '))
    try {
      const { error, calls } = await runApply({
        config: { immediateContainerRollout: true, workerSecrets: ['RUNNER_TOKEN'] },
        secrets: { RUNNER_TOKEN: 'r-tok' },
        stubEnv: OLD_WRANGLER,
      })
      expect(error).toBeUndefined()
      expect(deployCall(calls)!.argv).not.toContain('--secrets-file')
      expect(secretCalls(calls).map((c) => c.stdin)).toEqual(['r-tok'])
    } finally {
      console.log = log
    }
    expect(lines.join('\n')).toContain('no `deploy --secrets-file`')
  })
})

/** Everything written to the console while `body` runs. */
async function consoleOutput(body: () => Promise<void>): Promise<string> {
  const lines: string[] = []
  const saved = { log: console.log, error: console.error, warn: console.warn }
  const take = (...args: unknown[]) => void lines.push(args.map(String).join(' '))
  console.log = take
  console.error = take
  console.warn = take
  try {
    await body()
  } finally {
    Object.assign(console, saved)
  }
  return lines.join('\n')
}

/**
 * The secrets file holds every secret in clear for the length of a deploy, so
 * it must be gone on every way out: success (above), a failed deploy, and a
 * signal (GitHub sends SIGTERM when a job is cancelled, and a self-hosted
 * runner's temp folder persists). And the value reaches nothing a person or a
 * log reads: not the console, not the error a failed deploy throws.
 */
describe('cloudflare apply: the secrets file does not outlive the deploy', () => {
  const VALUE = 'invented-secret-value-91827'

  /** Run `body` with the temp folder pointed at an empty one; returns what was left in it. */
  async function leftover(body: () => Promise<void>): Promise<string[]> {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-tmp-'))
    createdRoots.push(tmp)
    const before = process.env.TMPDIR
    process.env.TMPDIR = tmp
    try {
      await body()
    } finally {
      if (before === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = before
    }
    return fs.readdirSync(tmp).filter((f) => f.startsWith('zbc-secrets-'))
  }

  test('a failed deploy leaves nothing on disk and its error and the console never carry the value', async () => {
    let error: Error | undefined
    let log = ''
    let calls: WranglerCall[] = []
    let said = ''
    const left = await leftover(async () => {
      said = await consoleOutput(async () => {
        ;({ error, log, calls } = await runApply({
          config: { workerSecrets: ['MY_SECRET'] },
          secrets: { MY_SECRET: VALUE },
          stubEnv: { STUB_DEPLOY_FAIL: '1' },
        }))
      })
    })
    expect(error).toBeDefined()
    expect(error!.message).toContain('the upload was rejected')
    expect(error!.message).not.toContain(VALUE)
    expect(said).not.toContain(VALUE)
    expect(said).toContain('MY_SECRET') // the name is announced, never the value
    // The deploy did read the file (so this is the failure path, not a skip).
    expect(log).toContain(VALUE)
    expect(fs.existsSync(secretsFileArg(calls)!)).toBe(false)
    expect(left).toEqual([])
  })

  test('a successful deploy keeps the value out of the console too', async () => {
    let said = ''
    const left = await leftover(async () => {
      said = await consoleOutput(async () => {
        const { error } = await runApply({
          config: { workerSecrets: ['MY_SECRET'] },
          secrets: { MY_SECRET: VALUE },
        })
        expect(error).toBeUndefined()
      })
    })
    expect(said).not.toContain(VALUE)
    expect(left).toEqual([])
  })

  for (const signal of ['SIGTERM', 'SIGHUP'] as const) {
    test(`${signal} while the deploy runs removes the file at once, stops wrangler and fails the apply`, async () => {
      const handlersBefore = process.listenerCount(signal)
      let error: Error | undefined
      let calls: WranglerCall[] = []
      let log = ''
      let existedWhenSignalled = false
      let secretsPath: string | undefined
      const left = await leftover(async () => {
        ;({ error, calls, log } = await runApply({
          config: { workerSecrets: ['MY_SECRET'] },
          secrets: { MY_SECRET: VALUE },
          stubEnv: { STUB_DEPLOY_SLEEP: '1' },
          during: async ({ logPath }) => {
            const started = `${logPath}.started`
            for (let i = 0; i < 400 && !fs.existsSync(started); i++) {
              await new Promise((r) => setTimeout(r, 25))
            }
            // The deploy is running and holds the file: now the signal.
            const dirs = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('zbc-secrets-'))
            existedWhenSignalled = dirs.length === 1
            secretsPath = dirs[0]
            process.emit(signal)
          },
        }))
      })
      expect(existedWhenSignalled).toBe(true)
      expect(secretsPath).toBeDefined()
      expect(error).toBeDefined()
      expect(error!.message).toContain(signal)
      expect(error!.message).not.toContain(VALUE)
      expect(log).toContain(VALUE)
      expect(fs.existsSync(secretsFileArg(calls)!)).toBe(false)
      expect(left).toEqual([])
      // The handlers it added are gone again: a later signal takes the default.
      expect(process.listenerCount(signal)).toBe(handlersBefore)
    })
  }

  test('a failure after the folder is made (here, a value JSON cannot hold) leaves no folder behind', async () => {
    let error: Error | undefined
    const left = await leftover(async () => {
      ;({ error } = await runApply({
        config: { workerSecrets: ['MY_SECRET'] },
        // Not a string: serialising it throws after mkdtemp, before the write.
        secrets: { MY_SECRET: 10n as unknown as string },
      }))
    })
    expect(error).toBeDefined()
    expect(left).toEqual([])
  })
})

/**
 * Bindings: an imported instance's output reaching the file wrangler reads.
 *
 * `workerSecrets`/`workerVars` carry an output into the worker's ENV; neither
 * can reach a BINDING, because a binding is a field in the wrangler config and
 * wrangler has no CLI flag for it. Four consumers wrote a `d1` module and every
 * one still hardcoded `database_id` in `wrangler.jsonc` for exactly that reason.
 *
 * These assert on the config file the stub was actually handed: the generated
 * copy is deleted the moment deploy returns, so the log is the only outside
 * view of it.
 */
describe('cloudflare apply: bindings resolve into the wrangler config', () => {
  const D1_CONFIG = `{
  // A package's own wrangler config declares the binding; the id is not its business.
  "name": "my-worker",
  "d1_databases": [{ "binding": "DB", "database_name": "app", "database_id": "PLACEHOLDER" }],
}`

  test('{ type, binding, field, from, output } sets the field from the import', async () => {
    const { error, calls, configs } = await runApply({
      wranglerConfig: D1_CONFIG,
      config: {
        bindings: [
          {
            type: 'd1_databases',
            binding: 'DB',
            field: 'database_id',
            from: 'app-db',
            output: 'databaseId',
          },
        ],
      },
      imports: { 'app-db': { databaseId: 'ffb0c2f6-1e2a-4c1e-9a4a-6f0a2c8d1111' } },
    })
    expect(error).toBeUndefined()
    expect(configs).toHaveLength(1)
    const d1 = configs[0].d1_databases as Array<Record<string, string>>
    expect(d1[0].database_id).toBe('ffb0c2f6-1e2a-4c1e-9a4a-6f0a2c8d1111')
    // Everything else about the package's config survives the round-trip.
    expect(d1[0].database_name).toBe('app')
    expect(configs[0].name).toBe('my-worker')
    // The deploy read the generated copy, and it is gone afterwards.
    const deploy = deployCall(calls)!
    const cfgPath = deploy.argv[deploy.argv.indexOf('--config') + 1]
    expect(cfgPath).toBeDefined()
    expect(fs.existsSync(cfgPath)).toBe(false)
  })

  test('a literal value needs no import, and a dotted type reaches a nested array', async () => {
    const { error, configs } = await runApply({
      wranglerConfig: `{
  "name": "my-worker",
  "queues": { "producers": [{ "binding": "JOBS", "queue": "PLACEHOLDER" }] },
}`,
      config: {
        bindings: [
          {
            type: 'queues.producers',
            binding: 'JOBS',
            field: 'queue',
            value: 'zbc-jobs-preview-pr-42',
          },
        ],
      },
    })
    expect(error).toBeUndefined()
    const producers = (configs[0].queues as { producers: Array<Record<string, string>> }).producers
    expect(producers[0].queue).toBe('zbc-jobs-preview-pr-42')
  })

  test('a binding the package does not declare fails before wrangler runs', async () => {
    const { error, calls } = await runApply({
      wranglerConfig: `{ "name": "my-worker", "d1_databases": [{ "binding": "DB" }] }`,
      config: {
        bindings: [{ type: 'd1_databases', binding: 'TYPO', field: 'database_id', value: 'db-1' }],
      },
    })
    expect(error).toBeDefined()
    expect(error!.message).toContain('TYPO')
    expect(error!.message).toContain('d1_databases')
    expect(calls).toHaveLength(0)
  })

  test('an unresolvable reference fails before wrangler runs, naming the instance', async () => {
    const { error, calls } = await runApply({
      wranglerConfig: `{ "name": "my-worker", "d1_databases": [{ "binding": "DB" }] }`,
      config: {
        bindings: [
          {
            type: 'd1_databases',
            binding: 'DB',
            field: 'database_id',
            from: 'ghost',
            output: 'databaseId',
          },
        ],
      },
      imports: {},
    })
    expect(error).toBeDefined()
    expect(error!.message).toContain('ghost')
    expect(error!.message).toContain('d1_databases')
    expect(calls).toHaveLength(0)
  })

  test('r2Bindings still patches r2_buckets[].bucket_name (same code path)', async () => {
    const { error, configs } = await runApply({
      wranglerConfig: `{
  // comments and trailing commas survive being read, not being written
  "name": "my-worker",
  "r2_buckets": [{ "binding": "RAW", "bucket_name": "PLACEHOLDER" },],
}`,
      config: { r2Bindings: [{ binding: 'RAW', from: 'inbox-raw', output: 'bucketName' }] },
      imports: { 'inbox-raw': { bucketName: 'zbc-inbox-raw' } },
    })
    expect(error).toBeUndefined()
    const buckets = configs[0].r2_buckets as Array<Record<string, string>>
    expect(buckets[0].bucket_name).toBe('zbc-inbox-raw')
  })

  test('an array that keys on `name` (durable_objects) is matched by name', async () => {
    const { error, configs } = await runApply({
      wranglerConfig: `{
  "name": "my-worker",
  "durable_objects": { "bindings": [{ "name": "ROOM", "class_name": "Room" }] },
}`,
      config: {
        bindings: [
          {
            type: 'durable_objects.bindings',
            binding: 'ROOM',
            field: 'script_name',
            value: 'zbc-rooms',
          },
        ],
      },
    })
    expect(error).toBeUndefined()
    const dos = (configs[0].durable_objects as { bindings: Array<Record<string, string>> }).bindings
    expect(dos[0].script_name).toBe('zbc-rooms')
    expect(dos[0].class_name).toBe('Room')
  })

  /**
   * Wrangler's binding keys are NOT inheritable: `d1_databases`, `r2_buckets`,
   * `kv_namespaces`, `queues` and friends declared at the top level are not
   * merged into `env.<name>`. Patching the top-level entry and deploying with
   * `--env` would therefore ship a worker with no such binding at all
   * (wrangler only warns) while this module printed the binding as wired.
   */
  test('with wranglerEnv, a binding declared only at the top level is an error', async () => {
    const { error, calls } = await runApply({
      wranglerConfig: `{
  "name": "my-worker",
  "d1_databases": [{ "binding": "DB", "database_id": "PLACEHOLDER" }],
  "env": { "preview": {} },
}`,
      config: {
        wranglerEnv: 'preview',
        bindings: [
          { type: 'd1_databases', binding: 'DB', field: 'database_id', value: 'preview-db-id' },
        ],
      },
    })
    expect(error).toBeDefined()
    expect(error!.message).toContain('DB')
    expect(error!.message).toContain('d1_databases')
    expect(error!.message).toContain('preview')
    expect(calls).toHaveLength(0)
  })

  test('an unmatched r2Bindings entry names r2Bindings, not the key it came from', async () => {
    const { error, calls } = await runApply({
      wranglerConfig: `{ "name": "my-worker", "r2_buckets": [{ "binding": "RAW_BUCKET" }] }`,
      config: { r2Bindings: [{ binding: 'RAW', bucketName: 'zbc-inbox-raw' }] },
    })
    expect(error).toBeDefined()
    expect(error!.message).toContain('r2Bindings')
    expect(error!.message).toContain('RAW')
    expect(calls).toHaveLength(0)
  })

  test('with wranglerEnv, a binding declared only in that env block is patched', async () => {
    const { error, configs } = await runApply({
      wranglerConfig: `{
  "name": "my-worker",
  "env": { "preview": { "d1_databases": [{ "binding": "DB", "database_id": "PLACEHOLDER" }] } },
}`,
      config: {
        wranglerEnv: 'preview',
        bindings: [
          { type: 'd1_databases', binding: 'DB', field: 'database_id', value: 'preview-db-id' },
        ],
      },
    })
    expect(error).toBeUndefined()
    const env = configs[0].env as { preview: { d1_databases: Array<Record<string, string>> } }
    expect(env.preview.d1_databases[0].database_id).toBe('preview-db-id')
  })
})

/**
 * `deployIdVar`: the var that makes an image-only deploy visible.
 *
 * GITHUB_SHA is cleared for the whole block and restored afterwards: this suite
 * runs in GitHub Actions too, where it is set, and two of these tests are about
 * what happens when it is NOT.
 */
describe('cloudflare apply: deployIdVar names the deploy', () => {
  const realSha = process.env.GITHUB_SHA
  beforeEach(() => {
    delete process.env.GITHUB_SHA
  })
  afterEach(() => {
    if (realSha === undefined) delete process.env.GITHUB_SHA
    else process.env.GITHUB_SHA = realSha
  })

  test('GITHUB_SHA reaches the deploy as --var under the configured name', async () => {
    const { error, calls } = await runApply({
      config: { deployIdVar: 'WALGIT_BUILD_ID' },
      stubEnv: { GITHUB_SHA: '0123456789abcdef0123456789abcdef01234567' },
    })

    expect(error).toBeUndefined()
    expect(deployCall(calls)?.argv).toContain(
      'WALGIT_BUILD_ID:0123456789abcdef0123456789abcdef01234567',
    )
  })

  test('unset, nothing is injected: an existing instance deploys exactly as before', async () => {
    const { error, calls } = await runApply({
      config: { workerVars: [{ name: 'WALGIT_PUBLIC', value: '1' }] },
      stubEnv: { GITHUB_SHA: '0123456789abcdef0123456789abcdef01234567' },
    })

    expect(error).toBeUndefined()
    expect(deployCall(calls)?.argv.filter((a) => a === '--var')).toHaveLength(1)
    expect(deployCall(calls)?.argv).toContain('WALGIT_PUBLIC:1')
  })

  test('it rides alongside the declared vars rather than replacing them', async () => {
    const { error, calls } = await runApply({
      config: {
        deployIdVar: 'WALGIT_BUILD_ID',
        workerVars: [{ name: 'WALGIT_PUBLIC', value: '1' }],
      },
      stubEnv: { GITHUB_SHA: 'abc123' },
    })

    expect(error).toBeUndefined()
    expect(deployCall(calls)?.argv).toContain('WALGIT_PUBLIC:1')
    expect(deployCall(calls)?.argv).toContain('WALGIT_BUILD_ID:abc123')
  })

  test('a declared var of the same name wins, and is not deployed twice', async () => {
    // Two `--var` flags with one name is a value the deploy picks between, so
    // the instance's own entry is the one that ships.
    const { error, calls } = await runApply({
      config: {
        deployIdVar: 'WALGIT_BUILD_ID',
        workerVars: [{ name: 'WALGIT_BUILD_ID', value: 'pinned-by-the-instance' }],
      },
      stubEnv: { GITHUB_SHA: 'abc123' },
    })

    expect(error).toBeUndefined()
    expect(deployCall(calls)?.argv).toContain('WALGIT_BUILD_ID:pinned-by-the-instance')
    expect(deployCall(calls)?.argv).not.toContain('WALGIT_BUILD_ID:abc123')
  })

  /**
   * A one-commit repository whose only tracked file is a `.gitignore` ignoring
   * everything else, so the stub binary and the call log the harness drops in
   * beside it do not read as a dirty tree.
   */
  const gitInit = (repo: string) => {
    fs.writeFileSync(path.join(repo, '.gitignore'), '*\n')
    execSync('git init -q && git add -f .gitignore && git commit -q -m first', {
      cwd: repo,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@t',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@t',
      },
      shell: '/bin/sh',
    })
  }

  test('outside CI the deployed commit comes from git', async () => {
    // The local path: no GITHUB_SHA, and `git rev-parse HEAD` in the project
    // root answers. The expected value comes from git itself rather than being
    // recomputed the way the module computes it.
    const { error, calls, root } = await runApply({
      config: { deployIdVar: 'WALGIT_BUILD_ID' },
      prepare: gitInit,
    })
    const head = execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8' }).trim()

    expect(error).toBeUndefined()
    expect(deployCall(calls)?.argv).toContain(`WALGIT_BUILD_ID:${head}`)
  })

  test('a working tree with changes deploys a distinct id, not the bare commit', async () => {
    // A local apply builds the image from the WORKING TREE, so a dirty tree is
    // a different image under the same commit. Reusing the bare sha there would
    // be the exact bug this key exists to close.
    const { error, calls, root } = await runApply({
      config: { deployIdVar: 'WALGIT_BUILD_ID' },
      prepare: (repo) => {
        gitInit(repo)
        // A modification to the one TRACKED file, so the tree is dirty by
        // git's own account and not merely cluttered.
        fs.appendFileSync(path.join(repo, '.gitignore'), '# edited\n')
      },
    })
    const head = execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8' }).trim()

    expect(error).toBeUndefined()
    const injected = deployCall(calls)?.argv.find((a) => a.startsWith('WALGIT_BUILD_ID:'))
    expect(injected).toStartWith(`WALGIT_BUILD_ID:${head}-dirty-`)
  })

  test('no CI sha and no git repository fails before wrangler runs', async () => {
    // Fail fast, like every other unresolvable reference here: a deploy that
    // silently omitted the var would leave the old container serving, which is
    // the failure nobody notices.
    const { error, calls } = await runApply({ config: { deployIdVar: 'WALGIT_BUILD_ID' } })

    expect(error?.message).toContain('deployIdVar')
    expect(error?.message).toContain('WALGIT_BUILD_ID')
    expect(error?.message).toContain('GITHUB_SHA')
    expect(calls).toHaveLength(0)
  })
})

/**
 * `deployCheck`: the apply reads back what the Worker serves.
 *
 * Seven consumers each wrote this after `zbc apply`: poll a path until it names
 * the commit just deployed. wrangler exiting 0 says the upload was accepted; it
 * does not say which version answers, and the first answer after a deploy is
 * often the old one.
 */
describe('cloudflare apply: deployCheck reads the deploy id back', () => {
  const SHA = '0123456789abcdef0123456789abcdef01234567'
  const realSha = process.env.GITHUB_SHA
  const realFetch = globalThis.fetch
  beforeEach(() => {
    delete process.env.GITHUB_SHA
  })
  afterEach(() => {
    globalThis.fetch = realFetch
    if (realSha === undefined) delete process.env.GITHUB_SHA
    else process.env.GITHUB_SHA = realSha
  })

  /** A Worker that answers each poll with the next body, repeating the last. */
  function serve(bodies: Array<string | [string, number]>) {
    const seen: Array<{ url: string; headers: Record<string, string> }> = []
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const next = bodies[Math.min(seen.length, bodies.length - 1)]!
      seen.push({
        url: typeof input === 'string' ? input : input.toString(),
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
      })
      const [body, status] = typeof next === 'string' ? [next, 200] : next
      return new Response(body, { status })
    }) as typeof fetch
    return seen
  }
  const check = (over: Record<string, unknown> = {}) => ({
    deployIdVar: 'BUILD_ID',
    deployCheck: { path: '/api/health', origin: 'https://app.example', intervalMs: 1, ...over },
  })
  const stubEnv = { GITHUB_SHA: SHA }

  test('the apply waits past the old version and returns once the new one answers', async () => {
    const seen = serve(['{"build":"old"}', ['bad gateway', 502], `{"build":"${SHA}"}`])
    const { error, result } = await runApply({ config: check(), stubEnv })

    expect(error).toBeUndefined()
    expect(seen.map((s) => s.url)).toEqual(Array(4).fill('https://app.example/api/health'))
    expect((result as { deployId?: string }).deployId).toBe(SHA)
  })

  test('one matching answer between old ones is not enough: the edge serves both for a while', async () => {
    const seen = serve([SHA, 'old', SHA, SHA])
    const { error } = await runApply({ config: check(), stubEnv })

    expect(error).toBeUndefined()
    expect(seen).toHaveLength(4)
  })

  test('a Worker that never names the deploy fails the apply, saying what it answered', async () => {
    serve(['{"build":"old"}'])
    const { error } = await runApply({ config: check({ timeoutMs: 30 }), stubEnv })

    expect(error?.message).toContain('https://app.example/api/health')
    expect(error?.message).toContain(SHA)
    expect(error?.message).toContain('{"build":"old"}')
  })

  test('with no origin given, the URL wrangler printed is the one polled', async () => {
    const seen = serve([SHA])
    const { error, result } = await runApply({
      config: { deployIdVar: 'BUILD_ID', deployCheck: { path: '/health', intervalMs: 1 } },
      stubEnv,
    })

    expect(error).toBeUndefined()
    expect(result?.deployUrl).toMatch(/^https:/)
    expect(seen[0]?.url).toBe(`${result?.deployUrl.replace(/\/$/, '')}/health`)
  })

  test('a header can carry a secret, for a path behind a token', async () => {
    const seen = serve([SHA])
    const { error } = await runApply({
      config: check({ headers: { authorization: { secret: 'HEALTH_TOKEN' }, 'x-probe': 'zbc' } }),
      secrets: { HEALTH_TOKEN: 'Bearer s3cret' },
      stubEnv,
    })

    expect(error).toBeUndefined()
    expect(seen[0]?.headers.authorization).toBe('Bearer s3cret')
    expect(seen[0]?.headers['x-probe']).toBe('zbc')
  })

  test('the id an instance pinned in workerVars is the one expected', async () => {
    const seen = serve(['v9.9.9'])
    const { error, result } = await runApply({
      config: { ...check(), workerVars: [{ name: 'BUILD_ID', value: 'v9.9.9' }] },
      stubEnv,
    })

    expect(error).toBeUndefined()
    expect(seen.length).toBeGreaterThan(0)
    expect((result as { deployId?: string }).deployId).toBe('v9.9.9')
  })

  test('without deployIdVar there is nothing to look for: refused before wrangler runs', async () => {
    serve([SHA])
    const { error, calls } = await runApply({
      config: { deployCheck: { path: '/api/health', origin: 'https://app.example' } },
      stubEnv,
    })

    expect(error?.message).toContain('deployIdVar')
    expect(calls).toHaveLength(0)
  })

  test('unset, the apply fetches nothing', async () => {
    const seen = serve([SHA])
    const { error } = await runApply({ config: { deployIdVar: 'BUILD_ID' }, stubEnv })

    expect(error).toBeUndefined()
    expect(seen).toHaveLength(0)
  })
})

describe('pruneCustomDomains', () => {
  const wranglerConfig = {
    routes: [
      { pattern: 'app.example.com', custom_domain: true },
      { pattern: 'example.com/api/*', zone_name: 'example.com' },
    ],
    env: { preview: { routes: [{ pattern: 'preview.example.com', custom_domain: true }] } },
  }

  test('declared domains are the custom_domain routes, with the named environment added', () => {
    expect(declaredCustomDomains(wranglerConfig)).toEqual(['app.example.com'])
    expect(declaredCustomDomains(wranglerConfig, 'preview')).toEqual([
      'app.example.com',
      'preview.example.com',
    ])
    expect(declaredCustomDomains({})).toEqual([])
  })

  test("only this worker's domains the config no longer names are stale", () => {
    const live = [
      { id: '1', hostname: 'App.Example.com', service: 'web' },
      { id: '2', hostname: 'old.example.com', service: 'web' },
      { id: '3', hostname: 'other.example.com', service: 'another-worker' },
    ]
    expect(undeclaredCustomDomains(['app.example.com'], live, 'web')).toEqual([live[1]])
  })

  test('it is off unless asked for', () => {
    const parsed = cloudflareModule.configSchema.parse({ workdir: 'apps/web', accountId: 'acct' })
    expect(parsed.pruneCustomDomains).toBe(false)
  })
})
