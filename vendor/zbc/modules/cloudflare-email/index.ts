import { z } from 'zod'
import { defineModule } from '../../src/define-module'
import type { ApplyContext, PlanStep } from '../../src/types'
import {
  type ApiTokenSource,
  apiTokenFor,
  apiTokenSchema,
  CfError,
  cf,
  type CfOptions,
  tokenScopeHint,
} from '../cloudflare-api'
// Reached through the namespace: an older `cloudflare-api` beside this module
// then costs it the plan and not the apply, where a named import would not load.
import * as cloudflareApi from '../cloudflare-api'

/**
 * cloudflare-email: provisions Cloudflare Email Service (public beta) for a
 * domain: outbound sending (SPF/DKIM/DMARC/bounce-MX auto-provisioned) and/or
 * inbound routing (literal rules + catch-all → forward / worker / drop).
 *
 * Unlike the `cloudflare` module (which shells out to wrangler), this module
 * calls the Cloudflare REST API directly: wrangler has no surface for Email
 * Routing / Email Sending onboarding. Same turso-style shape: token from
 * ctx.secret, idempotent list→create everywhere, console.log progress.
 *
 * Operational caveats (beta):
 * - Email Sending requires a Workers Paid plan (403/10105 = not entitled).
 * - The API token needs Email Routing Rules Edit + Zone Settings Edit (the
 *   routing enable/settings/DNS endpoints live under generic Zone Settings) +
 *   DNS Edit on the zone, and Email Sending Edit + Email Routing Addresses
 *   Edit on the account (10000 "Authentication error" = missing scope).
 * - `forward` targets must be verified destination addresses; verification is
 *   a manual email click. apply creates the address (which sends the email)
 *   and fails with instructions: click the link, re-run apply.
 * - Outbound cap 5 MiB per message; rate limits are unpublished. Pilot before
 *   pointing high-volume projects at it.
 * - Sending onboarding adds an SPF record; if the (sub)domain already has one,
 *   merge them manually: two SPF records break SPF evaluation entirely.
 *
 * Destroy, for an instance with `enableRouting` (one without it asks nothing of
 * routing): it deletes the `zbc:` rules of the addresses it declares and resets
 * the catch-all if it declares one. Another `zbc:` rule on the domain is
 * another instance's, or an address since taken out of the config: it is left
 * and named. Routing is one switch for the whole zone, so it is turned off only
 * when no enabled rule and no enabled catch-all is left, WHOEVER made it,
 * because someone's mail depends on a rule made by hand as much as on one of
 * ours. Otherwise it stays on, what still uses it is named, and that is a
 * success. If what is left cannot be listed, it is not turned off and the
 * destroy fails. A second destroy finds routing off and leaves it, or looks
 * again and turns it off if the last user has gone.
 *
 * Two things rely on routing with no rule to show for it, and the API does not
 * tell: a Worker that sends from a zone with Email Routing and no Email Sending,
 * and routing records edited to point at another provider, which Cloudflare
 * deletes with its own. So turning it off says so.
 */

/**
 * Named per-code guidance for this module's calls, the one genuinely
 * per-module part of a Cloudflare failure, and the reason `CfOptions.hints`
 * exists. Everything else about the envelope (the base URL, the error shapes,
 * the non-JSON guard, the typed throw) is `../cloudflare-api`'s.
 */
const optsFor = (source: ApiTokenSource | undefined): CfOptions => ({
  hints: {
    10000: tokenScopeHint(
      source,
      'a scope; it needs: ' +
        'Zone → Email Routing Rules: Edit, Zone → Zone Settings: Edit (the routing ' +
        'enable/settings/DNS endpoints live under generic Zone Settings), Zone → DNS: Edit, ' +
        'Account → Email Sending: Edit, Account → Email Routing Addresses: Edit',
    ),
    10105:
      `failed: the account is not entitled to Email Sending (10105). ` +
      `Email Sending requires a Workers Paid plan; upgrade the account, then re-run zbc apply.`,
  },
})

/**
 * A worker name: either a literal script name, or a `{ from, output }`
 * reference into an imported instance's outputs (e.g. the cloudflare module
 * emits `workerName`). References make the coupling refactor-safe: a rename
 * in wrangler.jsonc flows through automatically, and a typo'd instance or
 * output is a hard error at apply time instead of a dangling routing rule.
 */
const workerRefSchema = z.union([
  z.string(),
  z.object({
    /** Instance name; must be listed in this instance's `imports`. */
    from: z.string(),
    /** Which output of that instance holds the worker name. */
    output: z.string(),
  }),
])

type WorkerRef = z.infer<typeof workerRefSchema>

/** Resolve a worker-name entry to its literal string. */
function resolveWorkerName(ref: WorkerRef, ctx: ApplyContext, fieldName: string): string {
  if (typeof ref === 'string') return ref
  return ctx.output(ref, fieldName)
}

/** A routing rule action target. */
const addressSchema = z.object({
  /** Local part only; the domain comes from config.domain. */
  localPart: z.string(),
  action: z.enum(['forward', 'worker']),
  /** forward: a verified destination address (email). */
  destination: z.string().optional(),
  /** worker: the script name, literal or `{ from, output }` import reference. */
  workerName: workerRefSchema.optional(),
})

const catchAllSchema = z.object({
  action: z.enum(['worker', 'forward', 'drop']),
  /** worker: the script name, literal or `{ from, output }` import reference. */
  workerName: workerRefSchema.optional(),
  destination: z.string().optional(),
})

interface RoutingRule {
  id: string
  name?: string
  enabled: boolean
  matchers: Array<{ type: string; field?: string; value?: string }>
  actions: Array<{ type: string; value?: string[] }>
}

interface SendingSubdomain {
  tag: string
  name: string
  enabled: boolean
}

/** Managed-rule marker so destroy only removes rules this module created. */
const RULE_PREFIX = 'zbc:'

const isCatchAll = (rule: RoutingRule): boolean =>
  rule.matchers?.some((matcher) => matcher.type === 'all') === true

/** The address a rule routes, when it names one. */
const addressOf = (rule: RoutingRule): string | undefined =>
  rule.matchers?.find((matcher) => matcher.type === 'literal')?.value

/** Every entry of a list Cloudflare pages; 50 is the most these two give at once. */
async function listAll<T>(token: string, path: string, OPTS: CfOptions, filter = ''): Promise<T[]> {
  const all: T[] = []
  for (let page = 1; page <= 100; page++) {
    const query = `per_page=50&page=${page}${filter}`
    const batch = await cf<T[]>(token, 'GET', `${path}?${query}`, undefined, OPTS)
    all.push(...batch)
    if (batch.length < 50) return all
  }
  throw new Error('the listing did not end after 100 pages')
}

/** Every routing rule in the zone; the catch-all is one of them. */
const listRules = (token: string, zoneId: string, OPTS: CfOptions): Promise<RoutingRule[]> =>
  listAll(token, `/zones/${zoneId}/email/routing/rules`, OPTS)

/**
 * What in the zone still uses routing, each by name: every enabled rule and an
 * enabled catch-all. Only what says it is disabled is taken to be.
 */
async function routingUsers(
  token: string,
  zoneId: string,
  /** Rules this run has deleted, in case the listing trails the delete. */
  deleted: Set<string>,
  OPTS: CfOptions,
): Promise<string[]> {
  const rules = await listRules(token, zoneId, OPTS)
  const catchAll = await cf<RoutingRule>(
    token,
    'GET',
    `/zones/${zoneId}/email/routing/rules/catch_all`,
    undefined,
    OPTS,
  )
  const users = rules
    .filter((rule) => !isCatchAll(rule) && rule.enabled !== false && !deleted.has(rule.id))
    .map((rule) => {
      const address = addressOf(rule)
      return `rule ${rule.name || rule.id}${address ? ` (${address})` : ''}`
    })
  if (catchAll.enabled !== false) {
    const actions = (catchAll.actions ?? []).map((a) => [a.type, ...(a.value ?? [])].join(' → '))
    users.push(`the catch-all${actions.length ? ` (${actions.join(', ')})` : ''}`)
  }
  return users
}

/**
 * The zone statuses that name a fault. `unlocked` is not one: Cloudflare's docs
 * call unlocked records correctly configured.
 */
const BROKEN_ROUTING = new Set(['unconfigured', 'misconfigured', 'misconfigured/locked'])

/** A mail server of Email Routing's own. */
const ROUTING_MX = /\.mx\.cloudflare\.net\b/

/**
 * Say which of Email Routing's DNS records are still on the domain after a
 * destroy. Disabling routing takes the zone's own; whether it takes the ones
 * `apply` provisions for a sub-domain is not documented, so the zone is read
 * rather than guessed at. A report only: nothing here is removed.
 */
async function reportRoutingDns(
  token: string,
  zoneId: string,
  domain: string,
  turnedOff: boolean,
  OPTS: CfOptions,
): Promise<void> {
  try {
    const records = await cf<Array<{ type: string; name: string; content: string }>>(
      token,
      'GET',
      `/zones/${zoneId}/dns_records?name=${encodeURIComponent(domain)}&per_page=100`,
      undefined,
      OPTS,
    )
    const left = records.filter((record) => ROUTING_MX.test(record.content))
    if (left.length === 0) return
    console.log(
      turnedOff
        ? `  ⚠ Email Routing records still in DNS, which this destroy does not remove:`
        : `  Email Routing records on ${domain} stay in DNS, since routing was not turned off:`,
    )
    for (const { type, name, content } of left) console.log(`      ${type} ${name} ${content}`)
  } catch (err) {
    console.log(
      `  ⚠ Could not read whether routing DNS records are left on ${domain}: ${(err as Error).message}`,
    )
  }
}

function ruleAction(
  entry: { action: string; destination?: string; workerName?: WorkerRef },
  ctx: ApplyContext,
  fieldName: string,
): { type: string; value?: string[] } {
  if (entry.action === 'forward') {
    if (!entry.destination) throw new Error(`${fieldName}: action "forward" requires a destination`)
    return { type: 'forward', value: [entry.destination] }
  }
  if (entry.action === 'worker') {
    if (!entry.workerName) throw new Error(`${fieldName}: action "worker" requires a workerName`)
    return { type: 'worker', value: [resolveWorkerName(entry.workerName, ctx, fieldName)] }
  }
  return { type: 'drop' }
}

// ── Reading, shared by apply and plan ─────────────────────────────────────

/** Said of a "create" read off a list that no read by name can check. */
const NOT_LISTED = 'none listed, though one this token may not see reads the same'

/** The domain's onboarding for sending, when it has one. */
async function findSendingDomain(
  token: string,
  zoneId: string,
  domain: string,
  OPTS: CfOptions,
): Promise<SendingSubdomain | undefined> {
  const subdomains = await cf<SendingSubdomain[]>(
    token,
    'GET',
    `/zones/${zoneId}/email/sending/subdomains`,
    undefined,
    OPTS,
  )
  return subdomains.find((s) => s.name === domain)
}

/** The zone's Email Routing settings; `status` is `ready` when all is well. */
const readRoutingSettings = (token: string, zoneId: string, OPTS: CfOptions) =>
  cf<{ enabled?: boolean; status?: string }>(
    token,
    'GET',
    `/zones/${zoneId}/email/routing`,
    undefined,
    OPTS,
  )

const isOn = (settings: { enabled?: boolean; status?: string }): boolean =>
  settings.enabled === true || settings.status === 'ready'

async function routingIsOn(token: string, zoneId: string, OPTS: CfOptions): Promise<boolean> {
  return isOn(await readRoutingSettings(token, zoneId, OPTS))
}

/** What Cloudflare says of a subdomain's routing records. */
type SubdomainRouting =
  | { state: 'there' }
  /** `codes` as Cloudflare names them, such as `mx.missing`; none where it names nothing. */
  | { state: 'missing'; codes: string[] }
  | { state: 'unread'; why: string }

/** What `GET email/routing/dns` holds: records, and where it names them, what is wrong. */
interface RoutingDnsAnswer {
  records: Array<Record<string, unknown>>
  errors: Array<{ code?: unknown; missing?: Record<string, unknown> }> | undefined
}

const isObjectList = (list: unknown): list is any[] =>
  Array.isArray(list) && list.every((entry) => !!entry && typeof entry === 'object')

/**
 * Read either shape of that answer. A plain array is the records; the zone's
 * apex answers so. A subdomain answers `{ errors, records }`, where `records`
 * is what it SHOULD have, there or not, and `errors` names each one it lacks
 * (`{ code: 'mx.missing', missing: record }`; `null` when it lacks none).
 * A record or an error that is not an object is a shape this does not read.
 */
function readRoutingDns(answer: unknown): RoutingDnsAnswer | undefined {
  if (isObjectList(answer)) return { records: answer, errors: undefined }
  const { records, errors } = (answer ?? {}) as { records?: unknown; errors?: unknown }
  if (!isObjectList(records) || (errors !== null && !isObjectList(errors))) return undefined
  return { records, errors: errors ?? [] }
}

const unreadRouting = (what: string): SubdomainRouting => ({
  state: 'unread',
  why: `Cloudflare's answer about them ${what}, so whether they are there is not known`,
})

function judgeSubdomainRouting(answer: unknown): SubdomainRouting {
  const read = readRoutingDns(answer)
  if (!read) return unreadRouting('is in a shape this does not read')

  const mx = read.records.filter((r) => r.type === 'MX')
  const hasMx = mx.length > 0
  // A plain array says nothing of what is missing: its MX records are all there is to go by.
  if (read.errors === undefined) {
    if (!hasMx) return { state: 'missing', codes: [] }
    return mx.every((r) => ROUTING_MX.test(String(r.content)))
      ? { state: 'there' }
      : unreadRouting('lists an MX record that is not Email Routing’s')
  }

  if (read.errors.length === 0)
    return hasMx ? { state: 'there' } : unreadRouting('names no MX record')
  const codes = [...new Set(read.errors.map((e) => String(e.code ?? 'an unnamed error')))]
  const missing = read.errors.some((e) => e.missing || String(e.code).endsWith('.missing'))
  return missing ? { state: 'missing', codes } : unreadRouting(`reports ${codes.join(', ')}`)
}

/**
 * Whether a subdomain has its routing records. Some API versions only expose
 * subdomain enrollment by POST and answer 404 here, which needs them too.
 */
async function readSubdomainRouting(
  token: string,
  zoneId: string,
  domain: string,
  OPTS: CfOptions,
): Promise<SubdomainRouting> {
  try {
    const answer = await cf<unknown>(
      token,
      'GET',
      `/zones/${zoneId}/email/routing/dns?subdomain=${encodeURIComponent(domain)}`,
      undefined,
      OPTS,
    )
    return judgeSubdomainRouting(answer)
  } catch (err) {
    if (err instanceof CfError && err.status === 404) return { state: 'missing', codes: [] }
    throw err
  }
}

async function findDestination(
  token: string,
  accountId: string,
  email: string,
  OPTS: CfOptions,
): Promise<{ email: string; verified?: string | null } | undefined> {
  // The list's `verified` filter defaults to true (Cloudflare's API schema), so
  // an address is not absent until the unverified have been asked for too.
  for (const filter of ['', '&verified=false']) {
    const addresses = await listAll<{ email: string; verified?: string | null }>(
      token,
      `/accounts/${accountId}/email/routing/addresses`,
      OPTS,
      filter,
    )
    const found = addresses.find((a) => a.email.toLowerCase() === email.toLowerCase())
    if (found) return found
  }
  return undefined
}

const notVerified = (email: string): string =>
  `Destination address ${email} is not verified yet. Cloudflare has emailed it a ` +
  `verification link; click it, then re-run zbc apply.`

/** Every address this instance forwards to. */
function forwardTargets(config: {
  addresses: Array<{ action: string; destination?: string }>
  catchAll?: { action: string; destination?: string }
}): string[] {
  const targets = new Set<string>()
  for (const a of config.addresses) {
    if (a.action === 'forward' && a.destination) targets.add(a.destination)
  }
  if (config.catchAll?.action === 'forward' && config.catchAll.destination) {
    targets.add(config.catchAll.destination)
  }
  return [...targets]
}

const findRule = (rules: RoutingRule[], email: string): RoutingRule | undefined =>
  rules.find(
    (r) =>
      r.name === `${RULE_PREFIX}${email}` ||
      r.matchers.some((m) => m.type === 'literal' && m.value === email),
  )

/** The rule an apply writes for an address. */
function addressRule(email: string, action: { type: string; value?: string[] }) {
  return {
    name: `${RULE_PREFIX}${email}`,
    enabled: true,
    matchers: [{ type: 'literal', field: 'to', value: email }],
    actions: [action],
  }
}

function catchAllRule(action: { type: string; value?: string[] }) {
  return {
    name: `${RULE_PREFIX}catch-all`,
    enabled: true,
    matchers: [{ type: 'all' }],
    actions: [action],
  }
}

/** What a rule does with mail, in words: what a plan compares and shows. */
function describeRule(rule: {
  name?: string
  enabled?: boolean
  matchers?: Array<{ type: string; field?: string; value?: string }>
  actions?: Array<{ type: string; value?: string[] }>
}): string {
  // Which mail, too: a rule can keep its name while its address is edited.
  const matchers = (rule.matchers ?? []).map((m) =>
    m.type === 'all' ? 'all mail' : `mail ${m.field ?? m.type} ${m.value ?? ''}`,
  )
  const actions = (rule.actions ?? []).map((a) =>
    a.value?.length ? `${a.type} → ${a.value.join(', ')}` : a.type,
  )
  const off = rule.enabled === false ? ', off' : ''
  return `${matchers.join(' and ') || 'no matcher'}: ${actions.join('; ') || 'no action'}${off} (named ${rule.name || 'nothing'})`
}

/**
 * Ensure a forward destination exists and is verified. Creating an address
 * triggers Cloudflare's verification email; verification itself is a manual
 * click we cannot automate, so fail with instructions and let the operator
 * re-run apply.
 */
async function ensureDestinationVerified(
  token: string,
  accountId: string,
  email: string,
  OPTS: CfOptions,
): Promise<void> {
  const existing = await findDestination(token, accountId, email, OPTS)
  if (existing?.verified) return
  if (!existing) {
    await cf(token, 'POST', `/accounts/${accountId}/email/routing/addresses`, { email }, OPTS)
    console.log(`  Created destination address ${email}; verification email sent`)
  }
  throw new Error(notVerified(email))
}

/** Recorded in outputs when the API carried no status for a record. */
const UNREPORTED = 'unreported'

/** One record as the Sending API returned it, plus how it should be labelled. */
export interface SendingDnsReading {
  /** `MX cf-bounce.example.com`: what a warning prints. */
  key: string
  /** The status Cloudflare reported, or `null` when it reported none. */
  status: string | null
}

/**
 * Read one DNS record of a Sending or a Routing answer.
 *
 * The API is beta and its field names have moved, so this reads defensively,
 * but the defensiveness stops at the LABEL. `type` and `name` fall back to
 * placeholders because a wrong guess there only mislabels a line. `status` does
 * not fall back at all: it returns `null` when the API carried none, because the
 * previous `?? 'unknown'` produced a string the caller then compared against
 * active|verified|locked, failed, and printed as `Sending DNS pending`.
 *
 * That turned "I could not find the field" into a claim about the customer's
 * DNS. On one zone it fired on all four records (MX, SPF, DKIM, DMARC) every
 * apply, while every record resolved correctly and the domain published
 * `p=reject`, under which unaligned mail is refused rather than delivered. Mail
 * was flowing the whole time. Absence and failure are different answers and only
 * one of them is about DNS.
 */
export function readSendingDnsRecord(
  record: Record<string, unknown>,
  domain: string,
): SendingDnsReading {
  const reported = record.status ?? record.state
  return {
    key: `${String(record.type ?? 'record')} ${String(record.name ?? domain)}`,
    status: reported === undefined || reported === null ? null : String(reported),
  }
}

/** A status Cloudflare reports for a record that is live and serving. */
const LIVE = new Set(['active', 'verified', 'locked'])

export interface SendingDnsVerdict {
  /** Reported as something other than live. A real warning. */
  pending: SendingDnsReading[]
  /** Carried no status. The module's blind spot, not a fact about the zone. */
  unreported: SendingDnsReading[]
}

export function classifySendingDns(readings: SendingDnsReading[]): SendingDnsVerdict {
  return {
    pending: readings.filter((r) => r.status !== null && !LIVE.has(r.status)),
    unreported: readings.filter((r) => r.status === null),
  }
}

/**
 * The zone id, however this instance chose to say it.
 *
 * A name costs one `GET /zones?name=` and needs Zone Read on the token; an id
 * or a reference costs nothing. Resolved ONCE per apply and per destroy,
 * because a dozen endpoint templates read it.
 */
async function zoneIdFor(
  config: { zone?: string; zoneId?: string | { from: string; output: string } },
  ctx: Pick<ApplyContext, 'output'>,
  token: string,
  opts: CfOptions,
): Promise<string> {
  if (config.zoneId !== undefined) {
    return typeof config.zoneId === 'string' ? config.zoneId : ctx.output(config.zoneId, 'zoneId')
  }
  const name = config.zone as string
  const zones = await cf<Array<{ id: string; name: string }>>(
    token,
    'GET',
    `/zones?name=${encodeURIComponent(name)}`,
    undefined,
    opts,
  )
  const zone = zones[0]
  if (!zone) {
    throw new Error(
      `Zone "${name}" not found: either it is not in this Cloudflare account, or the token lacks Zone Read. ` +
        'Give `zoneId` instead to skip the lookup.',
    )
  }
  return zone.id
}

export const cloudflareEmailModule = defineModule({
  name: 'cloudflare-email',
  configSchema: z
    .object({
      /** Cloudflare account id (dashboard URL, not a secret). */
      accountId: z.string(),
      /** Where the token comes from when it is not CLOUDFLARE_API_TOKEN; see `apiTokenSchema`. */
      apiToken: apiTokenSchema.optional(),
      /**
       * Zone id of the apex zone (e.g. cedarpad.com's zone): the id itself, or
       * `{ from, output }` into an imported `cloudflare-zone` instance's `zoneId`,
       * so a zone this environment creates is not pasted back in by hand.
       */
      zoneId: z.union([z.string(), z.object({ from: z.string(), output: z.string() })]).optional(),
      /**
       * The same zone BY NAME (`example.com`), in place of `zoneId`: an id is the
       * one value an instance file cannot derive, so it was the one an operator
       * copied out of a dashboard. Resolved with `GET /zones?name=` and the token
       * this module already holds, which then needs Zone Read as well. Exactly
       * one of `zone` and `zoneId` is required.
       */
      zone: z.string().min(1).optional(),
      /** Email domain: the zone apex or a subdomain of it (e.g. mail.cedarpad.com). */
      domain: z.string(),
      /** Onboard the domain for outbound sending (SPF/DKIM/DMARC/bounce-MX). */
      enableSending: z.boolean().default(true),
      /** Enable inbound routing (MX records) + rules below. */
      enableRouting: z.boolean().default(false),
      /** Catch-all rule for the domain. Omit to leave catch-all untouched. */
      catchAll: catchAllSchema.optional(),
      /** Literal-address rules (localPart @ domain). */
      addresses: z.array(addressSchema).default([]),
    })
    .superRefine((config, ctx) => {
      // Exactly one. Two spellings that can disagree is a bug that only shows
      // up as email provisioned into the wrong zone.
      const given = [config.zone, config.zoneId].filter((x) => x !== undefined).length
      if (given !== 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['zoneId'],
          message: 'exactly one of `zoneId` (an id or a reference) and `zone` (a name) is required',
        })
      }
    }),
  outputs: z.object({
    sendingEnabled: z.boolean(),
    routingEnabled: z.boolean(),
    /** DNS record name+type → status (e.g. "MX mail.cedarpad.com": "active"). */
    dnsStatus: z.record(z.string()),
    /** Full email addresses with literal rules. */
    addresses: z.array(z.string()),
    accountId: z.string(),
    domain: z.string(),
  }),
  async apply(config, ctx) {
    const token = apiTokenFor(config.apiToken, ctx)
    const OPTS = optsFor(config.apiToken)

    const { accountId, domain } = config
    const zoneId = await zoneIdFor(config, ctx, token, OPTS)
    const dnsStatus: Record<string, string> = {}
    let sendingEnabled = false
    let routingEnabled = false

    // ── 1. Outbound sending: onboard the (sub)domain, surface DNS status ────
    if (config.enableSending) {
      let sub = await findSendingDomain(token, zoneId, domain, OPTS)
      if (sub) {
        console.log(`  Sending: ${domain} already onboarded`)
      } else {
        sub = await cf<SendingSubdomain>(
          token,
          'POST',
          `/zones/${zoneId}/email/sending/subdomains`,
          { name: domain },
          OPTS,
        )
        console.log(`  Sending: onboarded ${domain} (SPF/DKIM/DMARC/bounce-MX auto-provisioned)`)
      }
      sendingEnabled = true

      // DNS record verification status. Field names are beta-era; read
      // defensively and record whatever type/name/status the API returns.
      try {
        const dns = await cf<unknown>(
          token,
          'GET',
          `/zones/${zoneId}/email/sending/subdomains/${sub.tag}/dns`,
          undefined,
          OPTS,
        )
        const records: Array<Record<string, unknown>> = Array.isArray(dns)
          ? (dns as Array<Record<string, unknown>>)
          : (((dns as Record<string, unknown>)?.['records'] as Array<Record<string, unknown>>) ??
            [])
        const readings = records.map((r) => readSendingDnsRecord(r, domain))
        const verdict = classifySendingDns(readings)
        for (const r of readings) dnsStatus[r.key] = r.status ?? UNREPORTED
        for (const r of verdict.pending) {
          console.log(`  ⚠ Sending DNS pending: ${r.key} → ${r.status}`)
        }
        if (verdict.unreported.length > 0) {
          // Said once, and not as a warning: the records may be perfectly fine.
          console.log(
            `  Sending DNS: the API reported no status for ${verdict.unreported.length} record(s)` +
              `, not a claim about the zone; check them with dig if in doubt`,
          )
        }
      } catch (err) {
        console.log(`  ⚠ Could not read sending DNS status: ${(err as Error).message}`)
      }
    }

    // ── 2. Inbound routing: enable, subdomain DNS, rules, catch-all ─────────
    if (config.enableRouting) {
      if (await routingIsOn(token, zoneId, OPTS)) {
        console.log(`  Routing: already enabled on zone`)
      } else {
        await cf(token, 'POST', `/zones/${zoneId}/email/routing/enable`, undefined, OPTS)
        console.log(`  Routing: enabled on zone (MX/SPF records locked in)`)
      }
      routingEnabled = true

      // Subdomain routing: provision routing DNS for the subdomain itself
      // (POST /email/routing/dns with the subdomain name). Idempotent: check
      // first via the subdomain query param.
      const zone = await cf<{ name: string }>(token, 'GET', `/zones/${zoneId}`, undefined, OPTS)
      if (domain !== zone.name) {
        const records = await readSubdomainRouting(token, zoneId, domain, OPTS)
        // Asked for where the answer is not read, as every apply did before it was:
        // leaving out records that are not there loses mail.
        if (records.state !== 'there') {
          if (records.state === 'unread') {
            console.log(`  ⚠ Routing records for ${domain}: ${records.why}`)
          }
          await cf(token, 'POST', `/zones/${zoneId}/email/routing/dns`, { name: domain }, OPTS)
          console.log(`  Routing: provisioned DNS for subdomain ${domain}`)
        } else {
          console.log(`  Routing: subdomain ${domain} DNS already provisioned`)
        }
      }

      // Routing DNS status for the domain
      try {
        const answer = await cf<unknown>(
          token,
          'GET',
          `/zones/${zoneId}/email/routing/dns${domain !== zone.name ? `?subdomain=${encodeURIComponent(domain)}` : ''}`,
          undefined,
          OPTS,
        )
        const read = readRoutingDns(answer)
        // A record with no status is not one that is waiting, and what the
        // sending side said of the same record stands.
        for (const record of read?.records ?? []) {
          const { key, status } = readSendingDnsRecord(record, domain)
          if (status !== null) dnsStatus[key] = status
          else dnsStatus[key] ??= UNREPORTED
        }
        for (const { missing } of read?.errors ?? []) {
          if (missing) dnsStatus[readSendingDnsRecord(missing, domain).key] = 'missing'
        }
      } catch {
        // status endpoint variance: non-fatal
      }

      // The apex's records carry no status of their own; the zone's settings do.
      if (domain === zone.name) {
        try {
          const { status } = await readRoutingSettings(token, zoneId, OPTS)
          if (status && BROKEN_ROUTING.has(status)) {
            console.log(`  ⚠ Email Routing on ${domain} reports "${status}"; mail may not flow`)
          }
        } catch (err) {
          console.log(`  ⚠ Could not read Email Routing's status: ${(err as Error).message}`)
        }
      }

      // Pre-verify every forward destination before touching rules.
      for (const dest of forwardTargets(config)) {
        await ensureDestinationVerified(token, accountId, dest, OPTS)
      }

      // Upsert literal rules for each address.
      const existingRules = await listRules(token, zoneId, OPTS)
      for (const entry of config.addresses) {
        const email = `${entry.localPart}@${domain}`
        const body = addressRule(email, ruleAction(entry, ctx, `addresses[${entry.localPart}]`))
        const existing = findRule(existingRules, email)
        if (existing) {
          await cf(token, 'PUT', `/zones/${zoneId}/email/routing/rules/${existing.id}`, body, OPTS)
          console.log(`  Routing: updated rule for ${email} → ${entry.action}`)
        } else {
          await cf(token, 'POST', `/zones/${zoneId}/email/routing/rules`, body, OPTS)
          console.log(`  Routing: created rule for ${email} → ${entry.action}`)
        }
      }

      // Catch-all.
      if (config.catchAll) {
        await cf(
          token,
          'PUT',
          `/zones/${zoneId}/email/routing/rules/catch_all`,
          catchAllRule(ruleAction(config.catchAll, ctx, 'catchAll')),
          OPTS,
        )
        console.log(`  Routing: catch-all → ${config.catchAll.action}`)
      }
    }

    const pending = Object.entries(dnsStatus).filter(
      ([, s]) => s !== UNREPORTED && s !== 'active' && s !== 'verified' && s !== 'locked',
    )
    if (pending.length > 0) {
      console.log(
        `  ⚠ ${pending.length} DNS record(s) not yet verified; mail may not flow until they are:`,
      )
      for (const [k, s] of pending) console.log(`      ${k}: ${s}`)
    }

    return {
      sendingEnabled,
      routingEnabled,
      dnsStatus,
      addresses: config.addresses.map((a) => `${a.localPart}@${domain}`),
      accountId,
      domain,
    }
  },
  async destroy(config, ctx) {
    const token = apiTokenFor(config.apiToken, ctx)
    const OPTS = optsFor(config.apiToken)
    const { domain } = config
    const zoneId = await zoneIdFor(config, ctx, token, OPTS)

    console.log(`  ⚠ DESTROYING email config for ${domain}: mail that depends on it WILL STOP.`)

    // Every step is tried, whatever happened to the one before it, and what
    // could not be removed is thrown together at the end (ADR-0028). Nothing
    // here may read an import: a `catch` would swallow the engine's signal.
    const standing: string[] = []
    const notFound = (err: unknown) => err instanceof CfError && err.status === 404
    /** `gone` answers, after a failure, whether there was nothing left to do. */
    const attempt = async (
      what: string,
      remove: () => Promise<void>,
      gone: (err: unknown) => boolean | Promise<boolean> = () => false,
    ): Promise<void> => {
      try {
        await remove()
      } catch (err) {
        const done = await Promise.resolve()
          .then(() => gone(err))
          .catch(() => false)
        if (done) console.log(`  ${what}: already gone`)
        else standing.push(`${what}: ${(err as Error).message}`)
      }
    }

    // An instance that declares no routing made none, so none of it is asked
    // about: the rules and the catch-all in the zone are another instance's.
    if (!config.enableRouting) {
      console.log('  Routing: this instance declares no routing, so the zone’s is left as it is')
    } else {
      // Remove the managed rules of the addresses this instance declares. The
      // catch-all is in the same listing and cannot be deleted, so it is left to
      // the step below.
      const declared = new Set(
        config.addresses.map((a) => `${a.localPart}@${domain}`.toLowerCase()),
      )
      const deleted = new Set<string>()
      let rules: RoutingRule[] = []
      await attempt('routing rules (could not be listed)', async () => {
        rules = await listRules(token, zoneId, OPTS)
      })
      for (const rule of rules) {
        if (!rule.name?.startsWith(RULE_PREFIX) || isCatchAll(rule)) continue
        const address = addressOf(rule)
        if (address === undefined) {
          console.log(`  Left rule ${rule.name}: it names no address, so no domain owns it`)
          continue
        }
        // Exactly this domain: a sub-domain's rules are its own instance's.
        if (!address.toLowerCase().endsWith(`@${domain.toLowerCase()}`)) continue
        if (!declared.has(address.toLowerCase())) {
          console.log(
            `  Left rule ${rule.name}: this instance does not declare that address. If nothing\n` +
              `  uses it, delete it in the Cloudflare dashboard and run destroy again.`,
          )
          continue
        }
        await attempt(
          `routing rule ${rule.name}`,
          async () => {
            await cf(
              token,
              'DELETE',
              `/zones/${zoneId}/email/routing/rules/${rule.id}`,
              undefined,
              OPTS,
            )
            deleted.add(rule.id)
            console.log(`  Deleted rule ${rule.name}`)
          },
          notFound,
        )
      }

      // Reset catch-all to drop (catch_all can't be deleted, only redefined),
      // and only when this instance declares it: a zone has one.
      if (config.catchAll) {
        const path = `/zones/${zoneId}/email/routing/rules/catch_all`
        await attempt(
          'catch-all',
          async () => {
            await cf(
              token,
              'PUT',
              path,
              {
                name: `${RULE_PREFIX}catch-all`,
                enabled: false,
                matchers: [{ type: 'all' }],
                actions: [{ type: 'drop' }],
              },
              OPTS,
            )
            console.log(`  Catch-all disabled`)
          },
          async () =>
            (await cf<{ enabled?: boolean }>(token, 'GET', path, undefined, OPTS)).enabled ===
            false,
        )
      }

      // Last, once this instance's own are gone: routing is the zone's.
      let turnedOff = false
      const isOff = async (): Promise<boolean> => {
        const settings = await cf<{ enabled?: boolean }>(
          token,
          'GET',
          `/zones/${zoneId}/email/routing`,
          undefined,
          OPTS,
        )
        return (turnedOff = settings.enabled === false)
      }
      await attempt(
        'routing on the zone',
        async () => {
          if (await isOff()) {
            console.log('  Routing: already off on the zone')
            return
          }
          const users = await routingUsers(token, zoneId, deleted, OPTS)
          if (users.length > 0) {
            console.log('  Routing stays on for the zone, which is still used by:')
            for (const user of users) console.log(`      ${user}`)
            return
          }
          await cf(token, 'POST', `/zones/${zoneId}/email/routing/disable`, undefined, OPTS)
          turnedOff = true
          console.log(
            `  Routing disabled on zone: no enabled rule or catch-all was left. Cloudflare also\n` +
              `  removes the MX, SPF and DKIM records it added to the root domain for routing, even\n` +
              `  ones since edited to point at another provider. Anything that sends from this zone\n` +
              `  without Email Sending set up, a Worker or an API call, may stop working.`,
          )
        },
        isOff,
      )

      await reportRoutingDns(token, zoneId, domain, turnedOff, OPTS)
    }

    if (config.enableSending) {
      await attempt(`sending domain ${domain}`, async () => {
        const subdomains = await cf<SendingSubdomain[]>(
          token,
          'GET',
          `/zones/${zoneId}/email/sending/subdomains`,
          undefined,
          OPTS,
        )
        const sub = subdomains.find((s) => s.name === domain)
        if (!sub) return
        try {
          await cf(
            token,
            'DELETE',
            `/zones/${zoneId}/email/sending/subdomains/${sub.tag}`,
            undefined,
            OPTS,
          )
        } catch (err) {
          if (!notFound(err)) throw err
        }
        console.log(`  Sending subdomain ${domain} deleted`)
      })
    }

    if (standing.length > 0) {
      throw Object.assign(
        new Error(`Email config for ${domain} still stands:\n  ${standing.join('\n  ')}`),
        { [Symbol.for('zbc.destroy.leftStanding')]: true },
      )
    }
  },
  async plan(config, ctx) {
    const read = cloudflareApi.planTokenFor(config.apiToken, ctx)
    const token = read.token
    const OPTS = optsFor(config.apiToken)
    const { accountId, domain } = config
    const zoneId = await zoneIdFor(config, ctx, token, OPTS)
    const steps: PlanStep[] = cloudflareApi.standInStep(read)

    if (config.enableSending) {
      const what = `sending from ${domain}`
      steps.push(
        (await findSendingDomain(token, zoneId, domain, OPTS))
          ? { action: 'keep', what, why: 'already onboarded' }
          : {
              action: 'create',
              what,
              why: `${NOT_LISTED}; Cloudflare adds its SPF, DKIM, DMARC and bounce MX`,
            },
      )
    }

    if (config.enableRouting) {
      const settings = await readRoutingSettings(token, zoneId, OPTS)
      const zone = await cf<{ name: string }>(token, 'GET', `/zones/${zoneId}`, undefined, OPTS)
      // The zone's status is its apex's, and the warning an apply gives there.
      const fault =
        domain === zone.name && BROKEN_ROUTING.has(settings.status ?? '')
          ? `, but it reports "${settings.status}"; mail may not flow`
          : ''
      steps.push(
        isOn(settings)
          ? { action: 'keep', what: 'Email Routing on the zone', why: `already on${fault}` }
          : {
              action: 'change',
              what: 'Email Routing on the zone',
              from: 'off',
              to: 'on',
              why: 'Cloudflare adds and locks the MX and SPF records',
            },
      )

      if (domain !== zone.name) {
        const what = `routing records for ${domain}`
        const records = await readSubdomainRouting(token, zoneId, domain, OPTS)
        if (records.state === 'there') steps.push({ action: 'keep', what, why: 'already there' })
        else if (records.state === 'unread') {
          steps.push({ action: 'unknown', what, why: `${records.why}; an apply asks for them` })
        } else {
          const why = records.codes.length
            ? `Cloudflare reports ${records.codes.join(', ')}`
            : undefined
          steps.push({ action: 'create', what, ...(why ? { why } : {}) })
        }
      }

      for (const email of forwardTargets(config)) {
        const what = `destination address ${email}`
        const existing = await findDestination(token, accountId, email, OPTS)
        if (existing?.verified) {
          steps.push({ action: 'keep', what, why: 'verified' })
          continue
        }
        if (!existing) {
          const why = `${NOT_LISTED}; Cloudflare emails it a verification link`
          steps.push({ action: 'create', what, why })
        }
        steps.push({ action: 'unknown', what: 'an apply would stop', why: notVerified(email) })
      }

      const compare = (
        what: string,
        held: RoutingRule | undefined,
        entry: { action: string; destination?: string; workerName?: WorkerRef },
        field: string,
        rule: (action: { type: string; value?: string[] }) => ReturnType<typeof catchAllRule>,
      ): PlanStep => {
        let wanted: ReturnType<typeof catchAllRule>
        try {
          wanted = rule(ruleAction(entry, ctx, field))
        } catch (err) {
          if (!cloudflareApi.isUnknownOutput(err)) throw err
          return { action: 'unknown', what, why: (err as Error).message }
        }
        const to = describeRule(wanted)
        if (!held) return { action: 'create', what, to }
        const from = describeRule(held)
        return from === to
          ? { action: 'keep', what, why: to }
          : { action: 'change', what, from, to }
      }

      const rules = await listRules(token, zoneId, OPTS)
      for (const entry of config.addresses) {
        const email = `${entry.localPart}@${domain}`
        steps.push(
          compare(
            `rule for ${email}`,
            findRule(rules, email),
            entry,
            `addresses[${entry.localPart}]`,
            (action) => addressRule(email, action),
          ),
        )
      }
      if (config.catchAll) {
        const held = await cf<RoutingRule>(
          token,
          'GET',
          `/zones/${zoneId}/email/routing/rules/catch_all`,
          undefined,
          OPTS,
        )
        steps.push(compare('catch-all', held, config.catchAll, 'catchAll', catchAllRule))
      }
    }

    return {
      steps,
      outputs: {
        accountId,
        domain,
        sendingEnabled: config.enableSending,
        routingEnabled: config.enableRouting,
        addresses: config.addresses.map((a) => `${a.localPart}@${domain}`),
      },
    }
  },
})
