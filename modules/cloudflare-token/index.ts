import { createHash } from 'node:crypto'
import { z } from 'zod'
import { defineModule } from '../../src/define-module'
import type { ApplyContext, PlanStep } from '../../src/types'
import { CfError, cf } from '../cloudflare-api'

/**
 * cloudflare-token: mints scoped Cloudflare API tokens from ONE root
 * credential, so per-purpose tokens (worker deploy, DNS, R2, email) never have
 * to be clicked together in the dashboard again.
 *
 * The root credential is an ACCOUNT-OWNED token (dash → Manage Account → API
 * Tokens) holding "Account API Tokens Write", plus "Zone Read" if instances
 * name a zone in `zones` (an id needs none). It is the only Cloudflare secret at rest in secrets.yaml;
 * everything else is minted here and flows to dependents through imports.
 *
 * WHICH root is per-instance: `rootTokenSecret` names the secrets.yaml key,
 * defaulting to CLOUDFLARE_ROOT_TOKEN. One name serves a repo that mints into
 * one account; a repo that also deploys into a client's account keeps that
 * account's root under its own key and points those instances at it. "The only
 * secret at rest" is per ACCOUNT, not per repo.
 *
 * Converge semantics: the token is looked up by NAME. Missing → created (the
 * create response carries the value). Present → policies updated, then the
 * value is ROLLED. Rolling on every apply is deliberate: minted values live
 * only in memory during the apply, are persisted nowhere, and rotation is a
 * free side effect. Corollary: never hand a minted token to a human for local
 * use: it dies on the next apply. Mint a separate named token for that.
 *
 * R2 S3 credentials are a pure derivation of a token (access key id = token
 * id, secret = SHA-256 hex of the value), so instances holding R2 permissions
 * get working S3 credentials in their outputs with no extra API surface.
 *
 * Permissions are configured by permission-group NAME (exact match against
 * `GET /accounts/{id}/tokens/permission_groups`, e.g. "Workers Scripts
 * Write"). Groups scoped `com.cloudflare.api.account.zone` land on a zone
 * policy, restricted to `zones` when given (a name is resolved via GET /zones; an id is not),
 * else all zones of the account. Account-scoped groups land on an account
 * policy. Unknown names/zones are hard errors before anything mutates.
 *
 * The REST envelope is `../cloudflare-api`'s, not this module's. The private
 * copy that lived here typed `errors` as `{message: string}`, the exact claim
 * the seam's header documents as false, and the reason a `{code, error}`
 * failure used to arrive as a bare `HTTP 403`. Note this module's token comes
 * from secrets.yaml rather than an import, so `resolveApiToken` does not apply
 * to it; only `cf` does.
 */

/** How the engine marks "this output exists only after an apply" (ADR-0029). */
const UNKNOWN_OUTPUT = Symbol.for('zbc.plan.unknownOutput')

export interface PermissionGroup {
  id: string
  name: string
  scopes: string[]
}

interface Policy {
  effect: 'allow'
  permission_groups: Array<{ id: string }>
  resources: Record<string, unknown>
}

/**
 * Split resolved permission groups into an account policy and a zone policy.
 * Zone-scoped groups (scope `com.cloudflare.api.account.zone`) attach to the
 * given zone ids, or, with none given, to all zones of the account via the
 * nested resource form. Pure; exported for tests.
 */
export function buildPolicies(
  accountId: string,
  groups: PermissionGroup[],
  zoneIds: string[],
): Policy[] {
  const zoneScoped = groups.filter((g) => g.scopes.includes('com.cloudflare.api.account.zone'))
  const accountScoped = groups.filter((g) => !zoneScoped.includes(g))
  const policies: Policy[] = []
  if (accountScoped.length > 0) {
    policies.push({
      effect: 'allow',
      permission_groups: accountScoped.map((g) => ({ id: g.id })),
      resources: { [`com.cloudflare.api.account.${accountId}`]: '*' },
    })
  }
  if (zoneScoped.length > 0) {
    const resources: Record<string, unknown> =
      zoneIds.length > 0
        ? Object.fromEntries(zoneIds.map((id) => [`com.cloudflare.api.account.zone.${id}`, '*']))
        : {
            [`com.cloudflare.api.account.${accountId}`]: {
              'com.cloudflare.api.account.zone.*': '*',
            },
          }
    policies.push({
      effect: 'allow',
      permission_groups: zoneScoped.map((g) => ({ id: g.id })),
      resources,
    })
  }
  return policies
}

/**
 * R2's S3-compatible credentials are derived, not issued: access key id is the
 * token id, secret access key is the SHA-256 hex of the token value.
 */
export function deriveS3Credentials(
  tokenId: string,
  tokenValue: string,
): { s3AccessKeyId: string; s3SecretAccessKey: string } {
  return {
    s3AccessKeyId: tokenId,
    s3SecretAccessKey: createHash('sha256').update(tokenValue).digest('hex'),
  }
}

/**
 * A granted READ permission group, and the call that proves the minted token
 * may actually exercise it.
 *
 * Read groups only, and that is the whole design. One project's token carried
 * `D1 Read` and `D1 Write` and was refused by D1 with error 10000 about five
 * seconds after it was minted; write does not imply read on Cloudflare, so a
 * write-only grant has no safe probe here: asking anyway would fail forever on
 * a token that is working perfectly. What is left for that case is
 * the account-owned token verify (see `readinessProbes`), which is a weaker claim,
 * honestly weaker: measured across three trials on 2026-08-15 it answered 200
 * at 112/111/202 ms while the scope-gated call was still refusing at
 * 1621/610/808 ms.
 *
 * Only account-scoped groups are here. A zone-scoped probe needs a zone id, and
 * the zone ids this apply resolved are not in its outputs.
 *
 * Extending it is adding a line. A permission with no line simply contributes
 * no probe: the table is allowed to be incomplete, and never wrong.
 */
/*
 * A Map rather than an object literal, for one reason: a permission name is
 * untrusted input as far as this lookup is concerned, and `{}[name]` finds
 * `Object.prototype`'s keys. A permission called `constructor` would hit a real
 * function and probe a nonsense path, breaking the promise made just above,
 * that a permission with no entry contributes no probe. A Map has no prototype
 * chain to fall through, and its `get` returns `undefined` honestly, which is
 * also what `noUncheckedIndexedAccess` wants to see checked.
 */
const READ_PROBES = new Map<string, (accountId: string) => string>([
  ['D1 Read', (id) => `/accounts/${id}/d1/database`],
  ['Workers Scripts Read', (id) => `/accounts/${id}/workers/scripts`],
  ['Workers KV Storage Read', (id) => `/accounts/${id}/storage/kv/namespaces`],
  ['Workers R2 Storage Read', (id) => `/accounts/${id}/r2/buckets`],
  ['Account Settings Read', (id) => `/accounts/${id}`],
  ['Zone Read', () => `/zones?per_page=1`],
])

/**
 * The calls that prove a minted token usable, given what it was granted.
 *
 * Falls back to verifying the token when nothing granted has a probe, the
 * weakest honest proof, and still better than none: it catches a token id the
 * API does not yet acknowledge. Pure; exported for tests.
 */
export function readinessProbes(
  permissions: readonly string[],
  accountId: string,
): Array<{ permission: string; path: string }> {
  const probes = permissions.flatMap((permission) => {
    const build = READ_PROBES.get(permission)
    return build === undefined ? [] : [{ permission, path: build(accountId) }]
  })
  // `/accounts/{id}/tokens/verify`, not `/user/tokens/verify`: this module
  // creates ACCOUNT-owned tokens (`POST /accounts/{id}/tokens`), and the
  // user-scoped verify is a different endpoint for a different kind of token.
  return probes.length > 0
    ? probes
    : [{ permission: 'token authentication', path: `/accounts/${accountId}/tokens/verify` }]
}

/** Every group a declared permission name denotes, and all the account offers. */
async function resolveGroups(
  rootToken: string,
  config: { accountId: string; permissions: readonly string[] },
): Promise<{ groups: PermissionGroup[]; available: PermissionGroup[] }> {
  const available = await cf<PermissionGroup[]>(
    rootToken,
    'GET',
    `/accounts/${config.accountId}/tokens/permission_groups`,
  )
  // A permission NAME can denote more than one group. Cloudflare publishes
  // several of them twice ("Access: Apps and Policies Write" exists both
  // account-scoped and zone-scoped), and `find` silently took whichever came
  // first in the API's ordering. That produced a token holding the permission
  // at the WRONG resource level: granted on every zone, absent at the account,
  // so `POST /accounts/{id}/access/apps` answered 403 while the dashboard
  // showed the permission plainly present. Cost an apply to find.
  //
  // Every match is granted. `buildPolicies` already splits them by scope, so
  // the account-scoped variant lands on the account policy and the zone-scoped
  // one on the zone policy, which is exactly what picking that permission in
  // the dashboard does. Naming a permission means naming it wherever it lives;
  // there is no way for an instance to express "only the zone-scoped half",
  // and no case yet where that distinction was the intent.
  const groups = config.permissions.flatMap((name) => {
    const matches = available.filter((g) => g.name === name)
    if (matches.length === 0) {
      throw new Error(
        `Permission group "${name}" not found. Available: ${available.map((g) => g.name).join(', ')}`,
      )
    }
    return matches
  })
  return { groups, available }
}

/** The id of one `zones` entry. Only a name costs a call. */
async function resolveZone(
  rootToken: string,
  zone: string | { id: string } | { from: string; output: string },
  i: number,
  ctx: Pick<ApplyContext, 'output'>,
): Promise<string> {
  if (typeof zone !== 'string') {
    return 'id' in zone ? zone.id : ctx.output(zone, `zones[${i}]`)
  }
  let found: Array<{ id: string; name: string }>
  try {
    found = await cf<Array<{ id: string; name: string }>>(
      rootToken,
      'GET',
      `/zones?name=${encodeURIComponent(zone)}`,
    )
  } catch (err) {
    if (!(err instanceof CfError)) throw err
    throw new Error(
      `Could not look up zone "${zone}" by name: ${err.message}\n` +
        `  Looking a zone up needs "Zone Read" on the root token. A root that only creates tokens does not have it: ` +
        `give the zone by id instead, \`zones: [{ id: '<zone id>' }]\`, or \`{ from, output }\` into a cloudflare-zone instance's \`zoneId\`.`,
      { cause: err },
    )
  }
  const match = found[0]
  if (!match) throw new Error(`Zone "${zone}" not found (root token needs "Zone Read")`)
  return match.id
}

/** A policy as this module writes it or as Cloudflare lists it. */
interface HeldPolicy {
  effect: string
  permission_groups: Array<{ id: string; name?: string }>
  resources: Record<string, unknown>
}

const stable = (value: unknown): string =>
  typeof value !== 'object' || value === null
    ? JSON.stringify(value)
    : JSON.stringify(
        Object.entries(value)
          .toSorted(([a], [b]) => a.localeCompare(b))
          .map(([key, each]) => [key, stable(each)]),
      )

/** A resource of a policy, in words. */
function describeResource(key: string, value: unknown): string {
  const zone = /^com\.cloudflare\.api\.account\.zone\.([^.*]+)$/.exec(key)?.[1]
  if (zone) return `zone ${zone}`
  if (/^com\.cloudflare\.api\.account\.[^.]+$/.test(key)) {
    return typeof value === 'object' ? 'every zone of the account' : 'the account'
  }
  return key
}

/**
 * Each permission on each resource, one entry apiece, so that how they are
 * grouped into policies (Cloudflare's to choose) is not read as a difference.
 */
function grantsOf(policies: HeldPolicy[], names: Map<string, string>): Map<string, string> {
  const grants = new Map<string, string>()
  for (const policy of policies) {
    for (const group of policy.permission_groups) {
      for (const [key, value] of Object.entries(policy.resources)) {
        const name = names.get(group.id) ?? group.name ?? group.id
        const denied = policy.effect === 'allow' ? '' : ` (${policy.effect})`
        grants.set(
          `${policy.effect} ${group.id} ${key} ${stable(value)}`,
          `"${name}" on ${describeResource(key, value)}${denied}`,
        )
      }
    }
  }
  return grants
}

/** A token as Cloudflare lists it. */
interface ListedToken {
  id: string
  name: string
  policies?: HeldPolicy[]
  status?: string
  condition?: { request_ip?: { in?: string[]; not_in?: string[] } }
  expires_on?: string
  not_before?: string
}

/**
 * What a token holds that an apply's update, the name and the policies alone,
 * does not send. Cloudflare's reference lists each as optional there and does
 * not say what becomes of one left out.
 */
function unsentBy(token: ListedToken): string[] {
  const restricted = Object.values(token.condition?.request_ip ?? {}).some((list) => list?.length)
  return [
    ...(restricted ? ['an IP restriction'] : []),
    ...(token.expires_on ? ['an expiry'] : []),
    ...(token.not_before ? ['a start date'] : []),
    ...(token.status && token.status !== 'active' ? [`the status "${token.status}"`] : []),
  ]
}

/** Account-owned token with the given name, if any. Single page by design:
 * an account approaching 500 tokens has bigger problems than this lookup. */
async function findTokenByName(
  rootToken: string,
  accountId: string,
  name: string,
): Promise<ListedToken | undefined> {
  const tokens = await cf<ListedToken[]>(
    rootToken,
    'GET',
    `/accounts/${accountId}/tokens?per_page=500`,
  )
  return tokens.find((t) => t.name === name)
}

export const cloudflareTokenModule = defineModule({
  name: 'cloudflare-token',
  configSchema: z.object({
    /** Cloudflare account id (not a secret; it's in every dashboard URL). */
    accountId: z.string(),
    /** Token name: the converge identity. One instance per name. */
    tokenName: z.string(),
    /**
     * Permission-group names, exactly as the CF API lists them (e.g. "Workers
     * Scripts Write", "DNS Write"). Resolved to ids at apply; unknown names
     * are a hard error listing what the API actually offers.
     */
    permissions: z.array(z.string()).nonempty(),
    /**
     * The zones zone-scoped permission groups are restricted to. Omit to grant
     * them on all zones of the account.
     *
     * An entry is a zone name, `{ id }`, or `{ from, output }` into an imported
     * instance's output (a `cloudflare-zone`'s `zoneId`). A name is resolved
     * via GET /zones, which the root token can only do if it also holds "Zone
     * Read". A root that can create tokens and nothing else cannot, and three
     * consumers with such a root left this unset, minting tokens that cover
     * every zone. The id forms need no lookup.
     */
    zones: z
      .array(
        z.union([
          z.string(),
          z.object({ id: z.string() }),
          z.object({ from: z.string(), output: z.string() }),
        ]),
      )
      .default([]),
    /**
     * Which secrets.yaml key holds the root credential this instance mints
     * from. Defaults to CLOUDFLARE_ROOT_TOKEN: one name is enough until a repo
     * has to mint into two Cloudflare accounts (its own and a client's), at
     * which point both roots live in the same environment under different keys
     * and each instance names the one it belongs to.
     */
    rootTokenSecret: z.string().default('CLOUDFLARE_ROOT_TOKEN'),
  }),
  outputs: z.object({
    tokenId: z.string(),
    /** The live token value. In memory only, rolled on every apply. */
    tokenValue: z.string(),
    /** R2 S3-compatible credentials derived from the token (meaningful only
     * when the token carries R2 permissions; harmless otherwise). */
    s3AccessKeyId: z.string(),
    s3SecretAccessKey: z.string(),
  }),
  /**
   * The two outputs that are credentials. `rotates: 'each-apply'` is this
   * module's whole discipline stated where the engine can act on it: the value
   * is rolled every apply, so it must reach its dependents in memory and land
   * nowhere else: not in an error the engine prints, not in `zbc apply
   * --json`.
   *
   * `tokenId` and `s3AccessKeyId` are deliberately absent: an id names the
   * credential, it is not the credential, and redacting it would cost the
   * operator the one field that lets them find the token in the dashboard.
   */
  secretOutputs: {
    tokenValue: { rotates: 'each-apply' },
    s3SecretAccessKey: { rotates: 'each-apply' },
  },
  async apply(config, ctx) {
    const rootToken = ctx.secret(config.rootTokenSecret)

    // 1. Resolve permission names → group ids. Fail fast before any mutation.
    const { groups } = await resolveGroups(rootToken, config)

    // 2. Resolve zones → ids (only when zone scoping is requested). An id or a
    //    reference is taken as given; only a name costs a call.
    const zoneIds = await Promise.all(
      config.zones.map((zone, i) => resolveZone(rootToken, zone, i, ctx)),
    )

    const policies = buildPolicies(config.accountId, groups, zoneIds)

    // 3. Converge by name: create (value comes back once, on creation) or
    //    update policies + roll the value so this apply holds a live secret.
    const existing = await findTokenByName(rootToken, config.accountId, config.tokenName)
    let tokenId: string
    let tokenValue: string
    if (!existing) {
      const created = await cf<{ id: string; value: string }>(
        rootToken,
        'POST',
        `/accounts/${config.accountId}/tokens`,
        { name: config.tokenName, policies },
      )
      tokenId = created.id
      tokenValue = created.value
      console.log(`  Created token "${config.tokenName}" (${tokenId})`)
    } else {
      tokenId = existing.id
      await cf(rootToken, 'PUT', `/accounts/${config.accountId}/tokens/${tokenId}`, {
        name: config.tokenName,
        policies,
      })
      tokenValue = await cf<string>(
        rootToken,
        'PUT',
        `/accounts/${config.accountId}/tokens/${tokenId}/value`,
        {},
      )
      console.log(`  Converged token "${config.tokenName}" (${tokenId}), value rolled`)
    }

    return { tokenId, tokenValue, ...deriveS3Credentials(tokenId, tokenValue) }
  },
  /**
   * Reads with the root, since only it lists the account's tokens, and behind a
   * key broker those reads are all the root can be asked for. No value is made,
   * so an importer of `tokenValue` is told it exists only after an apply.
   */
  async plan(config, ctx) {
    const rootToken = ctx.secret(config.rootTokenSecret)
    const { groups, available } = await resolveGroups(rootToken, config)
    const zoneIds: string[] = []
    let zoneUnknown: string | undefined
    for (const [i, zone] of config.zones.entries()) {
      try {
        zoneIds.push(await resolveZone(rootToken, zone, i, ctx))
      } catch (err) {
        if (!(err instanceof Error) || !(UNKNOWN_OUTPUT in err)) throw err
        zoneUnknown = err.message
      }
    }
    const existing = await findTokenByName(rootToken, config.accountId, config.tokenName)
    const what = `token "${config.tokenName}"`
    if (!existing) {
      return { steps: [{ action: 'create', what, to: config.permissions.join(', ') }] }
    }

    const steps: PlanStep[] = [
      { action: 'change', what: `${what} value`, why: 'rolled on every apply', every: true },
    ]
    if (zoneUnknown !== undefined || existing.policies === undefined) {
      steps.push({
        action: 'unknown',
        what: `${what} policies`,
        why: zoneUnknown ?? 'Cloudflare listed the token without them',
      })
    } else {
      const names = new Map(available.map((g) => [g.id, g.name]))
      const wanted = grantsOf(buildPolicies(config.accountId, groups, zoneIds), names)
      const held = grantsOf(existing.policies, names)
      for (const [key, grant] of wanted) {
        if (!held.has(key)) steps.push({ action: 'create', what: `permission ${grant}` })
      }
      for (const [key, grant] of held) {
        if (!wanted.has(key)) steps.push({ action: 'delete', what: `permission ${grant}` })
      }
      if (steps.length === 1) {
        steps.push({ action: 'keep', what: `${what} policies`, why: 'as declared' })
      }
    }
    const unsent = unsentBy(existing)
    if (unsent.length > 0) {
      steps.push({
        action: 'unknown',
        what: `${what} restrictions`,
        why: `it has ${unsent.join(', ')}, which an apply's update does not send; Cloudflare does not say whether that keeps it`,
      })
    }
    return { steps, outputs: { tokenId: existing.id, s3AccessKeyId: existing.id } }
  },
  /**
   * A minted Cloudflare token authenticates before it can act, and the window
   * is seconds wide. The engine holds this token's outputs at every `imports`
   * edge until the probe below passes, so a dependent module's first call with
   * it is never the one that discovers this.
   *
   * The probe runs as the MINTED token, not as the root: the root's own
   * permissions are irrelevant to whether the new one works, and probing with
   * it would pass instantly and prove nothing.
   */
  ready: {
    proves: 'the minted token can exercise the read permissions it was granted',
    timeoutMs: 30_000,
    intervalMs: 2_000,
    async probe(outputs, config) {
      for (const { permission, path } of readinessProbes(config.permissions, config.accountId)) {
        try {
          await cf(outputs.tokenValue, 'GET', path)
        } catch (err) {
          // Which grant is still being refused is the fact the operator needs,
          // and `cf`'s message carries only the path. A token refused on one of
          // several grants is the interesting case: it reads as working.
          throw new Error(
            `"${permission}" refused: ${err instanceof Error ? err.message : String(err)}`,
            { cause: err },
          )
        }
      }
    },
  },
  async destroy(config, ctx) {
    const rootToken = ctx.secret(config.rootTokenSecret)
    const existing = await findTokenByName(rootToken, config.accountId, config.tokenName)
    if (!existing) {
      console.log(`  Token "${config.tokenName}" already absent`)
      return
    }
    await cf(rootToken, 'DELETE', `/accounts/${config.accountId}/tokens/${existing.id}`)
    console.log(`  Deleted token "${config.tokenName}" (${existing.id})`)
  },
})
