// The two questions every module used to answer for itself.
//
// "What is this secret" was written seventeen times, in two spellings that
// disagree about what absent means (`!value`, which calls an empty string
// missing, and `=== undefined`, which does not). "What did the instance I
// imported emit" was written six times, and the copies differed in whether a
// non-string counted, whether an empty string counted, and which of the three
// distinct failures they could tell apart.
//
// Both live here now, and `ApplyContext` is how a module reaches them. The
// wording of the three `output` failures is `cloudflare-api`'s `resolveRef`
// verbatim: a missing import and a missing output are both silently
// `undefined` otherwise, and an apply that carries `Bearer undefined` fails
// much later, at a Cloudflare 403 that reads like a permissions problem.
//
// Runs under the CLI and under a consumer's own bun. Pure (no I/O, no
// runtime-specific globals), which is what lets it be tested as a value.

import type {
  ApplyContext,
  ApplyContextInput,
  OutputOptions,
  OutputRef,
  SecretOptions,
  StoreWhere,
} from './types'

/** `ctx.secret`, over a plain secrets record. */
export function resolveSecret(
  secrets: Record<string, string>,
  key: string,
  opts: SecretOptions = {},
): string {
  const raw = secrets[key]
  const subject =
    opts.field === undefined ? `Secret "${key}"` : `${opts.field} needs secret "${key}", which`
  if (raw === undefined) {
    throw new Error(`${subject} is missing from this environment's secrets.yaml`)
  }
  // `KEY:` with nothing after it parses to null, and that is the most natural
  // spelling of the intentionally blank placeholder `allowBlank` exists for,
  // so it means what `KEY: ""` means rather than a different failure. The
  // coercion also keeps the return type honest: without it, a module that asked
  // for a string gets `null` and finds out somewhere much further downstream.
  const value = raw === null ? '' : raw
  if (value === '' && !opts.allowBlank) {
    throw new Error(`${subject} is empty in this environment's secrets.yaml`)
  }
  return value
}

/**
 * `ctx.output`, over a plain imports record.
 *
 * The three messages are the whole value of this function: `field` says which
 * line of the instance file to look at, and the three cases are told apart
 * because they have three different fixes.
 *
 * `ref` is typed loosely on purpose. A zod-inferred config marks both halves
 * optional in some spellings, and the checks have to run at runtime regardless:
 * a `from` naming an instance that is not imported is a real failure mode and
 * nothing in the type system is catching it here.
 */
export function resolveOutput(
  ref: OutputRef,
  imports: Record<string, unknown>,
  field: string,
  opts: OutputOptions = {},
): string {
  const value = resolveOutputValue(ref, imports, field)
  if (typeof value !== 'string') {
    // Not "doesn't emit it": it does, and that message sent the reader to the
    // emitting module to add an output that is already there. The fix is at
    // this end: the string rule is `output`'s, not the edge's.
    throw new Error(
      `${field} references output "${ref.output}" on instance "${ref.from}", which emits ` +
        `${describeType(value)}, not a string; read it with ctx.outputValue instead`,
    )
  }
  if (value === '' && !opts.allowBlank) {
    throw new Error(
      `${field} references output "${ref.output}" on instance "${ref.from}", which doesn't emit it`,
    )
  }
  return value
}

/**
 * `ctx.outputValue`: the same edge, without the string rule.
 *
 * Outputs were strings because every consumer of one (a worker secret, a
 * wrangler binding field, a `--var`) is a string. But an output is whatever
 * the emitting module's `outputsSchema` says it is, and varnick's
 * `client-account` emits `nameServers: string[]` annotated "Ticket 05 consumes
 * this": a value that could not cross an imports edge at all, so the consuming
 * instance re-derived it from the provider.
 *
 * Absent is still absent: `undefined` and `null` are the same "doesn't emit
 * it" failure `output` reports, with the same three messages. What is gone is
 * only the type check and the blank rule: `0`, `false` and `''` are values a
 * module asked for, and there is no `allowBlank` here because there is nothing
 * for it to mean.
 */
export function resolveOutputValue(
  ref: OutputRef,
  imports: Record<string, unknown>,
  field: string,
): unknown {
  if (!ref.from || !ref.output) {
    throw new Error(`${field} must name both an instance (\`from\`) and an output (\`output\`)`)
  }
  const outputs = imports[ref.from]
  if (outputs === undefined) {
    throw new Error(
      `${field} references instance "${ref.from}", which is not in this instance's imports`,
    )
  }
  const value = (outputs as Record<string, unknown> | null)?.[ref.output]
  if (value === undefined || value === null) {
    throw new Error(
      `${field} references output "${ref.output}" on instance "${ref.from}", which doesn't emit it`,
    )
  }
  return value
}

/** "a number", "an array": what the reader has to look at to fix the ref. */
function describeType(value: unknown): string {
  if (Array.isArray(value)) return 'an array'
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`
}

/**
 * The mark on the error of a delete that was not made, on a resource that still
 * stands ([ADR-0028](../../../../../docs/adr/0028-a-destroy-says-what-it-left-standing.md)).
 * A module puts it on itself, inline, so that it needs nothing from the engine
 * a project may hold an older copy of.
 */
const LEFT_STANDING = Symbol.for('zbc.destroy.leftStanding')
/** The mark on a context from a CLI that knows what to do with `LEFT_STANDING`. */
const HANDLES_LEFT_STANDING = Symbol.for('zbc.destroy.handlesLeftStanding')

/** Whether `err` is a module saying its resource is still there. */
export function isLeftStanding(err: unknown): err is Error {
  return err instanceof Error && (err as unknown as Record<symbol, unknown>)[LEFT_STANDING] === true
}

/**
 * Whether the CLI that built `ctx` clears an ephemeral instance past a delete
 * left standing. One from before ADR-0028 lets the error fail the apply.
 */
export function handlesLeftStanding(ctx: ApplyContextInput): boolean {
  return (ctx as unknown as Record<symbol, unknown>)[HANDLES_LEFT_STANDING] === true
}

/** The context the engine hands a module: the three fields plus the two rules. */
export function createApplyContext(input: ApplyContextInput): ApplyContext {
  const context: ApplyContext = {
    secrets: input.secrets,
    imports: input.imports,
    projectRoot: input.projectRoot,
    secret(key, opts) {
      return resolveSecret(input.secrets, key, opts)
    },
    output(ref, field, opts) {
      return resolveOutput(ref, input.imports, field, opts)
    },
    outputValue(ref, field) {
      return resolveOutputValue(ref, input.imports, field)
    },
    storeSecret: storeSecretOver(input),
  }
  return Object.assign(context, { [HANDLES_LEFT_STANDING]: true })
}

/** A secrets.yaml key: what sops, a shell and an env var can all spell. */
const SECRET_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/
/** A directory name and nothing else: no separator, no `..`. */
const ENVIRONMENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * `ctx.storeSecret`, over whatever writer the engine supplied.
 *
 * With no writer this is an apply, a destroy or a probe, and the refusal is the
 * point: see `ApplyContext.storeSecret`. The key and the value are checked
 * before the writer is asked, so a typo does not become a line in an encrypted
 * file that then has to be found and removed.
 */
export function storeSecretOver(
  input: ApplyContextInput,
): (key: string, value: string, where?: StoreWhere) => Promise<void> {
  const store = async (key: string, value: string, where?: StoreWhere): Promise<void> => {
    if (!input.storeSecret) {
      throw new Error(
        `ctx.storeSecret("${key}") was called outside an action. A secret is stored only by ` +
          '`zbc run <env> <instance> <action>`: an apply runs in CI, where a changed secrets.yaml is lost, ' +
          'and must be safe to run twice. Move the mint into an action and let apply read the stored key.',
      )
    }
    if (!SECRET_KEY.test(key)) {
      throw new Error(
        `ctx.storeSecret: "${key}" is not a secrets.yaml key (letters, digits and underscores, not starting with a digit)`,
      )
    }
    if (typeof value !== 'string' || value === '') {
      throw new Error(`ctx.storeSecret("${key}") was given no value to store`)
    }
    if (where !== undefined && !ENVIRONMENT_NAME.test(where.environment ?? '')) {
      throw new Error(
        `ctx.storeSecret("${key}"): "${String(where.environment)}" is not an environment name (a directory under environments/)`,
      )
    }
    await input.storeSecret(key, value, where)
    // Another environment's secret is not one this run can read.
    if (where === undefined) input.secrets[key] = value
  }
  // The mark is the writer's, not this wrapper's: with none behind it (an
  // apply, or a CLI from before actions stored anything) nothing can be stored,
  // here or elsewhere, and a module asking first must be told so.
  return input.storeSecret
    ? Object.assign(store, { [STORES_IN_ENVIRONMENT]: true })
    : Object.assign(store, { [STORES_NOTHING]: true })
}

/**
 * The mark on a `storeSecret` that honours `{ environment }`.
 *
 * The context is built by the CLI that is running, from the engine it carries,
 * while the module calling `storeSecret` is the project's vendored one. A CLI
 * from before the third argument existed drops it without a word: the secret
 * lands in the environment being run and the module reports the one it named.
 * So a function that takes the argument says so, with a registered symbol
 * because the two copies of this file do not share a module scope.
 */
const STORES_IN_ENVIRONMENT = Symbol.for('zbc.storeSecret.environment')
/** The mark on a `storeSecret` with no writer behind it: every call throws. */
const STORES_NOTHING = Symbol.for('zbc.storeSecret.none')

/**
 * Whether `ctx.storeSecret(key, value, { environment })` will reach that
 * environment. A module that kills a credential before storing its replacement
 * asks this first, while the old one still works.
 */
export function canStoreInEnvironment(ctx: ApplyContext): boolean {
  return (ctx.storeSecret as unknown as Record<symbol, unknown>)[STORES_IN_ENVIRONMENT] === true
}

/**
 * Whether `ctx.storeSecret` can store at all. False in an apply, a destroy and
 * a probe, and in an action run by a CLI from before actions could store: the
 * call would throw, after the provider has already answered.
 */
export function canStoreSecret(ctx: ApplyContext): boolean {
  return (ctx.storeSecret as unknown as Record<symbol, unknown>)[STORES_NOTHING] !== true
}

/**
 * Throw unless a secret about to be minted can be stored where it is meant to
 * go. Called before the provider is asked for anything: a credential shown
 * once, or a rotation that kills the old one, must not be made by a run that
 * has nowhere to put the result.
 */
export function assertCanStore(ctx: ApplyContext, environment?: string): void {
  if (!canStoreSecret(ctx)) {
    throw new Error(
      'this run cannot store a secret: the zbc CLI running it is older than the engine vendored in ' +
        'this project (or this is not `zbc run`). Run it with the version .zbc-vendor.json records: ' +
        '`bunx @zabaca/zbc@<that version> run …`. Nothing was created or rotated.',
    )
  }
  if (environment !== undefined && !canStoreInEnvironment(ctx)) {
    throw new Error(
      `the secret is to be stored in the ${environment} environment, and ${OLD_CLI_STORE} ` +
        'Nothing was created or rotated.',
    )
  }
}

/** What to run instead, said the same way wherever the old CLI is caught. */
export const OLD_CLI_STORE =
  'the zbc CLI running this is older than the engine vendored in this project and cannot store a ' +
  'secret into another environment. Run it with the version .zbc-vendor.json records: ' +
  '`bunx @zabaca/zbc@<that version> run …`.'

/**
 * A `storeSecret` from a CLI that drops `{ environment }`, made to say so.
 *
 * By the time it is called the secret has usually been shown once already, so
 * it is not thrown away: it is stored where that CLI can store it, and the
 * error says where that was.
 */
function refusingEnvironment(
  inner: (key: string, value: string) => Promise<void>,
): (key: string, value: string, where?: StoreWhere) => Promise<void> {
  return async (key, value, where) => {
    await inner(key, value)
    if (where === undefined) return
    throw new Error(
      `ctx.storeSecret("${key}"): ${OLD_CLI_STORE}\n  The value was stored under ${key} in the ` +
        `environment being run, NOT in "${where.environment}". Move it there by hand.`,
    )
  }
}

/**
 * Upgrade whatever a caller passed into a full context, leaving one that is
 * already full: the engine's destroy context resolves imports on demand, and
 * rebuilding it here would throw that away.
 *
 * `defineModule` calls this on every `apply`/`destroy`, so a module body may
 * assume the methods exist no matter who invoked it.
 */
export function ensureApplyContext(ctx: ApplyContextInput | ApplyContext): ApplyContext {
  const candidate = ctx as ApplyContext
  if (typeof candidate.secret !== 'function' || typeof candidate.output !== 'function') {
    return createApplyContext(ctx)
  }
  // A full context from before `outputValue` existed: a consumer's own harness,
  // or an engine one step behind this file. It is still a real context with its
  // own `output`, so the missing method is ADDED rather than the whole thing
  // rebuilt: rebuilding would discard a lazy `output` and silently reinstate the
  // `imports: {}` behaviour that on-demand resolution replaced.
  if (typeof candidate.outputValue !== 'function') {
    return {
      ...candidate,
      outputValue: (ref, field) => resolveOutputValue(ref, candidate.imports, field),
      storeSecret: candidate.storeSecret ?? storeSecretOver(candidate),
    }
  }
  // The same, one release on: a full context from before `storeSecret`.
  if (typeof candidate.storeSecret !== 'function') {
    return { ...candidate, storeSecret: storeSecretOver(candidate) }
  }
  // A full context whose `storeSecret` predates `{ environment }`: an older CLI
  // running this newer engine. Left alone it would file the secret in the wrong
  // environment and say nothing.
  if (canStoreSecret(candidate) && !canStoreInEnvironment(candidate)) {
    return { ...candidate, storeSecret: refusingEnvironment(candidate.storeSecret) }
  }
  return candidate
}
