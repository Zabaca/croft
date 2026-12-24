import * as path from 'node:path'
import * as fs from 'node:fs'
import * as os from 'node:os'
import { execSync, spawn, spawnSync } from 'node:child_process'
import { z } from 'zod'
import { defineModule } from '../../src/define-module'
import type { ApplyContext, PlanStep } from '../../src/types'

/**
 * cloudflare: deploys a Cloudflare Worker (optionally with static assets, a
 * Durable Object, and a Container) via `wrangler deploy`.
 *
 * This is a THIN orchestrator, the same shape as the turso module: `apply` runs
 * on the operator machine, reads CF creds through `ctx.secret`, runs an optional
 * local build, then shells `wrangler deploy` in the package's own directory. The
 * Worker TOPOLOGY (name, assets binding, durable_objects, containers,
 * migrations) lives in that package's `wrangler.jsonc`: wrangler is the source
 * of truth for it, not this module. That keeps the module reusable for both
 * plain assets Workers (e.g. a static Astro/Next site) and container-backed
 * payloads (e.g. a DO-bound NATS server).
 *
 * Auth is non-interactive: wrangler reads `CLOUDFLARE_API_TOKEN` +
 * `CLOUDFLARE_ACCOUNT_ID` from the environment, so no `wrangler login` is
 * needed. Worker secrets (e.g. CLAUDE_CODE_OAUTH_TOKEN) are pushed via
 * `wrangler secret put`, piped through stdin so no secret value is ever
 * interpolated into a command string.
 *
 * NOTE on containers (Phase B): `wrangler deploy` builds the container image
 * with Docker, so Docker must be running locally at apply time, and the account
 * must be on a Workers Paid plan with Containers enabled. A plain assets Worker
 * (Phase A) has neither requirement.
 *
 * Two config knobs shape WHICH worker a given apply targets:
 *   - `wranglerEnv` selects a named `env.<name>` block in the package's
 *     wrangler.jsonc (`--env`), so one package can ship distinct workers per zbc
 *     environment from a single config file.
 *   - `workerName` renames the deployed worker (`--name`), which is what powers
 *     per-PR preview workers (`zbc-<app>-pr-<N>`). The `*.workers.dev` deploy-URL
 *     regex still matches a renamed worker's URL.
 * Setting both is legal and targets the `--name` worker: `deploy` and `delete`
 * honour `--name` on its own, and the secret push passes `--name` ALONE for the
 * same target: wrangler's secret commands would otherwise concatenate the two
 * into a `<workerName>-<wranglerEnv>` script nothing deployed (see step 4).
 *
 * IMPORT SYNC: `workerSecrets` and `workerVars` entries can be either a plain
 * name (resolved from this environment's secrets.yaml, exactly as before) or a
 * `{ name, from, output }` reference into an imported instance's outputs
 * (`ctx.output({ from, output }, field)`, resolved by the engine from that
 * instance's validated outputs). Secrets are pushed via `wrangler secret put`, piped
 * through stdin; vars are passed as `wrangler deploy --var KEY:VALUE`. The two
 * are deliberately separate fields (a var is visible in `wrangler.jsonc`/the
 * dashboard, a secret is not), so an imported value's exposure is an explicit
 * per-entry choice, never inferred. Referencing an instance not listed in this
 * instance's `imports`, or an output key that instance doesn't emit, is a hard
 * error naming both.
 */

/** The config file bindings and zoned routes are patched into, or undefined. */
const patchableConfigOf = (workdir: string): string | undefined =>
  ['wrangler.jsonc', 'wrangler.json']
    .map((file) => path.join(workdir, file))
    .find((file) => fs.existsSync(file))

const needsPatchableConfig = (workdir: string): string =>
  `bindings, a \`routes\` entry that names its zone and pruneCustomDomains require a wrangler.jsonc/wrangler.json in ${workdir} (wrangler.toml is not supported)`

const DEPLOY_CHECK_WITHOUT_ID =
  'deployCheck is set but deployIdVar is not: the check looks for the deploy id in what the Worker answers, ' +
  'and without deployIdVar no id is put in the Worker. Set deployIdVar to the var the Worker reports.'

function readWranglerJson(file: string): Record<string, unknown> {
  return JSON.parse(
    stripTrailingCommas(stripJsoncComments(fs.readFileSync(file, 'utf8'))),
  ) as Record<string, unknown>
}

/** Resolve the wrangler binary: prefer the package-local one, else `bunx`. */
function resolveWrangler(workdir: string): { cmd: string; pre: string[] } {
  const local = path.join(workdir, 'node_modules', '.bin', 'wrangler')
  if (fs.existsSync(local)) return { cmd: local, pre: [] }
  // Fall back to bunx on the NODE runtime. Never pass --bun: wrangler under
  // the bun runtime exits 0 after uploading the version but silently skips the
  // deploy/trigger step (2026-07-12 incident in one project: three green
  // applies, zero code deployed).
  return { cmd: 'bunx', pre: ['wrangler'] }
}

/** Run wrangler in `workdir` with CF creds in the env; return captured stdout. */
function wrangler(workdir: string, args: string[], env: NodeJS.ProcessEnv, input?: string): string {
  const { cmd, pre } = resolveWrangler(workdir)
  // spawnSync (not execFileSync) so BOTH streams are captured on success too:
  // wrangler splits its human output across stdout/stderr, and parsing only
  // stdout is how the 2026-07-12 silent-no-deploy went unnoticed.
  const res = spawnSync(cmd, [...pre, ...args], {
    cwd: workdir,
    env,
    input,
    maxBuffer: 64 * 1024 * 1024,
  })
  const combined = `${res.stdout?.toString() ?? ''}\n${res.stderr?.toString() ?? ''}`
  if (res.status !== 0 || res.error) throw wranglerFailure(args, res.status, combined, res.error)
  return combined
}

function wranglerFailure(
  args: string[],
  status: number | null,
  combined: string,
  error?: Error,
): Error {
  return new Error(
    `wrangler ${args.join(' ')} failed (exit ${status}):\n${combined.trim() || error?.message}`,
  )
}

const INTERRUPT_SIGNALS: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP']

/**
 * `wrangler()` for a run that holds a file which must not outlive it (the
 * deploy's secrets file). `spawnSync` blocks the event loop, so a signal
 * (GitHub sends SIGTERM to a cancelled job; a self-hosted runner's temp
 * folder persists) would not reach a JS handler until wrangler had finished.
 * This one is async: on SIGTERM, SIGINT or SIGHUP it calls `cleanup`
 * synchronously, stops wrangler (SIGKILL after 5 seconds if it ignores
 * SIGTERM) and fails with an error naming the signal, so the caller's
 * `finally` runs too. A SIGKILL cannot be caught; nothing can clean up after it.
 */
function wranglerInterruptible(
  workdir: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cleanup: () => void,
): Promise<string> {
  const { cmd, pre } = resolveWrangler(workdir)
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, [...pre, ...args], { cwd: workdir, env })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on('data', (d: Buffer) => out.push(d))
    child.stderr.on('data', (d: Buffer) => err.push(d))
    child.stdin.end()
    let interrupted: NodeJS.Signals | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const onSignal = (sig: NodeJS.Signals) => {
      if (interrupted) return
      interrupted = sig
      cleanup()
      child.kill('SIGTERM')
      killTimer = setTimeout(() => child.kill('SIGKILL'), 5000)
      killTimer.unref()
    }
    const handlers = INTERRUPT_SIGNALS.map((sig) => {
      const h = () => onSignal(sig)
      process.on(sig, h)
      return [sig, h] as const
    })
    const done = () => {
      for (const [sig, h] of handlers) process.off(sig, h)
      if (killTimer) clearTimeout(killTimer)
    }
    child.on('error', (e) => {
      done()
      reject(wranglerFailure(args, null, '', e))
    })
    // An interrupted run settles on 'exit' (a grandchild holding the pipes
    // open must not hold the cleanup up); any other on 'close', once the
    // output is complete.
    child.on('exit', () => {
      if (!interrupted) return
      done()
      reject(new Error(`wrangler ${args[0]} stopped: this process received ${interrupted}`))
    })
    child.on('close', (status) => {
      if (interrupted) return
      done()
      const combined = `${Buffer.concat(out).toString()}\n${Buffer.concat(err).toString()}`
      if (status !== 0) reject(wranglerFailure(args, status, combined))
      else resolve(combined)
    })
  })
}

/**
 * Whether this wrangler uploads secrets with the deploy itself
 * (`wrangler deploy --secrets-file`), read from its own help rather than from
 * a version number, since `^4.0.0` lets a project lock any 4.x. A wrangler that
 * cannot say (the help run fails) is treated as one without it: the apply then
 * pushes secrets after the deploy, as every version before this one did.
 */
function deployTakesSecretsFile(workdir: string, env: NodeJS.ProcessEnv): boolean {
  try {
    return wrangler(workdir, ['deploy', '--help'], env).includes('--secrets-file')
  } catch {
    return false
  }
}

/**
 * Which deploy this is, as a value the deployed code can be told.
 *
 * `GITHUB_SHA` in CI, `git rev-parse HEAD` locally. A dirty working tree gets a
 * distinct id rather than the bare commit: a local apply builds the image from
 * the working tree, so the same commit with edits is a different image, and
 * handing it the commit's id would be the staleness this exists to prevent. The
 * timestamp makes each such apply its own deploy, which is the honest answer
 * when the content is whatever happened to be on disk.
 *
 * Absence is a hard error rather than a silent skip; see `deployIdVar`.
 */
function resolveDeployId(projectRoot: string, varName: string): string {
  const fromCi = process.env.GITHUB_SHA?.trim()
  if (fromCi) return fromCi

  let head: string
  try {
    head = execSync('git rev-parse HEAD', {
      cwd: projectRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    throw new Error(
      `deployIdVar is set (${varName}) but this deploy has no id: GITHUB_SHA is unset and \`git rev-parse HEAD\` failed in ${projectRoot}. ` +
        `Deploy from CI, from a git checkout, or drop deployIdVar.`,
    )
  }

  let dirty = false
  try {
    dirty =
      execSync('git status --porcelain', {
        cwd: projectRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() !== ''
  } catch {
    // A repository whose status cannot be read still has a HEAD worth
    // reporting; treating that as clean is the same answer as before this
    // check existed.
  }
  return dirty ? `${head}-dirty-${Date.now()}` : head
}

const buildSchema = z.object({
  command: z.string(),
  cwd: z.string().optional(),
})

/**
 * Poll `url` until its body contains `expected`, `consecutive` times in a row.
 *
 * A refused connection, a 5xx and an old version are all the same answer here,
 * "not yet", because all three are what a deploy looks like from outside for
 * its first seconds. Only the clock ends the wait, and the error then carries
 * the last thing seen, since "timed out" alone does not say whether the Worker
 * was down, old, or answering something else entirely.
 *
 * Exported for tests.
 */
export async function awaitServed(opts: {
  url: string
  expected: string
  headers: Record<string, string>
  timeoutMs: number
  intervalMs: number
  consecutive: number
}): Promise<{ attempts: number; ms: number }> {
  const started = Date.now()
  let attempts = 0
  let streak = 0
  let last = 'no answer yet'
  for (;;) {
    attempts++
    try {
      const res = await fetch(opts.url, {
        headers: opts.headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.max(opts.intervalMs, 10_000)),
      })
      const body = await res.text()
      if (res.ok && body.includes(opts.expected)) {
        streak++
        if (streak >= opts.consecutive) return { attempts, ms: Date.now() - started }
      } else {
        streak = 0
        last = `HTTP ${res.status}: ${body.slice(0, 200).replace(/\s+/g, ' ').trim() || '(empty body)'}`
      }
    } catch (err) {
      streak = 0
      last = `no response (${(err as Error).message})`
    }
    if (Date.now() - started + opts.intervalMs > opts.timeoutMs) {
      throw new Error(
        `${opts.url} did not name the deploy ${opts.expected} within ${Math.round(opts.timeoutMs / 1000)}s ` +
          `(${attempts} request(s)). Last answer: ${last}. ` +
          'wrangler accepted the deploy, so the code is uploaded; what answers at that address is not it yet, or does not report its id.',
      )
    }
    await new Promise((resolve) => setTimeout(resolve, opts.intervalMs))
  }
}

/**
 * The origin a route pattern answers on, for `deployUrl` when there is no
 * workers.dev URL to report.
 *
 * Only a pattern whose host is a concrete hostname qualifies. A wildcard host
 * (`*.example.com/*`) names a set rather than an address, and emitting
 * `https://*.example.com` would hand a dependent a string that looks like a URL
 * and resolves to nothing.
 */
export function routeUrl(routes: string[]): string {
  for (const route of routes) {
    const host = route.split('/')[0]
    if (host && !host.includes('*') && host.includes('.')) return `https://${host}`
  }
  return ''
}

/**
 * A route's zone: the value itself, or a `{ from, output }` reference into an
 * imported instance's outputs (a `cloudflare-zone`'s `zoneId` or `zoneName`),
 * as `cloudflare-email`'s `zoneId` takes it.
 */
const routeZoneSchema = z.union([
  z.string(),
  z.object({
    /** Instance name; must be listed in this instance's `imports`. */
    from: z.string(),
    /** Which output of that instance holds the zone's id or name. */
    output: z.string(),
  }),
])

/**
 * One `routes` entry: a pattern, or a pattern that names its zone.
 *
 * The shapes are wrangler's own route shapes, minus the custom domain (see
 * `routes` for why that one is left out): a simple route is a string, a zone
 * name route is `{ pattern, zone_name }`, a zone id route `{ pattern, zone_id }`.
 * The keys are spelled as this module spells every other key, and rendered to
 * wrangler's by `resolveRoute`.
 *
 * The object is read loosely here and judged in `refineRoutes`, so a refusal is
 * one sentence about the entry instead of zod's account of a union that did
 * not match.
 */
const routeSchema = z.union([
  z.string(),
  z
    .object({
      /** The pattern, e.g. `api.example.com/*`. */
      pattern: z.string(),
      /** The zone the pattern belongs to, by name (`example.com`). */
      zoneName: routeZoneSchema.optional(),
      /** The same zone by id, in place of `zoneName`. */
      zoneId: routeZoneSchema.optional(),
    })
    .passthrough(),
])

type RouteEntry = z.infer<typeof routeSchema>

/**
 * Second labels that sit under a country code as part of the public suffix
 * (`co.uk`, `com.au`, `or.jp`). Only a hint: no public suffix list ships with
 * this module, so the subdomain check below can be wrong (`example.asn.au`,
 * `example.eu.com`, an Enterprise subdomain zone) and therefore only warns.
 */
const COUNTRY_SECOND_LEVELS = new Set([
  'co',
  'com',
  'org',
  'net',
  'gov',
  'edu',
  'ac',
  'or',
  'ne',
  'go',
  'gob',
  'nom',
  'ltd',
  'plc',
  'me',
  'sch',
  'mil',
  'id',
])

/** What is wrong with a zone name, or undefined: a bare domain, not a pattern or a URL. */
function zoneNameProblem(value: string): string | undefined {
  return /^[^\s/*:]+\.[^\s/*:]+$/.test(value)
    ? undefined
    : `\`zoneName\` is the zone's name alone, e.g. \`example.com\`, and "${value}" is not one`
}

/**
 * A warning for a zone name that looks like a subdomain, or undefined.
 * Cloudflare has no zone for a subdomain outside an Enterprise subdomain
 * setup, and refuses only at deploy; but whether a name is one is not
 * knowable without the public suffix list, so this is read as a hint, never
 * as a refusal.
 */
export function zoneNameWarning(value: string): string | undefined {
  if (zoneNameProblem(value)) return undefined
  const labels = value.split('.')
  const last = labels[labels.length - 1]!
  const keep = last.length === 2 && COUNTRY_SECOND_LEVELS.has(labels[labels.length - 2]!) ? 3 : 2
  if (labels.length <= keep) return undefined
  return (
    `\`zoneName\` "${value}" looks like a subdomain of "${labels.slice(-keep).join('.')}". ` +
    `A zone is usually a registered domain, and Cloudflare refuses a route in a zone it does not have; ` +
    `ignore this if "${value}" is the zone's own name (an Enterprise subdomain zone, or a public suffix this check does not know)`
  )
}

/** What is wrong with a zone id, or undefined: Cloudflare's ids are 32 hex characters. */
function zoneIdProblem(value: string): string | undefined {
  return /^[0-9a-f]{32}$/i.test(value)
    ? undefined
    : `\`zoneId\` is the zone's 32-character id and "${value}" is not one; to give the zone by name, use \`zoneName\``
}

/** Print the subdomain warning for a route's zone name, if it earns one. */
function warnZoneName(pattern: string, zoneName: string): void {
  const warning = zoneNameWarning(zoneName)
  if (warning) console.warn(`  Warning: routes entry "${pattern}": ${warning}`)
}

/** Every refusal of a `routes` entry that can be read without an import. */
function refineRoutes(routes: RouteEntry[], ctx: z.RefinementCtx): void {
  routes.forEach((route, index) => {
    if (typeof route === 'string') return
    const refuse = (message: string, key?: string) =>
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: key ? [index, key] : [index],
        message: `routes entry "${route.pattern}": ${message}`,
      })
    if (route.pattern === '') refuse('`pattern` is empty', 'pattern')
    for (const key of Object.keys(route)) {
      if (key === 'pattern' || key === 'zoneName' || key === 'zoneId') continue
      if (key === 'zone_name' || key === 'zone_id') {
        const ours = key === 'zone_name' ? 'zoneName' : 'zoneId'
        refuse(`\`${key}\` is wrangler's spelling; write \`${ours}\` here`, key)
      } else if (key === 'custom_domain') {
        refuse(
          '`custom_domain` is not taken here: a custom domain has wrangler make a DNS record of its own, ' +
            'which a `cloudflare-zone` instance reads as drift. Use a route and a record in that instance',
          key,
        )
      } else {
        refuse(
          `unknown key \`${key}\`: a route is a pattern, \`{ pattern, zoneName }\` or \`{ pattern, zoneId }\``,
          key,
        )
      }
    }
    if (route.zoneName !== undefined && route.zoneId !== undefined) {
      refuse('give `zoneName` or `zoneId`, not both: wrangler takes one or the other')
    } else if (route.zoneName === undefined && route.zoneId === undefined) {
      refuse(
        'an entry written as an object names its zone with `zoneName` or `zoneId`; ' +
          'a route with no zone to name is the pattern as a plain string',
      )
    }
    if (typeof route.zoneName === 'string') {
      const problem = zoneNameProblem(route.zoneName)
      if (problem) refuse(problem, 'zoneName')
      else warnZoneName(route.pattern, route.zoneName)
    }
    if (typeof route.zoneId === 'string') {
      const problem = zoneIdProblem(route.zoneId)
      if (problem) refuse(problem, 'zoneId')
    }
  })
}

/** A route as wrangler's config spells it. */
export type WranglerRoute =
  | string
  | { pattern: string; zone_name: string }
  | { pattern: string; zone_id: string }

/**
 * Resolve a `routes` entry to wrangler's shape, reading a `{ from, output }`
 * zone through the imports edge. A value read that way is held to the same
 * rule as a literal one, here, because the schema never saw it.
 */
function resolveRoute(entry: RouteEntry, ctx: ApplyContext): WranglerRoute {
  if (typeof entry === 'string') return entry
  const { pattern } = entry
  const read = (key: 'zoneName' | 'zoneId', problemOf: (value: string) => string | undefined) => {
    const given = entry[key]!
    if (typeof given === 'string') return given
    const value = ctx.output(given, `routes entry "${pattern}" ${key}`)
    const problem = problemOf(value)
    if (problem) {
      throw new Error(
        `routes entry "${pattern}": ${problem} (read from the "${given.output}" output of "${given.from}")`,
      )
    }
    if (key === 'zoneName') warnZoneName(pattern, value)
    return value
  }
  return entry.zoneId !== undefined
    ? { pattern, zone_id: read('zoneId', zoneIdProblem) }
    : { pattern, zone_name: read('zoneName', zoneNameProblem) }
}

const routePattern = (route: WranglerRoute): string =>
  typeof route === 'string' ? route : route.pattern

const zonedRoute = (route: WranglerRoute): boolean => typeof route !== 'string'

/** A route for the deploy line: the pattern, and the zone it names. */
function describeRoute(route: WranglerRoute): string {
  if (typeof route === 'string') return route
  return `${route.pattern} (zone ${'zone_id' in route ? route.zone_id : route.zone_name})`
}

/**
 * Make `routes` the route list of the block the deploy will use, in a parsed
 * wrangler config: what `--route` does from the command line, for routes a
 * flag cannot carry.
 *
 * `--route` REPLACES whatever routes the config declares, so this does too:
 * the block's `routes` becomes this list, and its `route` goes, because
 * wrangler refuses a block that holds both.
 *
 * `routes` is an inheritable key, so the block is `env.<wranglerEnv>` when the
 * file has one (its list outranks the top level's) and the top level
 * otherwise. An environment the file does not declare is not made up here:
 * wrangler deploys the top-level block for it, and a block created for the
 * routes alone would drop every binding it does not restate.
 */
export function patchRoutes(
  config: Record<string, unknown>,
  routes: WranglerRoute[],
  wranglerEnv?: string,
): void {
  const envBlock = wranglerEnv
    ? (config.env as Record<string, Record<string, unknown>> | undefined)?.[wranglerEnv]
    : undefined
  const block = envBlock ?? config
  delete block.route
  block.routes = routes
}

/**
 * A worker secret/var entry: a plain name (resolved from this environment's
 * secrets.yaml), a `{ name, value }` literal (vars that are per-instance
 * config rather than secrets, e.g. DEFAULT_FROM, so a generic wrangler.jsonc
 * needs no editing), a `{ name, from, output }` reference into an imported
 * instance's outputs (`ctx.output`), or a `{ name, secret }`
 * pair that exposes a secrets.yaml key under a different env var name.
 */
const workerValueSchema = z.union([
  z.string(),
  z.object({
    /** Env var name inside the Worker. */
    name: z.string(),
    /** Literal value, straight from this instance's config file. */
    value: z.string(),
  }),
  z.object({
    /** Env var name inside the Worker. */
    name: z.string(),
    /** Instance name; must be listed in this instance's `imports`. */
    from: z.string(),
    /** Which output of that instance to read. */
    output: z.string(),
  }),
  z.object({
    /** Env var name inside the Worker. */
    name: z.string(),
    /**
     * A key in this environment's secrets.yaml, exposed under `name`.
     *
     * The plain-string form already reads a secret, but it forces the Worker's
     * env var to be spelled exactly like the secret. An app whose interface
     * says `WALGIT_S3_ACCESS_KEY_ID` cannot then read a credential filed as
     * `WAREHOUSE_R2_ACCESS_KEY_ID`, and the alternative is a second copy of
     * the same credential under a second name, which is one more thing to
     * forget when it rotates. Same form, same reason, as the `fly` module's.
     */
    secret: z.string(),
  }),
])

type WorkerValueEntry = z.infer<typeof workerValueSchema>

/** Resolve a workerSecrets/workerVars entry to its `{ name, value }` pair. */
function resolveWorkerValue(
  entry: WorkerValueEntry,
  ctx: ApplyContext,
  fieldName: string,
): { name: string; value: string } {
  if (typeof entry === 'string') {
    return { name: entry, value: ctx.secret(entry, { field: fieldName }) }
  }

  if ('value' in entry) {
    return { name: entry.name, value: entry.value }
  }

  const field = `${fieldName} entry "${entry.name}"`

  if ('secret' in entry) {
    return { name: entry.name, value: ctx.secret(entry.secret, { field }) }
  }

  return { name: entry.name, value: ctx.output(entry, field) }
}

/**
 * A binding override: which resource the named binding in the package's
 * wrangler config attaches to.
 *
 * `workerSecrets`/`workerVars` carry an imported output into the worker's ENV.
 * Neither can reach a BINDING, because a binding is a field inside the wrangler
 * config file and wrangler has no CLI flag for it, which is why four consumers
 * wrote a `d1` module and every one of them still hardcoded `database_id` in
 * `wrangler.jsonc`. So the module patches a generated copy of that file and
 * deploys with `--config`.
 *
 * The entry is generic on purpose: `type` is the wrangler config key holding
 * the binding array (`d1_databases`, `kv_namespaces`, `vectorize`, and dotted
 * for nested ones like `queues.producers`), and `field` is the key on the
 * matched entry to set (`database_id`, `id`, `bucket_name`, …). A new
 * Cloudflare resource type therefore needs no new key on this module; the
 * alternative was `cloudflare` absorbing one config key per resource type, and
 * per-type keys are how it started absorbing whole modules.
 *
 * Wrangler stays the source of truth for TOPOLOGY: the binding must already be
 * DECLARED in the package's own config (with any placeholder id), and this only
 * fills in the identifier the provisioning module just produced. A binding no
 * declaration matches is a hard error before wrangler runs.
 */
const bindingSchema = z.union([
  z.object({
    /** Wrangler config key holding the binding array, dotted for nested ones. */
    type: z.string(),
    /** The entry's `binding` (or, for arrays that use it, `name`) value. */
    binding: z.string(),
    /** Which key on that entry to set. */
    field: z.string(),
    /** Literal value, straight from this instance's config file. */
    value: z.string(),
  }),
  z.object({
    type: z.string(),
    binding: z.string(),
    field: z.string(),
    /** Instance name; must be listed in this instance's `imports`. */
    from: z.string(),
    /** Which output of that instance holds the value. */
    output: z.string(),
  }),
])

type BindingEntry = z.infer<typeof bindingSchema>

interface ResolvedBinding {
  type: string
  binding: string
  field: string
  value: string
  /** Which config key this came from (`bindings` or `r2Bindings`), so an
   * error points the operator at a key their instance file actually has. */
  label: string
}

function resolveBinding(entry: BindingEntry, ctx: ApplyContext): ResolvedBinding {
  const { type, binding, field } = entry
  const common = { type, binding, field, label: 'bindings' }
  if ('value' in entry) return { ...common, value: entry.value }
  return {
    ...common,
    value: ctx.output(entry, `bindings entry "${type}.${binding}.${field}"`),
  }
}

/**
 * The R2 shorthand for the above: `{ binding, bucketName }` or `{ binding,
 * from, output }`, desugared to `{ type: 'r2_buckets', field: 'bucket_name' }`.
 * It predates the general form and stays because instance files use it; it is
 * the only per-resource-type key, and no second one is coming.
 */
const r2BindingSchema = z.union([
  z.object({
    /** Binding name inside the Worker (the `binding` field in r2_buckets). */
    binding: z.string(),
    /** Literal bucket name. */
    bucketName: z.string(),
  }),
  z.object({
    binding: z.string(),
    /** Instance name; must be listed in this instance's `imports`. */
    from: z.string(),
    /** Which output of that instance holds the bucket name. */
    output: z.string(),
  }),
])

type R2BindingEntry = z.infer<typeof r2BindingSchema>

function resolveR2Binding(entry: R2BindingEntry, ctx: ApplyContext): ResolvedBinding {
  const common = {
    type: 'r2_buckets',
    binding: entry.binding,
    field: 'bucket_name',
    label: 'r2Bindings',
  }
  if ('bucketName' in entry) return { ...common, value: entry.bucketName }
  return { ...common, value: ctx.output(entry, `r2Bindings entry "${entry.binding}"`) }
}

/** Strip line and block comments from JSONC, string-aware. */
function stripJsoncComments(src: string): string {
  let out = ''
  let i = 0
  let inStr = false
  while (i < src.length) {
    const c = src[i]!
    if (inStr) {
      out += c
      if (c === '\\') {
        out += src[i + 1] ?? ''
        i += 2
        continue
      }
      if (c === '"') inStr = false
      i++
      continue
    }
    if (c === '"') {
      inStr = true
      out += c
      i++
      continue
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    if (c === '/' && src[i + 1] === '*') {
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++
      i += 2
      continue
    }
    out += c
    i++
  }
  return out
}

/** Remove trailing commas (`,}` / `,]`), string-aware (JSONC allows them). */
function stripTrailingCommas(src: string): string {
  let out = ''
  let inStr = false
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!
    if (inStr) {
      out += c
      if (c === '\\') {
        out += src[i + 1] ?? ''
        i++
        continue
      }
      if (c === '"') inStr = false
      continue
    }
    if (c === '"') {
      inStr = true
      out += c
      continue
    }
    if (c === ',') {
      let j = i + 1
      while (j < src.length && /\s/.test(src[j]!)) j++
      if (src[j] === '}' || src[j] === ']') continue
    }
    out += c
  }
  return out
}

type BindingArrayEntry = Record<string, unknown>

/** Read a dotted path (`queues.producers`) out of one wrangler config block. */
function bindingArrayAt(
  block: Record<string, unknown>,
  type: string,
): BindingArrayEntry[] | undefined {
  let node: unknown = block
  for (const segment of type.split('.')) {
    if (typeof node !== 'object' || node === null) return undefined
    node = (node as Record<string, unknown>)[segment]
  }
  return Array.isArray(node) ? (node as BindingArrayEntry[]) : undefined
}

/**
 * Set each resolved binding's field on the declaration the deploy will
 * actually use.
 *
 * Which block that is turns on `wranglerEnv`, and it is not "both": wrangler's
 * binding keys (`d1_databases`, `r2_buckets`, `kv_namespaces`, `queues`,
 * `durable_objects`, …) are NOT inheritable, so a `--env preview` deploy reads
 * `env.preview`'s arrays and ignores the top-level ones entirely. Patching a
 * top-level declaration and reporting the binding as wired would ship a worker
 * with no such binding at all (wrangler only warns), which is the failure this
 * whole config key exists to prevent. So with `wranglerEnv` set, only that
 * env block is searched.
 *
 * Wrangler's binding arrays key on `binding`; `durable_objects.bindings` and
 * friends key on `name`, so an entry with no `binding` key is matched by
 * `name` instead. A binding no declaration matches is a hard config error.
 */
function patchBindings(
  config: Record<string, unknown>,
  resolved: ResolvedBinding[],
  wranglerEnv?: string,
): void {
  const envBlock = wranglerEnv
    ? (config.env as Record<string, Record<string, unknown>> | undefined)?.[wranglerEnv]
    : undefined
  const block = wranglerEnv ? envBlock : config
  const where = wranglerEnv
    ? `the "env.${wranglerEnv}" block of the package's wrangler config (binding keys are not inherited from the top level)`
    : `the package's wrangler config`
  for (const { type, binding, field, value, label } of resolved) {
    const entry = block
      ? bindingArrayAt(block, type)?.find(
          (e) => e.binding === binding || (e.binding === undefined && e.name === binding),
        )
      : undefined
    if (!entry) {
      throw new Error(`${label} entry "${binding}" has no matching ${type} binding in ${where}`)
    }
    entry[field] = value
  }
}

/**
 * The config a build tool wrote for this package, or undefined when there is
 * none. The Vite plugin builds the Worker and writes a wrangler config beside
 * it, then points `.wrangler/deploy/config.json` (next to the package's own
 * config) at it with `{ "configPath": "<relative path>" }`; a plain
 * `wrangler deploy` follows the pointer, a deploy given `--config` does not.
 *
 * The built config holds one environment, chosen at build time (none chosen
 * is the top-level config, which only an instance with no `wranglerEnv`
 * matches). An instance asking for a different one is refused, rather than
 * deploying one environment's build as another's.
 */
function builtConfigOf(workdir: string, wranglerEnv?: string): string | undefined {
  const pointer = path.join(workdir, '.wrangler', 'deploy', 'config.json')
  if (!fs.existsSync(pointer)) return undefined
  const readJsonc = <T>(file: string): T => {
    try {
      return JSON.parse(stripTrailingCommas(stripJsoncComments(fs.readFileSync(file, 'utf8')))) as T
    } catch (e) {
      throw new Error(`${file} is not valid JSON: ${(e as Error).message}`, { cause: e })
    }
  }
  const target = readJsonc<{ configPath?: unknown }>(pointer).configPath
  if (typeof target !== 'string' || target === '') {
    throw new Error(`${pointer} has no "configPath": it names the config the build wrote`)
  }
  const built = path.resolve(path.dirname(pointer), target)
  if (!fs.existsSync(built)) {
    throw new Error(
      `${pointer} points at ${built}, which does not exist: the build did not write it, or the pointer is left over from an earlier build`,
    )
  }
  //    A build records its environment as `targetEnvironment` only when one
  //    was selected (CLOUDFLARE_ENV). One made without has the top-level
  //    config: it is the build for an instance that names no `wranglerEnv`,
  //    and for no named environment, `production` included, whose block it
  //    does not hold. It must match: wrangler takes the name and routes of the
  //    built config whatever `--env` says, so a preview apply of a production
  //    build would deploy over the production worker.
  const targeted = readJsonc<{ targetEnvironment?: unknown }>(built).targetEnvironment
  const builtFor = typeof targeted === 'string' && targeted !== '' ? targeted : undefined
  if (builtFor !== (wranglerEnv || undefined)) {
    throw new Error(
      `wranglerEnv is ${wranglerEnv ? `"${wranglerEnv}"` : 'unset'} but the package was built for ${builtFor ? `"${builtFor}"` : 'no environment (no CLOUDFLARE_ENV)'} (${built}): build it with ${wranglerEnv ? `CLOUDFLARE_ENV=${wranglerEnv}` : 'no CLOUDFLARE_ENV'} to match`,
    )
  }
  return built
}

/**
 * Where the patched copy of `configPath` goes: beside it, so the relative
 * paths in it (main, the assets directory) still resolve. The exception is a
 * config that sits inside its own assets directory (an assets-only Vite build
 * writes `dist/client/wrangler.json` with `directory: "."`): a copy there would
 * be uploaded as a public file. That copy goes in the directory above the
 * assets directory instead, with the assets directory and `main` made
 * absolute in `parsed` so they resolve from there.
 */
function generatedConfigPath(configPath: string, parsed: Record<string, unknown>): string {
  const here = path.dirname(configPath)
  const assets = parsed.assets as { directory?: unknown } | undefined
  if (typeof assets?.directory === 'string') {
    const assetsDir = path.resolve(here, assets.directory)
    const rel = path.relative(assetsDir, here)
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
      assets.directory = assetsDir
      if (typeof parsed.main === 'string') parsed.main = path.resolve(here, parsed.main)
      return path.join(path.dirname(assetsDir), 'wrangler.zbc-generated.json')
    }
  }
  return path.join(here, 'wrangler.zbc-generated.json')
}

/** One Worker custom domain as the account-level API lists it. */
export interface LiveCustomDomain {
  id: string
  hostname: string
  service: string
}

/**
 * The hostnames declared as `custom_domain: true` routes in a parsed wrangler
 * config: the top-level block and, when `wranglerEnv` is set, that env block.
 */
export function declaredCustomDomains(
  config: Record<string, unknown>,
  wranglerEnv?: string,
): string[] {
  const blocks: Array<Record<string, unknown>> = [config]
  if (wranglerEnv) {
    const envBlock = (config.env as Record<string, Record<string, unknown>> | undefined)?.[
      wranglerEnv
    ]
    if (envBlock) blocks.push(envBlock)
  }
  const hosts: string[] = []
  for (const block of blocks) {
    for (const route of (block.routes as Array<Record<string, unknown>> | undefined) ?? []) {
      if (route.custom_domain === true && typeof route.pattern === 'string') {
        hosts.push(route.pattern)
      }
    }
  }
  return hosts
}

/**
 * The custom domains attached to `service` that the config no longer declares.
 *
 * `wrangler deploy` adds a custom domain the config names and never removes one
 * it stopped naming, so a hostname deleted from `wrangler.jsonc` goes on serving
 * the Worker, with its DNS record and certificate, until somebody notices.
 * `pruneCustomDomains` closes that: after a deploy, every live domain on THIS
 * worker that is not in the declared list is deleted, which removes the record
 * and the certificate Cloudflare provisioned for it. Scoped to the service so an
 * apply can never touch another Worker's hostnames. Pure; exported for tests.
 */
export function undeclaredCustomDomains(
  declared: string[],
  live: LiveCustomDomain[],
  service: string,
): LiveCustomDomain[] {
  const keep = new Set(declared.map((h) => h.toLowerCase()))
  return live.filter((d) => d.service === service && !keep.has(d.hostname.toLowerCase()))
}

/** One call to the Workers custom-domains API; this module otherwise speaks only through wrangler. */
async function workerDomains<T>(
  apiToken: string,
  accountId: string,
  method: 'GET' | 'DELETE',
  id?: string,
): Promise<T> {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/domains${id ? `/${id}` : ''}`,
    { method, headers: { Authorization: `Bearer ${apiToken}` } },
  )
  const body = (await res.json().catch(() => null)) as {
    success?: boolean
    result?: T
    errors?: Array<{ code?: number; message?: string }>
  } | null
  if (!res.ok || !body?.success) {
    const said = (body?.errors ?? []).map((e) => `${e.code ?? ''} ${e.message ?? ''}`.trim())
    throw new Error(
      `pruneCustomDomains: ${method} workers/domains answered ${res.status}${said.length ? `: ${said.join('; ')}` : ''}. ` +
        'The deploy token needs Account → Workers Scripts: Edit to list and remove custom domains.',
    )
  }
  return body.result as T
}

/**
 * The wrangler config in `workdir`, in the order wrangler looks for it, or
 * undefined when there is none or it cannot be read.
 */
function wranglerConfigOf(workdir: string): Record<string, any> | undefined {
  for (const file of ['wrangler.json', 'wrangler.jsonc', 'wrangler.toml']) {
    const full = path.join(workdir, file)
    if (!fs.existsSync(full)) continue
    try {
      const text = fs.readFileSync(full, 'utf8')
      // Not `Bun.TOML` by name: a project that typechecks its infra without
      // Bun's types would fail on the one word.
      const { TOML } = (globalThis as unknown as { Bun: { TOML: { parse(t: string): unknown } } })
        .Bun
      return (
        file.endsWith('.toml')
          ? TOML.parse(text)
          : JSON.parse(stripTrailingCommas(stripJsoncComments(text)))
      ) as Record<string, any>
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * The script `wrangler delete` was aimed at: `--name` when the instance gives
 * one, else what the config calls the Worker in this environment.
 */
function scriptNameOf(
  wranglerConfig: Record<string, any> | undefined,
  workerName: string | undefined,
  wranglerEnv: string | undefined,
): string | undefined {
  if (workerName) return workerName
  const own = wranglerEnv ? wranglerConfig?.env?.[wranglerEnv]?.name : undefined
  if (typeof own === 'string') return own
  const name = wranglerConfig?.name
  if (typeof name !== 'string') return undefined
  // With `legacy_env = false` an environment is part of one service.
  return wranglerEnv && wranglerConfig?.legacy_env !== false ? `${name}-${wranglerEnv}` : name
}

/** Said of a "create" read off a list that no read by name can check. */
const NOT_LISTED = 'none listed, though one this token may not see reads the same'

/** Whether Cloudflare has a Worker of this name. Throws when it will not say. */
async function workerExists(apiToken: string, accountId: string, script: string): Promise<boolean> {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/services/${encodeURIComponent(script)}`,
    { headers: { Authorization: `Bearer ${apiToken}` } },
  )
  const body = (await res.json().catch(() => null)) as {
    success?: boolean
    errors?: Array<{ code?: number; message?: string }>
  } | null
  if (res.ok && body?.success) return true
  // The two "no such Worker" codes. A bare 404 is not enough.
  if (body?.errors?.some((e) => e.code === 10007 || e.code === 10090)) return false
  const said = (body?.errors ?? []).map((e) => `${e.code ?? ''} ${e.message ?? ''}`.trim())
  throw new Error(`HTTP ${res.status}${said.length ? `: ${said.join('; ')}` : ''}`)
}

/**
 * How long a failed delete waits on a Worker Cloudflare still answers for, in
 * case the answer trails the delete. Exported so a test need not sit it out.
 */
export const deleteLookup = {
  waitsMs: [1000, 2000, 4000],
  sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
}

/** `workerExists`, asked again for as long as it says the Worker is there. */
async function workerSurvives(
  apiToken: string,
  accountId: string,
  script: string,
): Promise<boolean> {
  for (const ms of deleteLookup.waitsMs) {
    if (!(await workerExists(apiToken, accountId, script))) return false
    await deleteLookup.sleep(ms)
  }
  return workerExists(apiToken, accountId, script)
}

/** wrangler's warning blocks in what a command printed. */
function warningsOf(output: string): string[] {
  const found: string[] = []
  let inside = false
  // oxlint-disable-next-line no-control-regex
  for (const line of output.replace(/\u001b\[[0-9;]*m/g, '').split('\n')) {
    if (/\[WARNING\]|^\s*⚠/.test(line)) inside = true
    else if (line.trim() !== '' && !/^\s/.test(line)) inside = false
    if (inside && line.trim() !== '') found.push(line)
  }
  return found
}

// ── Reading what is deployed, for plan ────────────────────────────────────

// This module imports no sibling, so the two helpers below repeat what
// `cloudflare-api` does for the others: `zbc update` adds no missing module, and
// a project that has only this one must still load it.

/** Whether `err` says an output exists only after an apply. */
const isUnknownOutput = (err: unknown): boolean =>
  err instanceof Error &&
  (err as unknown as Record<symbol, unknown>)[Symbol.for('zbc.plan.unknownOutput')] === true

/** The token a plan reads with, chosen as `cloudflare-api`'s `planTokenFor` does. */
function planTokenOf(
  apiToken: { from: string; output: string } | undefined,
  ctx: ApplyContext,
): { token: string; standIn?: string } {
  const given = process.env.CLOUDFLARE_PLAN_TOKEN || ctx.secrets.CLOUDFLARE_PLAN_TOKEN
  if (given) return { token: given, standIn: 'CLOUDFLARE_PLAN_TOKEN' }
  if (!apiToken) return { token: ctx.secret('CLOUDFLARE_API_TOKEN') }
  try {
    return { token: ctx.output(apiToken, 'apiToken') }
  } catch (err) {
    const atRest = ctx.secrets.CLOUDFLARE_API_TOKEN
    if (!isUnknownOutput(err)) throw err
    if (!atRest) {
      throw new Error(
        `${(err as Error).message}. To plan it, set CLOUDFLARE_PLAN_TOKEN to a token that can ` +
          'only read: declare a `cloudflare-stored-token` instance with read permissions and run ' +
          '`zbc run <env> <that instance> mint` (zbc docs, "A token for planning").',
        { cause: err },
      )
    }
    return { token: atRest, standIn: 'CLOUDFLARE_API_TOKEN' }
  }
}

/** A GET of the Cloudflare API, for the reads wrangler makes on apply's behalf. */
async function getResult<T>(apiToken: string, apiPath: string): Promise<T> {
  const res = await fetch(`https://api.cloudflare.com/client/v4${apiPath}`, {
    headers: { Authorization: `Bearer ${apiToken}` },
  })
  const body = (await res.json().catch(() => null)) as {
    success?: boolean
    result?: T
    errors?: Array<{ code?: number; message?: string }>
  } | null
  if (!res.ok || !body?.success) {
    const said = (body?.errors ?? []).map((e) => `${e.code ?? ''} ${e.message ?? ''}`.trim())
    throw new Error(
      `GET ${apiPath.split('?')[0]} answered ${res.status}${said.length ? `: ${said.join('; ')}` : ''}`,
    )
  }
  return body.result as T
}

interface DeclaredRoute {
  pattern: string
  customDomain: boolean
}

/**
 * The routes a deploy would ask for: the instance's, which replace the config's,
 * else those of the block of the config the deploy reads (`routes` and `route`
 * are inherited from the top level).
 */
function routesOfDeploy(
  instanceRoutes: RouteEntry[],
  wranglerConfig: Record<string, any> | undefined,
  wranglerEnv: string | undefined,
): DeclaredRoute[] {
  if (instanceRoutes.length > 0) {
    return instanceRoutes.map((entry) => ({
      pattern: typeof entry === 'string' ? entry : entry.pattern,
      customDomain: false,
    }))
  }
  const own = wranglerEnv ? wranglerConfig?.env?.[wranglerEnv] : undefined
  const block = own?.routes !== undefined || own?.route !== undefined ? own : wranglerConfig
  const given: unknown[] = block?.routes ?? (block?.route === undefined ? [] : [block.route])
  return given.map((route) => {
    if (typeof route === 'string') return { pattern: route, customDomain: false }
    const entry = route as { pattern: string; custom_domain?: boolean }
    return { pattern: entry.pattern, customDomain: entry.custom_domain === true }
  })
}

export const cloudflareModule = defineModule({
  name: 'cloudflare',
  configSchema: z.object({
    /** Package dir (relative to projectRoot) that holds wrangler.jsonc. */
    workdir: z.string(),
    /**
     * Cloudflare account id. Not a secret (it appears in the dashboard URL), so
     * it lives in config; only the API token is held in secrets.yaml.
     */
    accountId: z.string(),
    /**
     * Where the deploy credential comes from. Omit to read
     * `CLOUDFLARE_API_TOKEN` from this environment's secrets.yaml (the
     * original behavior). Set `{ from, output }` to pull it from an imported
     * instance's outputs instead (e.g. a `cloudflare-token` instance's
     * `tokenValue`), so a minted, per-apply-rolled deploy token flows straight
     * to wrangler and never sits at rest. `destroy` resolves it the same way:
     * the engine applies the imported instance on demand when a teardown asks
     * for its output, so an environment that destroys workers (an ephemeral
     * instance, or `zbc destroy preview`) needs no secrets.yaml fallback.
     */
    apiToken: z.object({ from: z.string(), output: z.string() }).optional(),
    /** Optional local build run before deploy (e.g. `vite build` for assets). */
    build: buildSchema.optional(),
    /**
     * Worker secrets. Each entry is either a plain name
     * (a key in this environment's secrets.yaml, becoming a Worker secret
     * binding of the same name (read at runtime as `env.<NAME>`)), a
     * `{ name, secret }` pair exposing a secrets.yaml key under a different
     * name, or a `{ name, from, output }` reference into an imported
     * instance's outputs.
     * Uploaded with the deploy itself (`wrangler deploy --secrets-file`, a
     * file only the deploy reads, deleted when it returns, fails or is cancelled), so the version the
     * deploy creates, and any container it rolls, already has every secret.
     * A wrangler without that flag gets them by `wrangler secret put` after
     * the deploy, the value piped through stdin.
     */
    workerSecrets: z.array(workerValueSchema).default([]),
    /**
     * Worker vars to set at deploy time (`wrangler deploy --var KEY:VALUE`).
     * Same entry shape as `workerSecrets` (plain name (from secrets.yaml) or
     * `{ name, from, output }`) but for non-secret, publicly-visible config.
     * Unlike secrets, var values are passed on the command line, so never
     * route sensitive values through this field.
     */
    workerVars: z.array(workerValueSchema).default([]),
    /**
     * Override which R2 bucket each named `r2_buckets` binding attaches to.
     * Entries are `{ binding, bucketName }` literals or `{ binding, from,
     * output }` references into an imported instance's outputs (the r2 module
     * emits `bucketName`). Lets the package's wrangler config stay generic:
     * the per-project bucket lives here, next to the other identifiers.
     *
     * Shorthand for `bindings` below, which does the same for any binding
     * type; both go through one resolver, and a new resource type wants
     * `bindings`, not a second key like this one.
     */
    r2Bindings: z.array(r2BindingSchema).default([]),
    /**
     * Fill in a binding's identifier in the package's wrangler config from an
     * imported instance's outputs (or a literal), for ANY binding type:
     * `{ type: 'd1_databases', binding: 'DB', field: 'database_id', from:
     * 'app-db', output: 'databaseId' }`. `type` is the wrangler config key
     * holding the binding array (dotted for nested ones, `queues.producers`),
     * `field` the key on the matched entry to set.
     *
     * This is what `workerSecrets`/`workerVars` cannot do: those reach the
     * worker's ENV, and a binding lives in the config file wrangler reads. The
     * binding must already be DECLARED there (placeholder id and all): only
     * the identifier comes from here, so wrangler keeps owning topology and a
     * typo'd binding is a hard error rather than a silently-added binding.
     */
    bindings: z.array(bindingSchema).default([]),
    /**
     * Name a Worker var after the deploy itself: the deployed commit
     * (`GITHUB_SHA` in CI, `git rev-parse HEAD` locally, `<sha>-dirty-<ms>` on
     * a working tree with changes), passed as `--var <name>:<id>` like any
     * other var. Unset (the default) injects nothing.
     *
     * It is worth a key of its own because a var is the ONLY channel a Worker
     * has for telling a container-backed payload that a deploy happened at all.
     * `immediateContainerRollout` below rolls the container application to the
     * new image and does not replace a running instance; a payload that reacts
     * to its environment (walgit fingerprints it in a Durable Object and
     * destroys the container when it moves) has nothing to react to when a
     * deploy changed only code. This gives it something: every deploy from a
     * new commit changes this value, and no deploy from the same commit does.
     *
     * Also the only place the deployed commit is written down: Cloudflare
     * numbers container versions itself (v50, v51) and nothing else in a deploy
     * names the code inside one.
     *
     * A var, so never a secret: it is a commit id, visible in the dashboard
     * beside every other var, which is half the point.
     *
     * A HARD ERROR when no id can be resolved (not CI, not a git checkout).
     * Silently omitting it would deploy the payload with no deploy marker,
     * which is exactly the invisible staleness the key exists to prevent. An
     * entry of the same name in `workerVars` takes precedence: the instance
     * pinning a value outranks the module deriving one.
     */
    deployIdVar: z.string().optional(),
    /**
     * Read the deploy id back from the Worker before the apply returns.
     *
     * wrangler exiting 0 says the upload was accepted. It does not say which
     * version answers a request: the edge serves the old one for a while, a
     * container keeps its old image, a route may point somewhere else. Seven
     * consumers each wrote the same loop after `zbc apply` (poll a path until
     * it names the commit just deployed, and only then tag or go on), and none
     * of them shares a line with another.
     *
     * With this set, apply GETs `path` on the deployed Worker until the body
     * contains the value of `deployIdVar`, `consecutive` times in a row, and
     * fails when `timeoutMs` passes first, saying what the last answer was.
     * What the path answers is the payload's job: a handler that returns its
     * own var proves the Worker, and one that also asks its container proves
     * the container.
     *
     * Needs `deployIdVar`: without an id in the artifact there is nothing to
     * look for, and that is refused before anything is built.
     *
     * Why this is not a `ready` probe: the engine runs a probe only at an
     * `imports` edge, and a deployed Worker is usually what nothing imports.
     */
    deployCheck: z
      .object({
        /** The path to GET, e.g. `/api/health`. */
        path: z.string().startsWith('/'),
        /**
         * Where the Worker answers, e.g. `https://app.example.com`. Defaults to
         * `deployUrl`. Required for a Worker whose hostname is a `custom_domain`
         * in its own wrangler config, which leaves `deployUrl` empty.
         */
        origin: z.string().url().optional(),
        /** Request headers: a literal, or `{ secret }` for a key of secrets.yaml. */
        headers: z.record(z.union([z.string(), z.object({ secret: z.string() })])).default({}),
        timeoutMs: z.number().int().positive().default(180_000),
        intervalMs: z.number().int().positive().default(5_000),
        /** Matching answers in a row before it counts: the edge serves old and new together for a while. */
        consecutive: z.number().int().positive().default(2),
      })
      .optional(),
    /**
     * For container-backed Workers: roll the CONTAINER APPLICATION to the new
     * image on deploy (`--containers-rollout immediate`) instead of wrangler's
     * gradual default. Set true whenever the image matters at deploy time.
     * No-op for asset-only Workers.
     *
     * WHAT IT DOES NOT DO, and the reason this paragraph exists, is replace a
     * RUNNING instance. It rolls the application to a new version; a single
     * always-warm, DO-bound instance is not drained by that rollout, and keeps
     * serving the old image until it idle-sleeps, which under sustained traffic
     * is never. Observed on walgit's 0.16.1 deploy (2026-09-14): the
     * application moved to v51 with a new image, the rollout reported
     * `completed`, and the instance answering git was the one started an hour
     * earlier; the fix in that release was not live.
     *
     * It also has nothing to roll for a deploy that changes only vars: no new
     * image, no new container version.
     *
     * So it is necessary and not sufficient. Replacing a running instance is
     * the payload's own job, and `deployIdVar` above is what lets it know it
     * has one to do.
     *
     * `default` SCHEDULING POLICY ONLY. A container application under the
     * `durable_object` policy has no rollouts at all (its Durable Object
     * picks an image from `ctx.container.images` each time it starts one),
     * and wrangler (4.147) accepts the flag on such a Worker and applies it to
     * the `default`-policy applications alone, skipping the others without a
     * word. So it is harmless to leave set across a migration between the two
     * (walgit carries one of each while its old application is retired), and
     * meaningless once a Worker has only `durable_object` containers.
     */
    immediateContainerRollout: z.boolean().default(false),
    /**
     * Wrangler named environment (`--env <name>`). When set, deploy targets the
     * matching `env.<name>` block in the package's wrangler.jsonc, so a
     * non-production zbc environment (e.g. `preview`) can ship a DISTINCT worker
     * (own name/domain/bindings) from the same package, without a separate
     * wrangler config. Omit for the top-level (production) worker.
     *
     * On a wrangler without `deploy --secrets-file`, the secret push follows
     * only when `workerName` is NOT set: with both,
     * wrangler's secret commands would concatenate the two into a
     * `<workerName>-<wranglerEnv>` script (see step 4 of `apply`), so `--name`
     * is passed alone and the push resolves the TOP-LEVEL wrangler config. An
     * `env.<name>` block that overrides `account_id` is therefore not honoured
     * on the push: put per-environment accounts in the instance's `accountId`.
     */
    wranglerEnv: z.string().optional(),
    /**
     * Override the deployed worker name (`--name <workerName>`). This is what
     * enables per-PR preview workers (e.g. `zbc-landing-pr-42`) from a single
     * wrangler.jsonc: the preview instance sets a PR-scoped name so each PR
     * lands on its own isolated worker + `*.workers.dev` URL. Omit to use the
     * `name` declared in wrangler.jsonc.
     */
    workerName: z.string().optional(),
    /**
     * Hostname patterns this worker answers, e.g. `zbc.zabaca.com/*`, emitted
     * as `--route`. The DNS record for the hostname is NOT created here: it
     * belongs to a `cloudflare-zone` instance, and this instance should import
     * that one so the record exists before the route is claimed.
     *
     * It lives in instance config rather than wrangler.jsonc, and that is the
     * whole point. Preview PRs deploy the SAME wrangler.jsonc under a
     * per-PR `workerName`, so a route declared in the file would be claimed by
     * every preview deploy too, and a Cloudflare route is unique per zone, so
     * the most recently deployed PR would take production's traffic, silently
     * and with no error anywhere. A preview instance omits `routes` and keeps
     * its `*.workers.dev` URL.
     *
     * Deliberately a route, not a wrangler "custom domain": a custom domain
     * has wrangler create its own managed DNS record, which the zone module
     * would then read as undeclared drift, and the two would argue on every
     * apply.
     *
     * A ROUTE MAY NAME ITS ZONE: `{ pattern, zoneName: 'example.com' }`, or
     * `{ pattern, zoneId }` with the zone's id; either value may be a
     * `{ from, output }` reference into an imported `cloudflare-zone` instance
     * (`zoneName`, `zoneId`). These are wrangler's zone name route and zone id
     * route. Given a pattern alone, wrangler finds the zone from the pattern's
     * host, and that is not always enough: one consumer, on a zone that also
     * carries custom hostnames for other domains (Cloudflare for SaaS), had
     * its route refused (code 10082) until the route said which zone it was
     * in. Its one way out was declaring the route in wrangler.jsonc, which is
     * the mistake the paragraph above is about.
     *
     * `--route` carries a pattern and nothing else, so when any entry names a
     * zone the WHOLE list is written into a generated copy of the package's
     * wrangler config (the copy `bindings` are patched into) and no `--route`
     * is passed. That needs a wrangler.jsonc/wrangler.json, and it means what
     * `--route` means: the list replaces any `routes`/`route` the deployed
     * block of the file declares.
     * When a build tool (the Vite plugin) pointed `.wrangler/deploy/config.json`
     * at a config it built, that built config is the one patched, with the
     * copy written beside it (or above the assets directory, when the config
     * sits inside that), so the deploy keeps what the build produced (its
     * entry, assets and bindings); `wranglerEnv` then has to match the
     * environment the package was built for (a build made without
     * `CLOUDFLARE_ENV` holds the top-level config and serves only an instance
     * that names no `wranglerEnv`), and is not passed to wrangler with
     * the copy. `zoneName` is the registered domain (`example.com`); a name
     * that looks like a subdomain prints a warning, not a refusal. A list of
     * plain patterns is passed as
     * `--route`, as before. wrangler's own `--zone`/`--zone-id` flags are not
     * used: they are experimental, absent from older wranglers, and cannot mix
     * zoned and plain routes.
     */
    routes: z.array(routeSchema).superRefine(refineRoutes).default([]),
    /**
     * After the deploy, remove every custom domain attached to THIS Worker that
     * its wrangler config no longer declares (`routes` entries with
     * `custom_domain: true`). wrangler attaches what the config names and never
     * detaches what it stopped naming. Off by default, because it deletes: a
     * hostname attached in the dashboard and never written into the config is
     * removed by the next apply. Needs a wrangler.jsonc/wrangler.json.
     */
    pruneCustomDomains: z.boolean().default(false),
  }),
  outputs: z.object({
    deployUrl: z.string(),
    /** The value of `deployIdVar` this apply shipped; absent when that key is unset. */
    deployId: z.string().optional(),
    /**
     * The deployed Worker's script name, parsed from wrangler's "Deployed
     * <name> triggers" confirmation. Lets dependents reference this worker
     * without repeating the name from wrangler.jsonc (e.g. cloudflare-email's
     * catchAll.workerName as `{ from, output: 'workerName' }`).
     */
    workerName: z.string(),
  }),
  async apply(config, ctx) {
    // Deploy credential: an imported instance's output (e.g. cloudflare-token's
    // tokenValue) when `apiToken` is set, else secrets.yaml. Resolved before
    // anything runs so a bad reference fails fast.
    const apiToken = config.apiToken
      ? ctx.output(config.apiToken, 'apiToken')
      : ctx.secret('CLOUDFLARE_API_TOKEN')

    if (config.deployCheck && !config.deployIdVar) {
      throw new Error(DEPLOY_CHECK_WITHOUT_ID)
    }
    //    Read before anything runs, for the same reason as the token.
    const checkHeaders = Object.fromEntries(
      Object.entries(config.deployCheck?.headers ?? {}).map(([name, value]) => [
        name,
        typeof value === 'string'
          ? value
          : ctx.secret(value.secret, { field: `deployCheck.headers.${name}` }),
      ]),
    )

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLOUDFLARE_API_TOKEN: apiToken,
      CLOUDFLARE_ACCOUNT_ID: config.accountId,
    }

    const workdir = path.resolve(ctx.projectRoot, config.workdir)

    // 1. Optional local build (assets). Inherit stdio so build output streams.
    if (config.build) {
      const buildCwd = path.resolve(ctx.projectRoot, config.build.cwd ?? config.workdir)
      console.log(
        `  Building: ${config.build.command} (in ${path.relative(ctx.projectRoot, buildCwd) || '.'})`,
      )
      execSync(config.build.command, { cwd: buildCwd, stdio: 'inherit', env })
    }

    // 2. Resolve every workerVars/workerSecrets entry BEFORE deploy so a bad
    //    reference (unknown import, missing output/secret) fails fast, without
    //    leaving a deployed-but-unconfigured worker. `resolveWorkerValue` is
    //    pure: only the wrangler calls below have side effects. --var values
    //    and secrets ship as part of `wrangler deploy` itself (step 3), so the
    //    version it creates, and the container rollout it starts, carry them;
    //    on a wrangler too old for that, secrets are pushed after the deploy
    //    (step 4), since `secret put` needs the script to exist.
    const resolvedVars = config.workerVars.map((entry) =>
      resolveWorkerValue(entry, ctx, 'workerVars'),
    )
    //    The deploy's own id, resolved here so a deploy with no id fails with
    //    every other unresolvable reference rather than at wrangler. Last,
    //    and skipped when `workerVars` already names it: a `--var` repeated
    //    twice is a value wrangler picks between, and the instance's own entry
    //    is the one that should win.
    if (config.deployIdVar && !resolvedVars.some((v) => v.name === config.deployIdVar)) {
      resolvedVars.push({
        name: config.deployIdVar,
        value: resolveDeployId(ctx.projectRoot, config.deployIdVar),
      })
    }
    const resolvedSecrets = config.workerSecrets.map((entry) =>
      resolveWorkerValue(entry, ctx, 'workerSecrets'),
    )
    const resolvedBindings = [
      ...config.r2Bindings.map((entry) => resolveR2Binding(entry, ctx)),
      ...config.bindings.map((entry) => resolveBinding(entry, ctx)),
    ]
    //    Routes, with any zone an entry reads from an import. One entry that
    //    names its zone sends the whole list through the generated config
    //    below, because `--route` has no way to say which zone a pattern is in.
    const resolvedRoutes = config.routes.map((entry) => resolveRoute(entry, ctx))
    const routesInConfig = resolvedRoutes.some(zonedRoute)

    // 2b. bindings and zoned routes: wrangler has no CLI flag for a binding
    //     identifier or for a route's zone, so patch a generated copy of the
    //     config the deploy would read and deploy with --config. Written next
    //     to the original so relative paths (main, assets dir) still resolve;
    //     comments don't survive the round-trip, but the file is throwaway
    //     (deleted after deploy).
    //
    //     "The config the deploy would read" is the package's wrangler config,
    //     or, for a package a build tool (the Vite plugin) wrote a config for
    //     and pointed `.wrangler/deploy/config.json` at, that built config:
    //     --config bypasses the pointer, so patching the source copy would ship
    //     the source's entry, assets and bindings in place of what was built.
    let generatedConfig: string | undefined
    //     With the built config, wrangler is not handed `--env`: the
    //     environment was chosen when the package was built, and the config
    //     has none of its own to select.
    let builtConfig = false
    //     The declared custom domains are read from the same parse, before the
    //     bindings are patched in and before anything deploys, so a config that
    //     cannot be read stops the apply while nothing has changed.
    let declaredDomains: string[] | undefined
    const built = builtConfigOf(workdir, config.wranglerEnv)
    if (resolvedBindings.length > 0 || routesInConfig || config.pruneCustomDomains) {
      const configPath = built ?? patchableConfigOf(workdir)
      if (!configPath) throw new Error(needsPatchableConfig(config.workdir))
      builtConfig = built !== undefined
      const parsed = readWranglerJson(configPath)
      const blockEnv = builtConfig ? undefined : config.wranglerEnv
      if (config.pruneCustomDomains) {
        declaredDomains = declaredCustomDomains(parsed, blockEnv)
      }
      if (resolvedBindings.length > 0 || routesInConfig) {
        patchBindings(parsed, resolvedBindings, blockEnv)
        if (routesInConfig) patchRoutes(parsed, resolvedRoutes, blockEnv)
        generatedConfig = generatedConfigPath(configPath, parsed)
        fs.writeFileSync(generatedConfig, JSON.stringify(parsed, null, 2))
      }
    }

    // 3. Deploy. Creates/updates the Worker script (+ assets, DO, container).
    //    --env selects the named wrangler environment (e.g. preview) so it ships
    //    a distinct worker from the same package; --name overrides the worker
    //    name (per-PR preview workers); both omitted = the package's default.
    const deployArgs = ['deploy']
    if (generatedConfig) deployArgs.push('--config', generatedConfig)
    if (config.wranglerEnv && !(builtConfig && generatedConfig)) {
      deployArgs.push('--env', config.wranglerEnv)
    }
    if (config.workerName) deployArgs.push('--name', config.workerName)
    if (config.immediateContainerRollout) deployArgs.push('--containers-rollout', 'immediate')
    if (!routesInConfig) {
      for (const route of resolvedRoutes.map(routePattern)) deployArgs.push('--route', route)
    }
    for (const { name, value } of resolvedVars) deployArgs.push('--var', `${name}:${value}`)
    //    Secrets go with the deploy when wrangler can take them (zbc#23): a
    //    `secret put` after it made a new version the containers the deploy
    //    had already rolled never saw, so a secret new in this apply reached
    //    them only on the next one.
    let secretsWithDeploy: boolean
    try {
      secretsWithDeploy = resolvedSecrets.length > 0 && deployTakesSecretsFile(workdir, env)
    } catch (e) {
      if (generatedConfig) fs.rmSync(generatedConfig, { force: true })
      throw e
    }
    console.log(
      `  Deploying via wrangler (in ${config.workdir})${config.wranglerEnv ? ` [env: ${config.wranglerEnv}]` : ''}${config.workerName ? ` [name: ${config.workerName}]` : ''}${config.immediateContainerRollout ? ' [immediate container rollout]' : ''}${resolvedRoutes.length ? ` [routes: ${resolvedRoutes.map(describeRoute).join(', ')}]` : ''}${resolvedVars.length ? ` [vars: ${resolvedVars.map((v) => v.name).join(', ')}]` : ''}${secretsWithDeploy ? ` [secrets: ${resolvedSecrets.map((v) => v.name).join(', ')}]` : ''}${resolvedBindings.length ? ` [bindings: ${resolvedBindings.map((b) => `${b.type}.${b.binding}.${b.field}→${b.value}`).join(', ')}]` : ''}`,
    )
    //    The file is JSON in a directory of its own, readable by this user
    //    alone. It cannot go over stdin (`--secrets-file /dev/stdin`): wrangler
    //    reads the path with readFileSync, which works on macOS, but node hands
    //    a child's stdin pipe over as a socket and on Linux opening that through
    //    /dev/stdin fails (ENXIO, checked on node 22). So the file exists for
    //    the length of the deploy, and goes when the deploy returns, fails,
    //    or this process is told to stop (wranglerInterruptible).
    let secretsDir: string | undefined
    const removeSecretsDir = () => {
      if (secretsDir) fs.rmSync(secretsDir, { recursive: true, force: true })
    }
    let out: string
    try {
      if (secretsWithDeploy) {
        secretsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-secrets-'))
        const secretsFile = path.join(secretsDir, 'secrets.json')
        fs.writeFileSync(
          secretsFile,
          JSON.stringify(
            Object.fromEntries(resolvedSecrets.map(({ name, value }) => [name, value])),
          ),
          { mode: 0o600 },
        )
        deployArgs.push('--secrets-file', secretsFile)
      }
      out = secretsWithDeploy
        ? await wranglerInterruptible(workdir, deployArgs, env, () => {
            removeSecretsDir()
            if (generatedConfig) fs.rmSync(generatedConfig, { force: true })
          })
        : wrangler(workdir, deployArgs, env)
    } finally {
      if (generatedConfig) fs.rmSync(generatedConfig, { force: true })
      removeSecretsDir()
    }
    // Success theater guard: wrangler can exit 0 without actually deploying
    // (the --bun incident above). Require the deploy confirmation line, and
    // capture the deployed script name from it for the workerName output.
    const deployedMatch = out.match(/Deployed\s+(\S+)\s+triggers/)
    if (!deployedMatch) {
      throw new Error(
        `wrangler deploy exited 0 but printed no "Deployed ... triggers" confirmation:\n${out}`,
      )
    }
    const workerName = deployedMatch[1]!
    // A routed worker has no workers.dev URL to print: wrangler DISABLES the
    // subdomain when routes are configured and `workers_dev` is not explicitly
    // true, and prints the routes instead. Falling back to the first route
    // keeps `deployUrl` meaning "where this worker answers" rather than going
    // empty the moment an app gets a real hostname.
    const urlMatch = out.match(/https:\/\/[^\s"',]+\.workers\.dev[^\s"',]*/)
    const deployUrl = urlMatch?.[0] ?? routeUrl(resolvedRoutes.map(routePattern))
    console.log(`  Deployed: ${deployUrl || '(URL not parsed; see wrangler output)'}`)

    // 4. Only for a wrangler without `deploy --secrets-file`: push Worker
    //    secrets after the deploy (the script must exist first). Already
    //    resolved in step 2, so a misconfigured reference never reaches this
    //    point. Value piped via stdin so it never lands in a command string or
    //    the log.
    if (!secretsWithDeploy && resolvedSecrets.length > 0) {
      console.log(
        '  This wrangler has no `deploy --secrets-file`, so secrets are pushed after the deploy: ' +
          'a container it rolled starts without a secret this apply adds, until the next apply. ' +
          'Update wrangler to upload them with the deploy.',
      )
    }
    for (const { name, value } of secretsWithDeploy ? [] : resolvedSecrets) {
      // --name and --env are mutually exclusive HERE, unlike on deploy: the
      // secret commands resolve their target through wrangler's
      // `getLegacyScriptName`, which CONCATENATES the two:
      //   args.name && args.env ? `${args.name}-${args.env}` : args.name ?? config.name
      // so passing both pushed every secret to `<workerName>-<wranglerEnv>`,
      // a script no deploy ever created. `secret put` then creates that name as
      // a DRAFT worker and exits 0, which is why it went unnoticed in
      // production twice. `--name` names the script outright, so it wins.
      const secretArgs = ['secret', 'put', name]
      if (config.workerName) secretArgs.push('--name', config.workerName)
      else if (config.wranglerEnv) secretArgs.push('--env', config.wranglerEnv)
      const secretOut = wrangler(workdir, secretArgs, env, value)
      // Same success-theater guard as the deploy above, for the same reason:
      // `secret put` exits 0 whether or not the script it targeted existed:
      // when it did not, wrangler CREATES it as a draft worker and reports
      // success. The exit code therefore says nothing about where the secret
      // landed; wrangler's own two lines do. (The value is never echoed by
      // wrangler, so quoting its output here cannot leak the secret.)
      if (!secretOut.includes(`Uploaded secret ${name}`)) {
        throw new Error(
          `wrangler secret put ${name} exited 0 but printed no "Uploaded secret ${name}" confirmation:\n${secretOut}`,
        )
      }
      // …and when wrangler names the script it wrote to, it must be the one the
      // deploy just confirmed. Two deliberate narrowings, both to fail only on
      // the real thing: checked only when the line is present (a wrangler that
      // stops printing it loses the check rather than failing every apply), and
      // only when `workerName` pins the script outright: without it the name
      // comes from the wrangler config, which is free to decorate it per
      // environment, and this would start reading as a mismatch.
      const targetMatch = config.workerName
        ? secretOut.match(/Creating the secret for the Worker "([^"]+)"/)
        : null
      if (targetMatch && targetMatch[1] !== workerName) {
        throw new Error(
          `wrangler pushed secret ${name} to Worker "${targetMatch[1]}", but the deploy created "${workerName}". The secret is on a different script than the code.`,
        )
      }
      console.log(`  Set Worker secret: ${name}`)
    }

    // 4b. Custom domains the config stopped declaring. After the deploy, so
    //     the ones it DOES declare have just been (re)attached by wrangler and
    //     the diff is against the current truth; scoped to the worker wrangler
    //     just said it deployed.
    if (declaredDomains !== undefined) {
      const live = await workerDomains<LiveCustomDomain[]>(apiToken, config.accountId, 'GET')
      const stale = undeclaredCustomDomains(declaredDomains, live, workerName)
      for (const domain of stale) {
        await workerDomains(apiToken, config.accountId, 'DELETE', domain.id)
        console.log(`  Removed custom domain ${domain.hostname} (no longer declared)`)
      }
      if (stale.length === 0) {
        console.log(
          `  Custom domains: ${declaredDomains.join(', ') || '(none declared)'}; nothing undeclared`,
        )
      }
    }

    // 5. Read the deploy id back. After any secret push: each push is a new
    //    version of the script, and the one that must answer is the last.
    const deployId = config.deployIdVar
      ? resolvedVars.find((v) => v.name === config.deployIdVar)?.value
      : undefined
    if (config.deployCheck && deployId !== undefined) {
      const origin = (config.deployCheck.origin ?? deployUrl).replace(/\/$/, '')
      if (!origin) {
        throw new Error(
          'deployCheck has nowhere to ask: wrangler printed no workers.dev URL and this instance has no `routes`. ' +
            'Set deployCheck.origin to where the Worker answers.',
        )
      }
      const url = `${origin}${config.deployCheck.path}`
      console.log(`  Waiting for ${url} to name ${deployId}`)
      const { attempts, ms } = await awaitServed({
        url,
        expected: deployId,
        headers: checkHeaders,
        timeoutMs: config.deployCheck.timeoutMs,
        intervalMs: config.deployCheck.intervalMs,
        consecutive: config.deployCheck.consecutive,
      })
      console.log(`  Served: ${deployId} (${attempts} request(s), ${Math.round(ms / 1000)}s)`)
    }

    return { deployUrl, workerName, ...(deployId !== undefined ? { deployId } : {}) }
  },
  async plan(config, ctx) {
    const token = planTokenOf(config.apiToken, ctx)
    const steps: PlanStep[] = token.standIn
      ? [{ action: 'keep', what: 'credential', why: `read with ${token.standIn}, not the apply's` }]
      : []
    const unknown = (what: string, why: string) => steps.push({ action: 'unknown', what, why })
    /** A read that failed is reported, and the rest of the plan still made. */
    const attempt = async (what: string, body: () => Promise<void>) => {
      try {
        await body()
      } catch (err) {
        unknown(what, (err as Error).message)
      }
    }
    /** Resolve as apply would. A value only an apply produces is not a fault. */
    const resolvable = <T>(what: string, resolve: () => T): T | undefined => {
      try {
        return resolve()
      } catch (err) {
        if (!isUnknownOutput(err)) throw err
        unknown(what, (err as Error).message)
        return undefined
      }
    }

    // What apply refuses before it deploys anything.
    if (config.deployCheck && !config.deployIdVar) throw new Error(DEPLOY_CHECK_WITHOUT_ID)
    for (const [name, value] of Object.entries(config.deployCheck?.headers ?? {})) {
      if (typeof value !== 'string') {
        ctx.secret(value.secret, { field: `deployCheck.headers.${name}` })
      }
    }
    for (const entry of config.workerVars) {
      const name = typeof entry === 'string' ? entry : entry.name
      resolvable(`var ${name}`, () => resolveWorkerValue(entry, ctx, 'workerVars'))
    }
    // A secret's value is never shown, so whether it is known changes no line here.
    const secretNames = config.workerSecrets.map((entry) => {
      try {
        return resolveWorkerValue(entry, ctx, 'workerSecrets').name
      } catch (err) {
        if (!isUnknownOutput(err)) throw err
        return (entry as { name: string }).name
      }
    })
    // A binding whose value is not known yet is still checked for a declaration.
    const bindings: ResolvedBinding[] = [
      ...config.r2Bindings.map(
        (entry) =>
          resolvable(`binding ${entry.binding}`, () => resolveR2Binding(entry, ctx)) ?? {
            type: 'r2_buckets',
            binding: entry.binding,
            field: 'bucket_name',
            label: 'r2Bindings',
            value: '',
          },
      ),
      ...config.bindings.map((entry) => {
        const { type, binding, field } = entry
        return (
          resolvable(`binding ${type}.${binding}.${field}`, () => resolveBinding(entry, ctx)) ?? {
            type,
            binding,
            field,
            label: 'bindings',
            value: '',
          }
        )
      }),
    ]
    for (const entry of config.routes) {
      try {
        resolveRoute(entry, ctx)
      } catch (err) {
        // A route's zone comes from an import; its pattern is what is compared.
        if (!isUnknownOutput(err)) throw err
      }
    }

    // The config a deploy reads: the one a build wrote and pointed at, when
    // there is one, else the package's own. An apply with `build` runs it first,
    // and what it will write is not there to read.
    const workdir = path.resolve(ctx.projectRoot, config.workdir)
    const built = config.build ? undefined : builtConfigOf(workdir, config.wranglerEnv)
    // A built config has its environment chosen already and no `env` blocks.
    const blockEnv = built ? undefined : config.wranglerEnv
    const wranglerConfig = built ? readWranglerJson(built) : wranglerConfigOf(workdir)
    const zoned = config.routes.some((route) => typeof route !== 'string')
    let parsed: Record<string, unknown> | undefined
    if (bindings.length > 0 || zoned || config.pruneCustomDomains) {
      const file = built ?? patchableConfigOf(workdir)
      if (file) parsed = readWranglerJson(file)
      else if (!config.build) throw new Error(needsPatchableConfig(config.workdir))
    }
    const declaredForPrune =
      config.pruneCustomDomains && parsed && !config.build
        ? declaredCustomDomains(parsed, blockEnv)
        : undefined
    if (parsed) patchBindings(parsed, bindings, blockEnv)

    const name = scriptNameOf(wranglerConfig, config.workerName, blockEnv)
    if (!name) {
      throw new Error(
        `the Worker's name can't be read: no wrangler config in ${config.workdir} names it, ` +
          'and this instance sets no workerName',
      )
    }
    const exists = await workerExists(token.token, config.accountId, name)
    const notCompared = 'code, vars, bindings, crons and Durable Object migrations are not compared'
    const runs = config.build ? 'builds and deploys' : 'deploys'
    steps.push(
      exists
        ? {
            action: 'redeploy',
            what: `Worker ${name}`,
            why: `an apply always ${runs} it; ${notCompared}`,
            every: true,
          }
        : {
            action: 'create',
            what: `Worker ${name}`,
            ...(config.build ? { why: 'an apply builds it first; a plan runs no build' } : {}),
          },
    )

    const declared = routesOfDeploy(config.routes, wranglerConfig, blockEnv)
    const patterns = declared.filter((each) => !each.customDomain).map((each) => each.pattern)
    const hosts = declared.filter((each) => each.customDomain).map((each) => each.pattern)
    const account = `/accounts/${config.accountId}`
    const script = encodeURIComponent(name)

    // Custom domains: wrangler attaches what is declared and detaches nothing.
    const attached = new Set<string>()
    const notBuilt = 'the build writes the config a deploy reads, and a plan runs no build'
    if (config.build) unknown('routes and custom domains', notBuilt)
    await attempt('custom domains', async () => {
      if (config.build) return
      if (hosts.length === 0 && !exists && !declaredForPrune) return
      const live = await workerDomains<LiveCustomDomain[]>(token.token, config.accountId, 'GET')
      for (const domain of live) {
        if (domain.service === name) attached.add(domain.hostname.toLowerCase())
      }
      for (const host of hosts) {
        const what = `custom domain ${host}`
        const held = live.find((each) => each.hostname.toLowerCase() === host.toLowerCase())
        if (!held) {
          const why = `${NOT_LISTED}; wrangler takes the hostname over from any DNS record it has`
          steps.push({ action: 'create', what, why })
        } else if (held.service === name) {
          steps.push({ action: 'keep', what, why: 'attached' })
        } else {
          steps.push({
            action: 'change',
            what,
            from: `Worker ${held.service}`,
            to: `Worker ${name}`,
          })
        }
      }
      const kept = new Set([...hosts, ...(declaredForPrune ?? [])].map((h) => h.toLowerCase()))
      for (const domain of live) {
        if (domain.service !== name || kept.has(domain.hostname.toLowerCase())) continue
        const what = `custom domain ${domain.hostname}`
        steps.push(
          declaredForPrune
            ? { action: 'delete', what, why: 'undeclared' }
            : { action: 'keep', what, why: 'declared nowhere; pruneCustomDomains is off' },
        )
      }
    })

    // Zone routes: a deploy that declares any replaces the Worker's list.
    await attempt('routes', async () => {
      if (config.build) return
      const live = exists
        ? await getResult<Array<{ pattern: string }>>(
            token.token,
            `${account}/workers/services/${script}/environments/production/routes?show_zonename=true`,
          )
        : []
      const held = live
        .map((route) => route.pattern)
        .filter((pattern) => !attached.has(pattern.toLowerCase()))
      for (const pattern of patterns) {
        steps.push(
          held.includes(pattern)
            ? { action: 'keep', what: `route ${pattern}`, why: 'live' }
            : {
                action: 'create',
                what: `route ${pattern}`,
                ...(exists ? { why: NOT_LISTED } : {}),
              },
        )
      }
      for (const pattern of held) {
        if (patterns.includes(pattern)) continue
        const what = `route ${pattern}`
        steps.push(
          patterns.length > 0
            ? {
                action: 'delete',
                what,
                why: 'wrangler replaces the list; a token without All Zones only adds',
              }
            : { action: 'keep', what, why: 'no routes are declared, so none are removed' },
        )
      }
    })

    // Secrets, by name: Cloudflare gives no value back to compare.
    await attempt('secrets', async () => {
      const live = exists
        ? (
            await getResult<Array<{ name: string }>>(
              token.token,
              `${account}/workers/scripts/${script}/secrets`,
            )
          ).map((secret) => secret.name)
        : []
      for (const secret of secretNames) {
        const what = `secret ${secret}`
        steps.push(
          live.includes(secret)
            ? {
                action: 'change',
                what,
                why: "uploaded again; whether its value differs can't be told",
                every: true,
              }
            : { action: 'create', what },
        )
      }
      for (const secret of live) {
        if (secretNames.includes(secret)) continue
        const what = `secret ${secret}`
        steps.push({ action: 'keep', what, why: 'declared nowhere; an apply leaves it' })
      }
    })

    return { steps, outputs: { workerName: name } }
  },
  async destroy(config, ctx) {
    // Resolved exactly the way `apply` resolves it. The engine applies the
    // referenced instance on demand when a destroy asks for its output, so the
    // twenty lines that used to live here (a swallowed catch around the
    // reference and a silent fall back to secrets.yaml, because destroy was
    // handed `imports: {}`) say nothing this line does not.
    const apiToken = config.apiToken
      ? ctx.output(config.apiToken, 'apiToken')
      : ctx.secret('CLOUDFLARE_API_TOKEN')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLOUDFLARE_API_TOKEN: apiToken,
      CLOUDFLARE_ACCOUNT_ID: config.accountId,
    }
    const workdir = path.resolve(ctx.projectRoot, config.workdir)
    // `wrangler delete` removes the Worker and its Durable Objects. A container
    // application is NOT removed with it: it keeps running until
    // `wrangler containers delete`. --env / --name target the same worker
    // `apply` deployed (named environment and/or per-PR preview name). Both
    // flags together are safe HERE, unlike on the secret push:
    // `getLegacyScriptName`, the helper that concatenates them, is called only
    // by wrangler's `secret` family (`put`/`delete`/`list`/`bulk` and their
    // `versions secret` twins; verified by reading wrangler 4.129.0's bundle),
    // never by `deploy` or `delete`.
    const deleteArgs = ['delete', '--force']
    if (config.wranglerEnv) deleteArgs.push('--env', config.wranglerEnv)
    if (config.workerName) deleteArgs.push('--name', config.workerName)
    const wranglerConfig = wranglerConfigOf(workdir)

    try {
      for (const line of warningsOf(wrangler(workdir, deleteArgs, env))) console.log(line)
      console.log('  Deleted Worker')
    } catch (err) {
      const said = (err as Error).message
      // wrangler's two "no such Worker" codes (10090 is the answer for a
      // service that was never deployed).
      if (/\[code: (10007|10090)\]/.test(said)) {
        console.log('  Worker is already gone')
        return
      }
      // A failed command is not a Worker still there: wrangler deletes the
      // Worker, then lists KV namespaces, which a token with no KV access
      // cannot do. So Cloudflare is asked.
      const standing = (why: string) =>
        Object.assign(new Error(`Worker was not deleted${why}\n${said}`), {
          [Symbol.for('zbc.destroy.leftStanding')]: true,
        })
      const script = scriptNameOf(wranglerConfig, config.workerName, config.wranglerEnv)
      if (!script) {
        throw standing(
          ', as far as can be told: wrangler delete failed, and no name for it could be read from the wrangler config to ask Cloudflare with.',
        )
      }
      let exists: boolean
      try {
        exists = await workerSurvives(apiToken, config.accountId, script)
      } catch (lookup) {
        throw standing(
          `, as far as can be told: asking Cloudflare whether "${script}" exists failed (${(lookup as Error).message}).`,
        )
      }
      if (exists) throw standing(`: Cloudflare still has "${script}".`)
      console.log(
        `  ⚠ Worker "${script}" is gone (Cloudflare no longer has it), though wrangler delete then failed:\n${said}`,
      )
    }

    const block = config.wranglerEnv ? wranglerConfig?.env?.[config.wranglerEnv] : wranglerConfig
    if (block?.containers?.length) {
      console.log(
        '  ⚠ A container application keeps running after its Worker is deleted: ' +
          'find it with `wrangler containers list` and remove it with `wrangler containers delete <id>`',
      )
    }
  },
})
