import { z } from 'zod'
import { assertCanStore } from '../../src/context'
import { defineModule } from '../../src/define-module'
import type { ApplyContext } from '../../src/types'
import { cf } from '../cloudflare-api'
import {
  buildPolicies as buildScopedPolicies,
  deriveS3Credentials,
  type PermissionGroup,
} from '../cloudflare-token'

/**
 * cloudflare-stored-token: a Cloudflare API token minted ONCE and kept in
 * secrets.yaml, for a holder that is not an apply.
 *
 * `cloudflare-token` rolls its value on every apply and keeps none of them,
 * which is right when the apply itself is the only user: a value that lives in
 * memory cannot go stale in a file. It is wrong for a token something else
 * holds: a laptop, a job in another repository, a reader that must keep
 * working between applies. Rolling it there is an outage. Two projects each
 * wrote this module for that case, both shelling out to `sops` because a
 * module had no way to store a secret.
 *
 * So the two halves are split (ADR-0023):
 *
 * - `zbc run <env> <instance> mint` creates the token and stores it.
 * - `zbc run <env> <instance> rotate --yes` re-applies the policies and rolls
 *   the value; what was stored stops working at once.
 * - `apply` creates and rolls nothing. It reads the stored keys and proves
 *   they still work, so a token revoked in the dashboard is found on an apply
 *   and not by its holder.
 *
 * It emits no credential. A holder reads the keys `store` names.
 *
 * Minting needs a root token (an account-owned token with "Account API Tokens
 * Write"), read from `rootTokenSecret` in secrets.yaml or, failing that, from
 * an environment variable of the same name. The second exists so the root can
 * stay out of an environment whose other readers should not hold it: `apply`
 * never needs it.
 */

interface Policy {
  effect: 'allow'
  permission_groups: Array<{ id: string }>
  resources: Record<string, unknown>
}

const BUCKET_RESOURCE = (accountId: string, bucket: string) =>
  `com.cloudflare.edge.r2.bucket.${accountId}_default_${bucket}`

const configSchema = z
  .object({
    /** Cloudflare account id (not a secret). */
    accountId: z.string(),
    /** The token's name in the account: the converge identity. */
    tokenName: z.string().min(1),
    /**
     * Permission-group NAMES granted on the account (or, for zone-scoped
     * groups, on `zoneIds`, else every zone), as `cloudflare-token` takes them.
     */
    permissions: z.array(z.string()).default([]),
    /** Zone ids that zone-scoped `permissions` are restricted to. */
    zoneIds: z.array(z.string()).default([]),
    /**
     * Permission groups granted on named R2 buckets and nothing else: a reader
     * of one bucket should not be able to list the account's others.
     */
    buckets: z
      .object({
        names: z.array(z.string()).nonempty(),
        permissions: z.array(z.string()).nonempty(),
      })
      .optional(),
    /**
     * The secrets.yaml keys the token is kept under. Store the value, or the
     * pair of S3 keys R2 derives from it (access key = token id, secret =
     * sha256 of the value), or all three.
     */
    store: z
      .object({
        tokenValue: z.string().min(1).optional(),
        s3AccessKeyId: z.string().min(1).optional(),
        s3SecretAccessKey: z.string().min(1).optional(),
      })
      .refine(
        (s) => Boolean(s.tokenValue) || Boolean(s.s3AccessKeyId && s.s3SecretAccessKey),
        'store the token value, or both S3 keys',
      ),
    /** The key holding the root token that mints. Read by the actions only. */
    rootTokenSecret: z.string().default('CLOUDFLARE_ROOT_TOKEN'),
  })
  .superRefine((config, ctx) => {
    if (config.permissions.length === 0 && config.buckets === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['permissions'],
        message: 'a token with no permissions and no buckets can do nothing: declare one of them',
      })
    }
    if (!config.store.tokenValue && config.buckets === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['store'],
        message:
          'storing only the S3 keys leaves apply nothing to check them against: declare `buckets`, or store `tokenValue` too',
      })
    }
  })
type Config = z.infer<typeof configSchema>

/** The account, zone and bucket policies the declaration asks for. Pure; exported for tests. */
export function buildPolicies(config: Config, available: PermissionGroup[]): Policy[] {
  const resolve = (name: string): PermissionGroup[] => {
    const matches = available.filter((g) => g.name === name)
    if (matches.length === 0) {
      throw new Error(
        `Permission group "${name}" not found. Available: ${available.map((g) => g.name).join(', ')}`,
      )
    }
    return matches
  }
  const policies: Policy[] = buildScopedPolicies(
    config.accountId,
    config.permissions.flatMap(resolve),
    config.zoneIds,
  )
  if (config.buckets) {
    policies.push({
      effect: 'allow',
      permission_groups: config.buckets.permissions.flatMap(resolve).map((g) => ({ id: g.id })),
      resources: Object.fromEntries(
        config.buckets.names.map((b) => [BUCKET_RESOURCE(config.accountId, b), '*']),
      ),
    })
  }
  return policies
}

/** What goes into secrets.yaml for one token id and value. Pure; exported for tests. */
export function storedValues(
  config: Config,
  tokenId: string,
  tokenValue: string,
): Record<string, string> {
  const s3 = deriveS3Credentials(tokenId, tokenValue)
  const out: Record<string, string> = {}
  if (config.store.tokenValue) out[config.store.tokenValue] = tokenValue
  if (config.store.s3AccessKeyId) out[config.store.s3AccessKeyId] = s3.s3AccessKeyId
  if (config.store.s3SecretAccessKey) out[config.store.s3SecretAccessKey] = s3.s3SecretAccessKey
  return out
}

/**
 * The one call this module makes that is not the Cloudflare API: listing a
 * bucket with the derived S3 keys, which is the only proof they work when the
 * token's own value was not stored. An object so a test can replace it.
 */
export const s3Probe = {
  async list(opts: {
    accountId: string
    bucket: string
    accessKeyId: string
    secretAccessKey: string
  }): Promise<void> {
    const client = new Bun.S3Client({
      accessKeyId: opts.accessKeyId,
      secretAccessKey: opts.secretAccessKey,
      bucket: opts.bucket,
      endpoint: `https://${opts.accountId}.r2.cloudflarestorage.com`,
      region: 'auto',
    })
    await client.list({ maxKeys: 1 })
  },
}

/** Prove the stored credential works, by the call its holder will make. Returns the token id. */
async function check(config: Config, read: (key: string) => string): Promise<string> {
  if (config.store.tokenValue) {
    const verified = await cf<{ id: string; status: string }>(
      read(config.store.tokenValue),
      'GET',
      `/accounts/${config.accountId}/tokens/verify`,
    )
    if (verified.status !== 'active') {
      throw new Error(`token "${config.tokenName}" is ${verified.status}`)
    }
    return verified.id
  }
  // The schema guarantees both S3 keys and `buckets` on this branch.
  const accessKeyId = read(config.store.s3AccessKeyId as string)
  const secretAccessKey = read(config.store.s3SecretAccessKey as string)
  for (const bucket of config.buckets?.names ?? []) {
    await s3Probe.list({ accountId: config.accountId, bucket, accessKeyId, secretAccessKey })
  }
  return accessKeyId
}

/** Timing of the wait after a mint or a roll. An object so a test need not wait. */
export const settle = { timeoutMs: 60_000, intervalMs: 3_000 }

/** A new or rolled token is refused for some seconds after Cloudflare returns it. */
async function untilWorks(config: Config, values: Record<string, string>): Promise<void> {
  const deadline = Date.now() + settle.timeoutMs
  for (;;) {
    try {
      await check(config, (key) => values[key] ?? '')
      return
    } catch (err) {
      if (Date.now() >= deadline) {
        throw new Error(
          `token "${config.tokenName}" is stored but still refused after ${Math.round(settle.timeoutMs / 1000)}s: ${(err as Error).message}`,
          { cause: err },
        )
      }
      await new Promise((resolve) => setTimeout(resolve, settle.intervalMs))
    }
  }
}

function rootToken(config: Config, ctx: ApplyContext): string {
  const token = ctx.secrets[config.rootTokenSecret] || process.env[config.rootTokenSecret]
  if (!token) {
    throw new Error(
      `minting "${config.tokenName}" needs ${config.rootTokenSecret}: an account-owned token with ` +
        '"Account API Tokens Write", in this environment\'s secrets.yaml or in the environment of this command.',
    )
  }
  return token
}

async function resolvePolicies(config: Config, root: string): Promise<Policy[]> {
  const available = await cf<PermissionGroup[]>(
    root,
    'GET',
    `/accounts/${config.accountId}/tokens/permission_groups`,
  )
  return buildPolicies(config, available)
}

async function findToken(config: Config, root: string) {
  const tokens = await cf<Array<{ id: string; name: string }>>(
    root,
    'GET',
    `/accounts/${config.accountId}/tokens?per_page=500`,
  )
  return tokens.find((t) => t.name === config.tokenName)
}

/**
 * Store every key, then prove the token works. Stored first: the value exists
 * nowhere else, and a wait that times out must not be what loses it.
 */
async function storeAndProve(
  config: Config,
  ctx: ApplyContext,
  tokenId: string,
  tokenValue: string,
): Promise<void> {
  const values = storedValues(config, tokenId, tokenValue)
  for (const [key, value] of Object.entries(values)) {
    try {
      await ctx.storeSecret(key, value)
    } catch (err) {
      throw new Error(
        `token "${config.tokenName}" has a new value and storing ${key} failed: ${(err as Error).message}\n` +
          '  That value is not kept anywhere else. Fix what stopped the write, then run the rotate action (with --yes).',
        { cause: err },
      )
    }
  }
  await untilWorks(config, values)
}

/** Why an apply refuses a token whose keys are not all stored, or undefined. */
function notMinted(config: Config, secrets: Record<string, string>): string | undefined {
  const keys = Object.values(config.store).filter((key): key is string => Boolean(key))
  const missing = keys.filter((key) => !secrets[key])
  if (missing.length === 0) return undefined
  return (
    `token "${config.tokenName}" is not minted: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} missing from secrets.yaml. ` +
    'An apply does not mint it. Run `zbc run <env> <this instance> mint` and commit secrets.yaml.'
  )
}

/** The plan of a token an apply would refuse. */
const applyFails = (why: string) => ({
  steps: [{ action: 'unknown' as const, what: 'an apply would fail', why, applyFails: true }],
})

export const cloudflareStoredTokenModule = defineModule({
  name: 'cloudflare-stored-token',
  configSchema,
  outputs: z.object({
    tokenName: z.string(),
    /** Not a secret: it names the token, and is the S3 access key id. */
    tokenId: z.string(),
  }),
  async apply(config, ctx) {
    const missing = notMinted(config, ctx.secrets)
    if (missing) throw new Error(missing)
    const tokenId = await check(config, (key) => ctx.secret(key))
    console.log(`  Token "${config.tokenName}" (${tokenId}) works; not rolled`)
    return { tokenName: config.tokenName, tokenId }
  },
  /** An apply changes nothing here; it fails when the stored keys do not work. */
  async plan(config, ctx) {
    const what = `token "${config.tokenName}"`
    const missing = notMinted(config, ctx.secrets)
    if (missing) return applyFails(missing)
    // Only the token's value can be proved by a read: S3 keys take an S3 call.
    if (!config.store.tokenValue) {
      return {
        steps: [
          { action: 'keep', what, why: 'an apply changes nothing; its S3 keys are not checked' },
        ],
      }
    }
    try {
      const tokenId = await check(config, (key) => ctx.secret(key))
      return {
        steps: [{ action: 'keep', what, why: 'stored and working; an apply does not roll it' }],
        outputs: { tokenName: config.tokenName, tokenId },
      }
    } catch (err) {
      return applyFails((err as Error).message)
    }
  },
  actions: {
    mint: {
      description:
        'Create the token and store it in secrets.yaml under the keys `store` names; refuses if a token of this name exists',
      async run(config, ctx) {
        // Before Cloudflare is asked: a value with nowhere to go must not be made.
        assertCanStore(ctx)
        const root = rootToken(config, ctx)
        const policies = await resolvePolicies(config, root)
        if (await findToken(config, root)) {
          throw new Error(
            `Token "${config.tokenName}" already exists, and Cloudflare does not show an existing token's value. ` +
              'Run the rotate action (with --yes) to replace it; what holds the old value stops working at once.',
          )
        }
        const created = await cf<{ id: string; value: string }>(
          root,
          'POST',
          `/accounts/${config.accountId}/tokens`,
          { name: config.tokenName, policies },
        )
        await storeAndProve(config, ctx, created.id, created.value)
        console.log(`  Created token "${config.tokenName}" (${created.id}), stored and verified`)
      },
    },
    rotate: {
      description:
        "Re-apply the token's policies and roll its value; the stored value stops working at once",
      irreversible: true,
      async run(config, ctx) {
        // Before Cloudflare is asked: a value with nowhere to go must not be made.
        assertCanStore(ctx)
        const root = rootToken(config, ctx)
        const policies = await resolvePolicies(config, root)
        const existing = await findToken(config, root)
        if (!existing) {
          throw new Error(`Token "${config.tokenName}" does not exist. Run the mint action.`)
        }
        await cf(root, 'PUT', `/accounts/${config.accountId}/tokens/${existing.id}`, {
          name: config.tokenName,
          policies,
        })
        const value = await cf<string>(
          root,
          'PUT',
          `/accounts/${config.accountId}/tokens/${existing.id}/value`,
          {},
        )
        await storeAndProve(config, ctx, existing.id, value)
        console.log(`  Rolled token "${config.tokenName}" (${existing.id}), stored and verified`)
      },
    },
  },
})
