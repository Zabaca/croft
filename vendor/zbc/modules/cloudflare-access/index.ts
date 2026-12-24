import { z } from 'zod'
import { assertCanStore } from '../../src/context'
import { defineModule } from '../../src/define-module'
import type { ApplyContext, PlanStep } from '../../src/types'
import { cf, CfError } from '../cloudflare-api'
// Reached through the namespace: an older `cloudflare-api` beside this module
// then costs it the plan and not the apply, where a named import would not load.
import * as cloudflareApi from '../cloudflare-api'

// cloudflare-access: a Zero Trust application and the list of principals that
// may reach it, as repo state instead of dashboard state.
//
// What this exists for: `cloudflare-tunnel` puts a hostname on the internet,
// and a tunnel with no policy in front of it is an open door. Declaring the two
// together means "add the route and secure it after" is not a sequence anybody
// has to be trusted to finish.
//
// ── TWO KINDS OF PRINCIPAL, AND THEY DO NOT SHARE A POLICY ────────────────
// A person is admitted by their address, on a policy whose decision is `allow`.
// A machine is admitted by a service token, on a policy whose decision is
// `non_identity` (Service Auth in the dashboard). The two are NOT
// interchangeable: an `allow` policy demands an identity, so a service token on
// one is admitted by nothing while the policy looks perfectly configured, and
// an address on a `non_identity` policy is the mirror of that.
//
// So each declared policy is compared against its OWN idea of a match, and this
// is the property most easily lost by a later edit. Declaring a service-token
// policy makes a non-address rule a legitimate thing for SOME policy to carry,
// and the cheap way to permit that is to loosen the check for all of them,
// which would let an `everyone` rule sit beside the addresses on the people
// policy and read as unchanged. `planPolicies` is the seam that keeps it, and
// `index.test.ts` fails if anybody widens it.
//
// ── A THIRD KIND, AND IT IS THE DANGEROUS ONE: BYPASS ─────────────────────
// `bypass: true` declares an application whose one policy is Cloudflare's
// Bypass for everyone: the edge asks for no sign-in on that path and passes the
// request through with no assertion. It exists for a path nested under a gated
// host whose Worker authenticates every request on it itself (a guest's link,
// a signer's private URL). It has its own reader (`policyEveryone`), it refuses
// to be declared beside people or tokens, and the people and Service Auth
// readers still return null on it, so it cannot be mistaken for a match and a
// people policy that gains an `everyone` rule is still rewritten. Every apply
// of one prints a BYPASS line.
//
// ── THE ORGANISATION IS NOT SCOPED TO THIS APPLICATION ────────────────────
// `teamDomain`, `orgName` and `identityProviders` are properties of the whole
// Zero Trust organisation, not of the application this instance declares. An
// instance pointed at an account converges the provider set behind EVERY
// application in it. That is why undeclared providers are reported and never
// removed, and why `identityProviders` defaults to empty: an instance that says
// nothing about providers converges nothing about them, so adding this module
// to an account cannot disturb it by omission.
//
// ── `auth_domain` IS COMPARED AND NEVER CHOSEN ───────────────────────────
// A consumer's Worker derives the issuer it verifies every assertion against
// from the team domain. An apply that could CHOOSE that value would turn the
// guard into the exact failure the guard exists to catch: edit the file, apply,
// and the issuer plus every live session break at once while the apply reports
// success. So the live value is compared first and only ever echoed back.
// `orgName` is cosmetic, and is the only organisation field this module decides.
//
// ── Deletion is opt-in, and here that is a sharper trade than usual ───────
// `allowDelete` defaults to false, matching cloudflare-zone. The asymmetry
// worth stating: an undeclared DNS record is inert, and an undeclared ALLOW
// policy on this application is an open door somebody added by hand. So an
// extra policy is reported at the top of its voice and counted into the
// outputs, and removing it is still a deliberate second edit rather than
// something a converge loop does on sight.
//
// ── The service token secret is NOT rolled on every apply ─────────────────
// `cloudflare-token` rolls its value every apply and persists nothing, which is
// the better discipline: a minted value that lives only in memory cannot go
// stale in a file somewhere. That does NOT work here, and the asymmetry looks
// like an oversight otherwise. A Cloudflare API token's consumer is this apply.
// An Access service token's consumer is somebody ELSE, deployed from a
// different repo on a different cadence, so rolling on every apply would
// invalidate the credential that consumer holds and take it down until it was
// redeployed. So: created once, thereafter REUSED, never rotated by an apply.
//
// ── Its secret is minted and stored by an action (ADR-0023) ──────────────
// Cloudflare returns the secret once, at creation. `apply` used to create the
// token and print the pair, and six consumers caught it there: from the log,
// from `--json`, or by hand. Now `zbc run <env> <instance> mint` creates the
// token and stores the secret under `serviceTokenSecret` in secrets.yaml, and
// `rotate` does the same for the day it leaks. `apply` creates no token and
// prints no secret: it requires the stored key and the token to exist, and
// says which action to run when either does not.
//
// ── Unless the secret is held somewhere else ─────────────────────────────
// A gate and the key to it often have different owners: the application sits
// on this project's hostname, and the token it admits belongs to a Worker
// deployed from another repository, or to a bridge whose secrets are another
// environment's. Requiring the secret here would copy a credential to readers
// who have no use for it, for a check that only asks whether the key is there.
// `serviceTokenHeldElsewhere: true` says so: the apply still requires the
// token to exist, and `mint` and `rotate` are refused, since a secret they
// stored here would be in the wrong place.
//
// Between the two sits a token this project mints and another of its own
// environments uses: `serviceTokenSecret: { environment, key }`. `mint` and
// `rotate` work and store into that environment's file; the apply reads none.
//
// A caller sends two headers, and the client id is the other one. A Worker
// this environment deploys reads it from the `clientId` output; a script, a
// laptop or another environment's Worker has no apply to read it from, so
// `serviceTokenClientId` names a key and `mint` and `rotate` store the id
// there, in the same file as the secret.
//
// There is deliberately no `destroy`. Destroying an Access application does not
// tidy anything up, it takes the lock off the door.

// ── Schema ────────────────────────────────────────────────────────────────

/** `<team>.cloudflareaccess.com`, bare. An issuer is derived from it. */
const TEAM_DOMAIN = /^[a-z0-9][a-z0-9-]*\.cloudflareaccess\.com$/

const configSchema = z
  .object({
    /** Cloudflare account id. Instance config, never a constant. */
    accountId: z.string(),
    /**
     * Where the credential comes from: `{ from, output }` into an imported
     * instance's outputs, normally a `cloudflare-token` instance's
     * `tokenValue`. Not a secrets.yaml key, so nothing that can edit who
     * reaches this application comes to rest in the consuming repo.
     *
     * Or `{ secret }`: a key of this environment's secrets.yaml, for an
     * environment that mints no tokens and applies Access with the deploy
     * credential it already holds (`{ secret: 'CLOUDFLARE_API_TOKEN' }`). That
     * credential is at rest in the consuming repo, so this form trades the
     * property above for not needing a root token to mint one.
     *
     * Needs "Access: Apps and Policies Write", plus "Access: Service Tokens
     * Write" if `serviceTokenName` is declared, and "Access: Organizations" /
     * "Access: Identity Providers" for the organisation-level fields.
     */
    apiToken: z.union([
      z.object({ from: z.string(), output: z.string() }),
      z.object({ secret: z.string() }),
    ]),
    /**
     * The Zero Trust team domain, bare, with no scheme and no path.
     *
     * OPTIONAL, and that is a deliberate widening over the module this was
     * promoted from. Where a Worker verifies an Access assertion, this is the
     * one value its issuer and JWKS URL are both derived from and it must be
     * declared. A machine-only application verifies nothing and derives
     * nothing, so requiring the field there would make a consumer write down a
     * value that plays no part, and a value nobody uses is a value nobody
     * keeps right.
     *
     * When declared it is COMPARED against the live organisation and never
     * written. See the header.
     */
    teamDomain: z
      .string()
      .regex(TEAM_DOMAIN, 'must be <team>.cloudflareaccess.com, bare')
      .optional(),
    /**
     * What the organisation is CALLED. A different field from `teamDomain`, on
     * the same endpoint, treated the opposite way: this one is the only
     * organisation field this module decides.
     *
     * Cloudflare seeds it with a generated name like
     * `plain-brook-fb33.cloudflareaccess.com`, and it is the string on the
     * sign-in screen, so on a customer-facing application the customer reads
     * it. Optional: an organisation whose name nobody reads is not worth a
     * required field, and omitting it leaves the name alone rather than
     * clearing it.
     */
    orgName: z.string().min(1).optional(),
    /**
     * The identity providers the ORGANISATION must offer. HOW people
     * authenticate, as against WHICH people the policies then admit.
     *
     * WHY THIS BELONGS HERE. An instance's claim is to be the list of who may
     * sign in, and that claim is false while the provider set lives only in the
     * dashboard: an application whose policy names exactly the right people
     * admits nobody if the organisation offers those people no way to
     * authenticate.
     *
     * ONLY `onetimepin`, deliberately. It is the one provider that takes no
     * configuration at all: Cloudflare emails a code and there is nothing to
     * store. Any real SSO provider needs a client id and a secret, which is a
     * credential at rest, which is a different module and a different argument.
     *
     * Undeclared providers are REPORTED, never removed. Not laziness: the
     * `cloudflare` provider beside this one is how an operator signs in, and a
     * converge loop that removed it on sight would lock out the person running
     * the apply, across every application in the account, not just this one.
     */
    identityProviders: z.array(z.enum(['onetimepin'])).default([]),
    /** The application's display name in the dashboard. */
    name: z.string().min(1),
    /**
     * What the application covers: `host/path`, with no scheme.
     *
     * Written down to the path deliberately. `example.com` without `/admin`
     * puts a sign-in wall in front of every public page the host serves.
     */
    domain: z.string().min(1),
    /**
     * Who may sign in. Lowercased and de-duplicated so the diff is about people
     * rather than about capitalisation.
     *
     * Empty means NO people policy is declared at all, not an empty one, which
     * would be a policy admitting nobody sitting on the application waiting for
     * somebody to fill it in. An application that then has one anyway is drift
     * and is reported.
     */
    emails: z
      .array(z.string().trim().toLowerCase().email())
      .default([])
      .transform((emails) => Array.from(new Set(emails)).sort()),
    /**
     * How long a sign-in lasts before Cloudflare asks again.
     *
     * `24h` for a person. A machine caller should say `0s`, which means every
     * request is evaluated and no cookie is ever issued: it presents its token
     * on each request anyway, and a cookie would let a leaked one outlive the
     * token. `0s` was the DEFAULT in the module this replaces, which is right
     * for a machine and is a fresh one-time-PIN email per navigation for a
     * person.
     */
    sessionDuration: z.string().default('24h'),
    /** The people policy this module owns, by name. Anything else on the app is drift. */
    policyName: z.string().min(1).default('allowed people'),
    /**
     * Service tokens minted ELSEWHERE that may reach this application without a
     * person. `{ from, output }` into an imported instance's outputs.
     *
     * A reference rather than a literal id for the same reason `apiToken` is
     * one: the id does not exist until the token is minted, and a hand-copied
     * one goes stale silently the first time the token is recreated.
     */
    serviceTokens: z.array(z.object({ from: z.string(), output: z.string() })).default([]),
    /**
     * A service token this module MINTS and owns, by name.
     *
     * Kept from the module this replaces, where it was required. Cloudflare
     * returns a service token's secret exactly once, at creation, so the token
     * is created by the `mint` action, which stores the secret, and never by
     * `apply`. Needs `serviceTokenSecret`, or `serviceTokenHeldElsewhere` for
     * a token another repository or environment owns.
     */
    serviceTokenName: z.string().min(1).optional(),
    /**
     * The key in this environment's secrets.yaml that holds the client secret
     * of `serviceTokenName`. Required with it. `mint` and `rotate` write it;
     * `apply` requires it to be there. A token minted before this key existed:
     * put the secret you hold under the key, or run `rotate` if nobody holds it.
     */
    serviceTokenSecret: z
      .union([
        z.string().min(1),
        /**
         * The secret is kept by another environment of this project (a bridge
         * on a host of its own reads it there). `mint` and `rotate` store it
         * in that environment's secrets.yaml; the apply here reads no secret,
         * since this environment holds none.
         */
        z.object({ environment: z.string().min(1), key: z.string().min(1) }).strict(),
      ])
      .optional(),
    /**
     * A key for the client id of `serviceTokenName`, stored by `mint` and
     * `rotate` in the same secrets.yaml as the secret, for a caller that is
     * not an apply and so cannot read the `clientId` output. The id is not a
     * secret and does not change on rotate; the apply does not read it.
     */
    serviceTokenClientId: z.string().min(1).optional(),
    /**
     * The token named by `serviceTokenName` is somebody else's: minted, kept
     * and rotated in another repository or environment, and only admitted
     * here. In place of `serviceTokenSecret`. The apply finds the token by
     * name and fails if it is absent; `mint` and `rotate` are refused.
     */
    serviceTokenHeldElsewhere: z.literal(true).optional(),
    /**
     * Gone: rotating is the `rotate` action now. `false` is still accepted so
     * an instance that spelled the old default out keeps parsing.
     */
    rotate: z.boolean().default(false),
    /**
     * The Service Auth policy this module owns, by name.
     *
     * Defaulted rather than required, and the default is computed; see
     * `serviceTokenPolicyNameFor`. A minted token names its own policy exactly
     * as the module this replaces did, so a consumer migrating finds its
     * existing policy and converges it instead of creating a second one beside
     * it and reporting the first as drift.
     */
    serviceTokenPolicyName: z.string().min(1).optional(),
    /** Whether the application shows as a tile in the App Launcher. */
    /**
     * Whether the application shows as a tile in the App Launcher.
     *
     * DEFAULTS TO TRUE, which is Cloudflare's own default and therefore what
     * omitting the field has always meant. A PUT is a full replace, so "omit
     * it" and "send the default" are the same act and there is no third option,
     * which is why defaulting it to `false` (as this did until 2026-08-23)
     * made the first apply of every migrating consumer a change to live state.
     * An instance that wants the tile hidden says so.
     */
    appLauncherVisible: z.boolean().default(true),
    /**
     * Cloudflare's binding cookie. Off, matching Cloudflare's own default and
     * the module this replaces: a machine caller should never be handed one.
     */
    enableBindingCookie: z.boolean().default(false),
    /** `HttpOnly` on the Access cookie. On, matching Cloudflare's own default. */
    httpOnlyCookieAttribute: z.boolean().default(true),
    /**
     * Scope the application's session cookie to its path (Cloudflare's
     * `path_cookie_attribute`). Off by default, which is Cloudflare's own
     * default.
     *
     * ON for an application nested under another on the same host (one on
     * `/forms` under a whole-host one). With it off, both applications write
     * ONE `CF_Authorization` cookie on the host with `Path=/`, and signing in
     * to the narrower one replaces the wider one's session, so a month's
     * sign-in falls to the narrower one's day. With it on, the narrow
     * application's cookie is `Path=/forms` and the wide one's is never
     * touched. That relies on browsers sending the cookie with the longer path
     * first and Access reading the first `CF_Authorization` it is sent.
     */
    pathCookieAttribute: z.boolean().default(false),
    /**
     * The `SameSite` attribute of the application's session cookie
     * (Cloudflare's `same_site_cookie_attribute`).
     *
     * NOT SET by default, and then the field is left out of the body AND out
     * of the comparison: an application that does not declare it is neither
     * written nor reported, and Cloudflare's own default (`none`) stays.
     *
     * `lax` suits an application whose pages and API are only ever used from
     * its own host: a cookie a cross-site POST would carry is then not sent, so
     * a page on another site cannot make the browser carry the sign-in into a
     * write, while top-level navigations (Access's own callback, a followed
     * link) still carry it. Leave it unset where a flow needs the cookie across
     * sites, such as a silent renewal inside a frame.
     */
    sameSiteCookieAttribute: z.enum(['strict', 'lax', 'none']).optional(),
    /**
     * Perform the deletions this module prints. False by default: an undeclared
     * policy is always reported, never removed, until an operator has read the
     * line and opted in.
     */
    allowDelete: z.boolean().default(false),
    /**
     * Make this a BYPASS application: Cloudflare's Bypass action for everyone,
     * so the edge asks for no sign-in on `domain` and passes the request
     * through with NO assertion. For a path whose own Worker authenticates
     * every request itself (a guest's link, a signer's private URL).
     *
     * Off by default. When on, the application admits nobody by address or
     * token (`emails`, `serviceTokens` and `serviceTokenName` must be empty),
     * because an application that both bypasses and names people would read
     * as a lock and be a door. It declares exactly one policy, named
     * `policyName`, of kind `everyone`, compared by its own reader
     * (`policyEveryone`).
     *
     * Declare `domain` as narrowly as the Worker's open paths are
     * (`host/prefix/*`): Cloudflare serves the most specific application a
     * request matches, so a bypass on a path takes that path, and nothing
     * else, off a whole-host application's gate.
     */
    bypass: z.boolean().default(false),
  })
  .superRefine((config, ctx) => {
    // A bypass names nobody by design: the rule for it is that it names nobody
    // at all, and the "no way in" rule below is the one it is exempt from.
    if (
      config.bypass &&
      (config.emails.length > 0 ||
        config.serviceTokens.length > 0 ||
        config.serviceTokenName !== undefined)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['bypass'],
        message:
          'a bypass application admits everyone without a sign-in, so it cannot also name people ' +
          'or service tokens: emails, serviceTokens and serviceTokenName must be empty. Declare ' +
          'the people on the application that gates the rest of the host.',
      })
    }

    // An application with neither a person nor a machine on it is one nobody
    // can reach, and it should be deleted rather than emptied. The generalised
    // form of "refuse an empty allow list": emails are no longer the only kind
    // of principal, so the rule is about the union.
    if (
      !config.bypass &&
      config.emails.length === 0 &&
      config.serviceTokens.length === 0 &&
      config.serviceTokenName === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['emails'],
        message:
          'this application declares no way in: no emails, no serviceTokens and no ' +
          'serviceTokenName. An application nobody can reach should be deleted rather than ' +
          'emptied; declare a principal or remove the instance.',
      })
    }

    // The rename PUT must carry `auth_domain` (Cloudflare has no PATCH for the
    // resource), and what makes echoing it safe is that the value has already
    // been compared against a declared one. With nothing declared there is
    // nothing to compare, so the write would be CHOOSING the issuer: the exact
    // failure the comparison exists to prevent.
    if (config.orgName !== undefined && config.teamDomain === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['orgName'],
        message:
          'orgName requires teamDomain: renaming the organisation is a full replace that must ' +
          'echo auth_domain, and echoing a value nothing has compared is choosing the issuer.',
      })
    }

    if (config.rotate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['rotate'],
        message:
          'rotate: true is no longer read. An apply does not rotate a service token: run ' +
          '`zbc run <env> <instance> rotate --yes`, which stores the new secret under ' +
          'serviceTokenSecret, and remove this key.',
      })
    }

    if (
      config.serviceTokenName !== undefined &&
      config.serviceTokenSecret === undefined &&
      config.serviceTokenHeldElsewhere === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['serviceTokenSecret'],
        message:
          'serviceTokenName needs serviceTokenSecret: the key in secrets.yaml that holds this ' +
          "token's client secret. For a token that already exists, name the key the secret is " +
          'under (or put it there); if nobody holds the secret, name a key and run ' +
          '`zbc run <env> <instance> rotate --yes`. For a new token, name a key and run ' +
          '`zbc run <env> <instance> mint` before the first apply. If the token is another ' +
          "repository's or environment's and its secret is kept there, set " +
          'serviceTokenHeldElsewhere: true instead.',
      })
    }

    if (config.serviceTokenHeldElsewhere !== undefined && config.serviceTokenSecret !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['serviceTokenHeldElsewhere'],
        message:
          "serviceTokenHeldElsewhere says this environment does not hold the token's secret, and " +
          'serviceTokenSecret names where it holds it: keep one.',
      })
    }

    if (config.serviceTokenHeldElsewhere !== undefined && config.serviceTokenName === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['serviceTokenHeldElsewhere'],
        message:
          'serviceTokenHeldElsewhere is about the token serviceTokenName names, and this ' +
          'instance names none: set serviceTokenName, or remove the key.',
      })
    }

    if (config.serviceTokenClientId !== undefined && config.serviceTokenSecret === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['serviceTokenClientId'],
        message:
          "serviceTokenClientId is stored beside the token's secret by mint and rotate, and this " +
          'instance stores none: set serviceTokenSecret, or remove the key.',
      })
    }

    if (config.serviceTokenSecret !== undefined && config.serviceTokenName === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['serviceTokenSecret'],
        message:
          'serviceTokenSecret names where a minted token keeps its secret, and this instance ' +
          'mints none: set serviceTokenName, or remove the key. A token reached through ' +
          'serviceTokens keeps its secret where it is minted.',
      })
    }
  })

// ── The diff, which is pure and is where the thinking is ──────────────────

/** One `include` rule as Cloudflare stores it. */
export type IncludeRule = Record<string, unknown>

export interface AccessPolicy {
  id: string
  name: string
  decision: string
  include: IncludeRule[]
  exclude?: IncludeRule[]
  require?: IncludeRule[]
  /** Absent on a policy that inherits the application's. */
  session_duration?: string
}

/** The `include` list for a set of addresses. One rule per person. */
export function emailIncludes(emails: readonly string[]): Array<{ email: { email: string } }> {
  return emails.map((email) => ({ email: { email } }))
}

/**
 * The addresses a live policy admits, or NULL if it admits anything else.
 *
 * Null is the important half. An `include` list is a set of OR'd rules, so one
 * `{ everyone: {} }`, one `{ ip: … }` or one `{ email_domain: … }` beside the
 * addresses widens the policy to people nobody named, and it does it without
 * changing a single address. Returning null makes any such policy differ from
 * what is declared, so it is REWRITTEN rather than read as a match.
 *
 * That is a real failure mode and not a hypothetical: "let me just add everyone
 * for a minute to test something" is one click in the dashboard, and it leaves
 * a policy whose email list still looks exactly right.
 */
export function policyEmails(policy: Pick<AccessPolicy, 'include'>): string[] | null {
  const emails: string[] = []
  for (const rule of policy.include ?? []) {
    const keys = Object.keys(rule)
    if (keys.length !== 1 || keys[0] !== 'email') return null
    const value = (rule as { email?: { email?: unknown } }).email?.email
    if (typeof value !== 'string' || value.trim() === '') return null
    emails.push(value.trim().toLowerCase())
  }
  return Array.from(new Set(emails)).toSorted()
}

/** The `include` list for a set of service tokens. One rule per token. */
export function serviceTokenIncludes(
  tokenIds: readonly string[],
): Array<{ service_token: { token_id: string } }> {
  return tokenIds.map((token_id) => ({ service_token: { token_id } }))
}

/**
 * The service tokens a live policy admits, or NULL if it admits anything else.
 *
 * The exact counterpart of `policyEmails`, and it exists for exactly the same
 * reason: an `include` list is OR'd, so one extra rule beside the token widens
 * the policy without changing a single declared value.
 *
 * ⚠️ THE RULE THIS EXISTS TO CATCH IS `any_valid_service_token`. It is one
 * click in the dashboard, it reads like a small convenience, and it admits
 * EVERY service token in the account, including one somebody minted for
 * something else entirely. It is not the declared token id and never matches,
 * so a policy carrying it is rewritten.
 */
export function policyServiceTokens(policy: Pick<AccessPolicy, 'include'>): string[] | null {
  const tokens: string[] = []
  for (const rule of policy.include ?? []) {
    const keys = Object.keys(rule)
    if (keys.length !== 1 || keys[0] !== 'service_token') return null
    const value = (rule as { service_token?: { token_id?: unknown } }).service_token?.token_id
    if (typeof value !== 'string' || value.trim() === '') return null
    tokens.push(value.trim())
  }
  return Array.from(new Set(tokens)).toSorted()
}

/**
 * Whether a live policy admits EXACTLY everyone: its `include` is the one rule
 * `{ everyone: {} }` and nothing else.
 *
 * The third reader, beside `policyEmails` and `policyServiceTokens`, and it
 * keeps their property from the other side. Those two return null on an
 * `everyone` rule, so a bypass can never pass for a people policy; this one is
 * false on anything but a lone `everyone`, so a bypass whose policy also
 * carries a second, narrower include is rewritten rather than read as
 * unchanged.
 */
export function policyEveryone(policy: Pick<AccessPolicy, 'include'>): boolean {
  const include = policy.include ?? []
  if (include.length !== 1) return false
  const keys = Object.keys(include[0] ?? {})
  return keys.length === 1 && keys[0] === 'everyone'
}

/**
 * One policy this instance declares, and the whole of what it admits.
 *
 * TWO KINDS, and the difference between them is precisely the thing that must
 * not be blurred. A policy of addresses is `allow` and admits people by their
 * address, and a rule of any other shape on it is a hole. A policy of service
 * tokens is Service Auth and admits named tokens, and a rule of any other shape
 * on IT is a hole too. Each is checked against its own idea of a match, so
 * declaring the second could not loosen the first.
 */
export type DeclaredPolicy =
  | {
      name: string
      admits: 'emails'
      emails: readonly string[]
      sessionDuration?: string
    }
  | {
      name: string
      admits: 'service-tokens'
      tokenIds: readonly string[]
      sessionDuration?: string
    }
  | {
      /** Cloudflare's Bypass for everyone: no sign-in at all. Only `bypass: true` declares it. */
      name: string
      admits: 'everyone'
    }

/**
 * What Cloudflare calls the action, per kind.
 *
 * `non_identity` is Service Auth in the dashboard, and it is not
 * interchangeable with `allow`: an allow policy demands an identity, so a
 * service token on one is admitted by nothing while the policy looks perfectly
 * configured. That is a failure with no visible cause, which is why the
 * decision is part of what is compared rather than something set once at
 * creation.
 */
export function decisionFor(declared: DeclaredPolicy): 'allow' | 'non_identity' | 'bypass' {
  if (declared.admits === 'everyone') return 'bypass'
  return declared.admits === 'emails' ? 'allow' : 'non_identity'
}

/** The `include` list a declared policy should carry. */
export function includesFor(declared: DeclaredPolicy): IncludeRule[] {
  if (declared.admits === 'everyone') return [{ everyone: {} }]
  return declared.admits === 'emails'
    ? emailIncludes(declared.emails)
    : serviceTokenIncludes(declared.tokenIds)
}

/**
 * The whole body written for a declared policy. Pure; exported for tests.
 *
 * `exclude` and `require` are sent EMPTY rather than omitted, because a PUT is
 * a full replace and an omitted field would leave whatever somebody added by
 * hand in place. A narrowing rule is not a hole, but a policy that silently
 * requires something nobody wrote down locks the right principal out with no
 * visible cause.
 */
export function policyBodyFor(declared: DeclaredPolicy): Record<string, unknown> {
  return {
    name: declared.name,
    decision: decisionFor(declared),
    include: includesFor(declared),
    exclude: [],
    require: [],
    // A bypass has no session: nobody signs in.
    ...(declared.admits === 'everyone' || declared.sessionDuration === undefined
      ? {}
      : { session_duration: declared.sessionDuration }),
  }
}

/** What a declared policy admits, in words, for the apply log. */
function admits(entry: DeclaredPolicy): string {
  if (entry.admits === 'everyone') return 'everyone, with no sign-in (a bypass)'
  return entry.admits === 'emails' ? entry.emails.join(', ') : entry.tokenIds.join(', ')
}

export interface PolicyPlan {
  /** The declaration this plan is for. */
  declared: DeclaredPolicy
  action: 'create' | 'update' | 'unchanged'
  /** The live policy of that name, once it has been found. */
  mine?: AccessPolicy
  /** Why an update is needed, in words, for the apply log. */
  reason?: string
}

export interface PoliciesPlan {
  /** One plan per declared policy, in the order they were declared. */
  plans: PolicyPlan[]
  /** Every other policy on the application. Each one can let somebody in. */
  undeclared: AccessPolicy[]
}

/**
 * What to do with the application's policies. Pure; exported for tests.
 *
 * Each declared policy is found by NAME, and everything else on the application
 * is undeclared, whatever it is called and whichever way it decides.
 */
export function planPolicies(input: {
  declared: readonly DeclaredPolicy[]
  actual: AccessPolicy[]
}): PoliciesPlan {
  const claimed = new Set<AccessPolicy>()

  const plans = input.declared.map((declared): PolicyPlan => {
    const mine = input.actual.find(
      (policy) => policy.name === declared.name && !claimed.has(policy),
    )
    if (mine) claimed.add(mine)
    return planOne(declared, mine)
  })

  return { plans, undeclared: input.actual.filter((policy) => !claimed.has(policy)) }
}

function planOne(declared: DeclaredPolicy, mine: AccessPolicy | undefined): PolicyPlan {
  if (!mine) return { declared, action: 'create' }

  const decision = decisionFor(declared)
  if (mine.decision !== decision) {
    return {
      declared,
      action: 'update',
      mine,
      reason: `decision is "${mine.decision}" and should be "${decision}"`,
    }
  }

  // A bypass is read by its own reader, and has no session to compare.
  if (declared.admits === 'everyone') {
    if (!policyEveryone(mine)) {
      return {
        declared,
        action: 'update',
        mine,
        reason: 'it admits by something other than a lone rule for everyone',
      }
    }
    if ((mine.exclude ?? []).length > 0 || (mine.require ?? []).length > 0) {
      return { declared, action: 'update', mine, reason: 'it carries exclude or require rules' }
    }
    return { declared, action: 'unchanged', mine }
  }

  // Each kind is read by its OWN reader, and each returns null the moment the
  // policy admits by anything else. That is what keeps "an everyone rule beside
  // the addresses is rewritten" true after a policy that admits by something
  // other than an address became a legitimate thing to declare.
  const current = declared.admits === 'emails' ? policyEmails(mine) : policyServiceTokens(mine)

  if (current === null) {
    return {
      declared,
      action: 'update',
      mine,
      reason:
        declared.admits === 'emails'
          ? 'it admits people by something other than their address'
          : 'it admits by something other than the declared service tokens',
    }
  }

  const wanted = (declared.admits === 'emails' ? declared.emails : declared.tokenIds).toSorted()
  if (current.join(',') !== wanted.join(',')) {
    return {
      declared,
      action: 'update',
      mine,
      reason: `admits ${current.join(', ') || '(nobody)'}`,
    }
  }

  // A narrowing rule is not a hole, but it is undeclared, and a policy that
  // silently requires something nobody wrote down is a policy that locks the
  // right principal out for no visible reason.
  if ((mine.exclude ?? []).length > 0 || (mine.require ?? []).length > 0) {
    return { declared, action: 'update', mine, reason: 'it carries exclude or require rules' }
  }

  // The cookie's lifetime is part of what the policy decides: a policy that
  // admits exactly the right people for a week when the file says an hour is
  // drift no address comparison can see.
  //
  // KNOWN LIMIT, stated rather than left to be discovered. Cloudflare OMITS the
  // field on a policy that inherits the application's, and an absent field is
  // read here as "not drift", so a policy that has been reset to inherit is
  // indistinguishable from one that never declared a duration. Reading the
  // absence as a mismatch is the worse trade: it makes every apply a rewrite,
  // and a converge that always writes is one whose drift lines nobody reads.
  const live = mine.session_duration
  if (
    declared.sessionDuration !== undefined &&
    typeof live === 'string' &&
    live !== '' &&
    live !== declared.sessionDuration
  ) {
    return {
      declared,
      action: 'update',
      mine,
      reason: `its session lasts "${live}" and should last "${declared.sessionDuration}"`,
    }
  }

  return { declared, action: 'unchanged', mine }
}

/** One identity provider on the organisation, as Cloudflare stores it. */
export interface IdentityProvider {
  id: string
  /** `onetimepin`, `cloudflare`, `google`, and so on. The match key. */
  type: string
  name?: string
}

export interface IdentityProvidersPlan {
  /** Declared types the organisation does not offer yet. */
  create: string[]
  /** Declared types already there, so nothing is created twice. */
  present: IdentityProvider[]
  /** Everything else. Reported, never removed. */
  undeclared: IdentityProvider[]
}

/**
 * What the next apply does to the ORGANISATION's identity providers. Pure;
 * exported for tests.
 *
 * MATCHED BY TYPE, not by name. `onetimepin` carries no name at all
 * (Cloudflare returns `""`), so a name match would create a second one on every
 * apply forever. The question this answers is whether the organisation offers a
 * way in, not how many copies of it there are.
 *
 * Declaring nothing plans nothing and still reports everything, so an
 * organisation whose providers nobody has declared is described rather than
 * emptied. That is what makes this field safe to point at a shared account.
 */
export function planIdentityProviders(input: {
  declared: readonly string[]
  actual: readonly IdentityProvider[]
}): IdentityProvidersPlan {
  const declared = Array.from(new Set(input.declared))
  const has = (type: string) => input.actual.some((provider) => provider.type === type)
  return {
    create: declared.filter((type) => !has(type)),
    present: input.actual.filter((provider) => declared.includes(provider.type)),
    undeclared: input.actual.filter((provider) => !declared.includes(provider.type)),
  }
}

/**
 * What to call a provider this module creates. Cloudflare shows the name in the
 * dashboard and on the sign-in screen when more than one provider exists, so it
 * is worth being the same string a person would have typed.
 */
const IDENTITY_PROVIDER_NAMES: Record<string, string> = {
  onetimepin: 'One-time PIN',
}

/** `https://host/path/` and `host/path` are the same application. */
export function normalizeDomain(domain: string): string {
  return domain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '')
}

/**
 * What the Service Auth policy is called. Pure; exported for tests.
 *
 * The default is computed rather than constant, and that is a migration
 * decision rather than a stylistic one. The module this replaces named its
 * policy `"<serviceTokenName> service token"`, so a consumer moving to this one
 * finds its existing policy under the same name and converges it. A constant
 * default would create a second policy beside the live one and report the live
 * one as drift, on the application it is currently the only way into.
 */
export function serviceTokenPolicyNameFor(config: {
  serviceTokenName?: string
  serviceTokenPolicyName?: string
}): string {
  if (config.serviceTokenPolicyName !== undefined) return config.serviceTokenPolicyName
  if (config.serviceTokenName !== undefined) return `${config.serviceTokenName} service token`
  return 'service tokens'
}

/** The application body. Pure; exported for tests. `domain` is already normalized. */
export function appBody(config: {
  name: string
  domain: string
  sessionDuration: string
  appLauncherVisible: boolean
  enableBindingCookie: boolean
  httpOnlyCookieAttribute: boolean
  pathCookieAttribute?: boolean
  sameSiteCookieAttribute?: 'strict' | 'lax' | 'none'
}): Record<string, unknown> {
  return {
    name: config.name,
    domain: config.domain,
    type: 'self_hosted',
    session_duration: config.sessionDuration,
    app_launcher_visible: config.appLauncherVisible,
    enable_binding_cookie: config.enableBindingCookie,
    http_only_cookie_attribute: config.httpOnlyCookieAttribute,
    path_cookie_attribute: config.pathCookieAttribute ?? false,
    // Only when declared: an application that says nothing is not written to
    // and not compared (see `sameSiteCookieAttribute`).
    ...(config.sameSiteCookieAttribute !== undefined
      ? { same_site_cookie_attribute: config.sameSiteCookieAttribute }
      : {}),
  }
}

/**
 * Which fields of the body disagree with the live application. Pure; exported
 * for tests.
 *
 * ⚠️ EVERY KEY THE BODY CARRIES, and that is the whole point rather than a
 * detail. Until 2026-08-23 this comparison was three hand-listed fields (name,
 * domain, session duration), defended by a comment arguing that the module
 * "declares more of the application than it can read back reliably", so a
 * re-apply "reports honestly without silently accepting drift in a field nobody
 * looked at".
 *
 * That rationale is sound and it covers the wrong case. It defends not
 * comparing a field THE DASHBOARD might have changed. It says nothing about a
 * field THIS MODULE writes from its own default on every single apply, which
 * is not drift being accepted, it is a change being made and not reported. A
 * correct-sounding rationale covering the wrong case is harder to spot than no
 * rationale, and this one hid `app_launcher_visible` flipping a live
 * application while the apply printed `unchanged`.
 *
 * So the answer to "compare it or stop writing it" is COMPARE IT, and the
 * comparison is derived from the body rather than listed beside it: add a field
 * to `appBody` and it is compared, with no second place to remember.
 */
export function appDiffers(
  desired: Record<string, unknown>,
  live: Record<string, unknown>,
): string[] {
  return Object.keys(desired).filter((key) => {
    const want = desired[key]
    const have = live[key]
    // The one field with an identity of its own: `https://Host/` and `host`
    // are the same application, and reading them as different would make every
    // apply a change.
    if (key === 'domain') {
      return normalizeDomain(String(want)) !== normalizeDomain(String(have ?? ''))
    }
    // Two fields Cloudflare omits while they hold its default. Reading that
    // absence as different from the default would make the first apply of
    // every application that never set them report a change it does not make.
    if (key === 'path_cookie_attribute') return Boolean(want) !== Boolean(have)
    if (key === 'same_site_cookie_attribute') {
      return String(want).toLowerCase() !== String(have ?? 'none').toLowerCase()
    }
    return JSON.stringify(want) !== JSON.stringify(have)
  })
}

/**
 * What the summary line says a person may sign in with. Pure; exported for
 * tests.
 *
 * DECLARED AND UNDECLARED BOTH, because the question this answers is "can a
 * person sign in", not "what did this instance declare". Reporting only the
 * declared set meant that an instance declaring none (the recommended
 * configuration when the organisation already offers what is needed, since
 * declaring one converges nothing and needs write access over state every other
 * application in the account shares) printed "nobody can sign in" three lines
 * under its own report that two providers were offered and kept.
 *
 * The empty case still says nobody can, and that half is not incidental: an
 * organisation really offering nothing must not be reassured by a fix aimed at
 * a false alarm.
 */
export function signInWith(providers: {
  declared: readonly string[]
  undeclared: readonly string[]
}): string {
  const all = [...providers.declared, ...providers.undeclared]
  return all.length > 0 ? all.join(', ') : '(nothing, so nobody can sign in)'
}

/**
 * The application this instance converges, and how it was recognised.
 *
 * TWO RULES, IN ORDER, and each is here because of a failure the other does not
 * catch. The DOMAIN is tried first: two applications on one hostname and path
 * is a configuration nobody can reason about, and creating the second one is
 * how it happens. The NAME is tried second: without it, editing `domain` in the
 * instance file would leave the live application standing with the old
 * hostname, unowned by anything, and build a second one beside it.
 *
 * Pure; exported for tests.
 */
export function findApp<T extends { id: string; name: string; domain: string }>(
  apps: readonly T[],
  want: { name: string; domain: string },
): { app: T; by: 'domain' | 'name' } | undefined {
  const byDomain = apps.find((app) => normalizeDomain(app.domain) === want.domain)
  if (byDomain) return { app: byDomain, by: 'domain' }
  const byName = apps.find((app) => app.name === want.name)
  return byName ? { app: byName, by: 'name' } : undefined
}

/** An Access application's audience tag: 64 lowercase hex characters. */
const AUDIENCE_TAG = /^[0-9a-f]{64}$/

/**
 * Refuse an audience tag that is present and malformed. Pure; exported for
 * tests.
 *
 * WHY HERE AND NOT ONLY IN THE CONSUMER. A Worker that verifies Access
 * assertions is deployed with this instance's `aud` as a var, and the deploy
 * only checks that the output is a non-empty string. A malformed one would be
 * deployed as the audience every assertion is compared against, so every
 * request, real ones included, would be refused while the apply reports
 * success.
 *
 * EMPTY IS NOT REFUSED, because the `aud` output is documented as empty when
 * Cloudflare did not return one, and an instance whose audience nothing reads
 * (a machine door verified by its token alone) must keep applying. The apply
 * says what an empty one means instead, and an importer that does read it is
 * refused at its own apply by the engine's empty-output rule, before it
 * deploys.
 */
export function assertAudience(aud: string | undefined, domain: string): void {
  if (aud === undefined || aud === '' || AUDIENCE_TAG.test(aud)) return
  throw new Error(
    `refusing to continue: the Access application on ${domain} came back with an audience ` +
      `tag that is not 64 hex characters ("${aud.slice(0, 12)}${aud.length > 12 ? '...' : ''}"). ` +
      `A Worker verifying its assertions against it would refuse everyone.`,
  )
}

/**
 * The API credential every call uses: an imported instance's output, or a key
 * of this environment's secrets.yaml. Through the engine's own rules
 * (`ctx.output` / `ctx.secret`), so a missing import, output or key fails by
 * name before anything is called.
 */
export function resolveAccessToken(
  apiToken: { from: string; output: string } | { secret: string },
  ctx: ApplyContext,
): string {
  return 'secret' in apiToken
    ? ctx.secret(apiToken.secret, { field: 'apiToken' })
    : ctx.output(apiToken, 'apiToken')
}

// ── Apply ─────────────────────────────────────────────────────────────────

/** The Zero Trust organisation. Two fields, deliberately handled apart. */
interface CfOrg {
  /** The issuer, and never written by this module. */
  auth_domain?: string
  /** The display name, and converged when `orgName` is declared. */
  name?: string
}

interface CfApp {
  id: string
  /** The audience tag: 64 hex characters, and what a verifying Worker checks. */
  aud?: string
  name: string
  domain: string
  type?: string
  session_duration?: string
}

interface ServiceToken {
  id: string
  name: string
  client_id: string
  client_secret?: string
}

// ── Telling "there is none" from "not shown" ──────────────────────────────

/** `access.api.error.not_found`, of a read by id the token was let make. */
const NOT_FOUND = 12135

/** A well-formed id nothing has. */
export const NO_SUCH_ID = 'ffffffff-0000-4000-8000-000000000000'

/**
 * The Access lists answer success with nothing in them to a token that may not
 * read them (seen 2026-12-23). Each of these is a read of the same permission
 * that refuses instead, and `expect` is the only answer of it that says the
 * token was let look: read live on 2026-12-23 with a token that may, `apps/ca`
 * answers a list and each id nothing has 404 with `NOT_FOUND`. Not a read of an
 * application by id: it answers "no such application" (11021) with the
 * permission and without.
 */
const READS = {
  apps: {
    path: '/access/apps/ca',
    expect: 'a list',
    permission: 'Access: Apps and Policies Read',
  },
  policies: {
    path: `/access/policies/${NO_SUCH_ID}`,
    expect: 'no such thing',
    permission: 'Access: Apps and Policies Read',
  },
  providers: {
    path: `/access/identity_providers/${NO_SUCH_ID}`,
    expect: 'no such thing',
    permission: 'Access: Identity Providers Read',
  },
  serviceTokens: {
    path: `/access/service_tokens/${NO_SUCH_ID}`,
    expect: 'no such thing',
    permission: 'Access: Service Tokens Read',
  },
} as const

type Read = keyof typeof READS

/** A rate limit or a server's failure says neither, and may not last. */
const passing = (err: unknown): boolean =>
  err instanceof CfError && (err.status === 429 || err.status >= 500)

/** Throws on an answer that says neither and may not last. */
async function look(
  token: string,
  account: string,
  read: Read,
): Promise<'yes' | 'refused' | 'unclear'> {
  const { path, expect } = READS[read]
  try {
    const result = await cf<unknown>(token, 'GET', `${account}${path}`)
    return expect === 'a list' && Array.isArray(result) ? 'yes' : 'unclear'
  } catch (err) {
    if (!(err instanceof CfError) || passing(err)) throw err
    if (err.status === 401 || err.status === 403) return 'refused'
    const none = err.status === 404 && err.has(NOT_FOUND)
    return expect === 'no such thing' && none ? 'yes' : 'unclear'
  }
}

/**
 * How long a refusal, or an answer that may not last, is waited out: a fresh
 * token's permissions lag (see `cloudflare-token`'s readiness). Exported so a test need
 * not sit it out.
 */
export const tokenLag = {
  attempts: 15,
  intervalMs: 2_000,
  sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
}

/**
 * Before an apply creates what a list did not show: the list may be empty only
 * because the token is not yet, or not at all, let read it, and Cloudflare
 * takes the create as soon as the permission arrives. The caller lists again.
 */
async function awaitRead(token: string, account: string, read: Read, what: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    let failure: unknown
    try {
      if ((await look(token, account, read)) !== 'refused') return
      failure = new Error(
        `refusing to create ${what}: this token is refused a read of these, so a list without ` +
          `it says nothing about whether it exists. Grant "${READS[read].permission}" to the ` +
          `token this instance imports.`,
      )
    } catch (err) {
      if (!passing(err)) throw err
      failure = err
    }
    if (attempt >= tokenLag.attempts) throw failure
    await tokenLag.sleep(tokenLag.intervalMs)
  }
}

/** The token this instance owns, looked up by name. */
async function findServiceToken(
  token: string,
  account: string,
  name: string,
): Promise<ServiceToken | undefined> {
  const tokens = await cf<ServiceToken[]>(token, 'GET', `${account}/access/service_tokens`)
  return tokens.find((t) => t.name === name)
}

/** What an action needs from the config, checked once and said plainly. */
function mintedToken(config: {
  serviceTokenName?: string
  serviceTokenSecret?: string | { environment: string; key: string }
  serviceTokenHeldElsewhere?: true
  serviceTokenClientId?: string
}): {
  name: string
  secretKey: string
  /** Where the client id is stored too, when the config names a key for it. */
  clientIdKey?: string
  /** Set when the secret is another environment's. */
  environment?: string
  /** `KEY`, or `KEY in the <environment> environment`, for messages. */
  place: string
} {
  if (config.serviceTokenName !== undefined && config.serviceTokenHeldElsewhere) {
    throw new Error(
      `service token "${config.serviceTokenName}" is declared serviceTokenHeldElsewhere: its secret is ` +
        'kept by another repository or environment, so it is minted and rotated there. A secret ' +
        'stored from here would be one its holder never receives.',
    )
  }
  if (config.serviceTokenName === undefined || config.serviceTokenSecret === undefined) {
    throw new Error(
      'this instance mints no service token: it declares no serviceTokenName. ' +
        'A token reached through serviceTokens is minted and rotated where it is declared.',
    )
  }
  if (typeof config.serviceTokenSecret === 'string') {
    return {
      name: config.serviceTokenName,
      secretKey: config.serviceTokenSecret,
      clientIdKey: config.serviceTokenClientId,
      place: config.serviceTokenSecret,
    }
  }
  const { environment, key } = config.serviceTokenSecret
  return {
    name: config.serviceTokenName,
    secretKey: key,
    clientIdKey: config.serviceTokenClientId,
    environment,
    place: `${key} in the ${environment} environment`,
  }
}

/**
 * Store a secret Cloudflare has just returned and will not return again.
 *
 * Nothing goes between the call that returned it and this. If the write fails
 * the secret is gone, and the error has to say what that means and what to
 * run, because "sops set failed" alone leaves a live token nobody can use.
 */
async function storeShownOnce(
  ctx: ApplyContext,
  secretKey: string,
  secret: string,
  tokenName: string,
  environment?: string,
): Promise<void> {
  if (!secret) {
    throw new Error(
      `Cloudflare returned no client secret for service token "${tokenName}". Nothing was stored. ` +
        'Run the rotate action to get one.',
    )
  }
  try {
    await ctx.storeSecret(secretKey, secret, environment ? { environment } : undefined)
  } catch (err) {
    throw new Error(
      `Service token "${tokenName}" has a new secret and storing it under ${secretKey} failed: ` +
        `${(err as Error).message}\n  Cloudflare will not show that secret again. Fix what stopped ` +
        'the write, then run the rotate action (with --yes) to mint one that can be stored.',
      { cause: err },
    )
  }
}

/**
 * Store the client id beside the secret, when the config names a key for it.
 *
 * It runs after the secret is safe, and a failure here loses nothing: the id
 * is not a secret and Cloudflare shows it again, so the error carries it.
 */
async function storeClientId(
  ctx: ApplyContext,
  clientIdKey: string | undefined,
  clientId: string,
  tokenName: string,
  environment?: string,
): Promise<void> {
  if (clientIdKey === undefined) return
  try {
    await ctx.storeSecret(clientIdKey, clientId, environment ? { environment } : undefined)
  } catch (err) {
    throw new Error(
      `The secret of service token "${tokenName}" is stored, and storing its client id under ` +
        `${clientIdKey} failed: ${(err as Error).message}\n  The id is ${clientId}: it is not a ` +
        'secret, so put it under that key by hand. Nothing needs to be rotated.',
      { cause: err },
    )
  }
}

// ── Decisions shared by apply and plan ────────────────────────────────────

/** Why an apply refuses the organisation it found, or undefined. */
function teamDomainRefusal(
  declared: string | undefined,
  live: string,
  accountId: string,
): string | undefined {
  if (declared === undefined || live === '' || live === declared) return undefined
  return (
    `refusing to apply: this instance declares teamDomain "${declared}", but the ` +
    `Zero Trust organisation on account ${accountId} answers "${live}". A ` +
    `Worker derives the issuer it verifies every assertion against from that value, so ` +
    `applying over this would leave an application nobody can reach and nothing saying ` +
    `why. Somebody renamed the team: put the new name in this file.`
  )
}

const listApps = (token: string, account: string): Promise<CfApp[]> =>
  cf<CfApp[]>(token, 'GET', `${account}/access/apps?per_page=500`)

/** What a plan says of something a list does not show to a token that may not read it. */
const unreadable = (what: string, permission: string): PlanStep => ({
  action: 'unknown',
  what,
  why:
    'not listed, and this token was not shown to be able to read these, so it may well exist. ' +
    `Reading them needs "${permission}"`,
})

const serviceTokenAbsent = (name: string, heldElsewhere: boolean): string =>
  `Service token "${name}" does not exist yet. An apply does not create it, ` +
  (heldElsewhere
    ? 'and this instance says the token is held elsewhere: mint it where its secret is kept, ' +
      'then apply again.'
    : 'because its secret is shown once and only an action may store it: run ' +
      '`zbc run <env> <this instance> mint`, commit secrets.yaml, and apply again.')

/**
 * The policies this instance owns. Up to TWO: the people, and the machines.
 * A bypass declares its one policy and nothing else; the schema has already
 * refused one that names people or tokens.
 */
function declaredPolicies(
  config: {
    bypass: boolean
    policyName: string
    emails: string[]
    sessionDuration: string
    serviceTokenName?: string
    serviceTokenPolicyName?: string
  },
  serviceTokenIds: string[],
): DeclaredPolicy[] {
  if (config.bypass) return [{ name: config.policyName, admits: 'everyone' }]
  const declared: DeclaredPolicy[] = []
  if (config.emails.length > 0) {
    declared.push({
      name: config.policyName,
      admits: 'emails',
      emails: config.emails,
      sessionDuration: config.sessionDuration,
    })
  }
  if (serviceTokenIds.length > 0) {
    declared.push({
      name: serviceTokenPolicyNameFor(config),
      admits: 'service-tokens',
      tokenIds: serviceTokenIds,
      sessionDuration: config.sessionDuration,
    })
  }
  return declared
}

/** An undeclared policy as a line: its name, its decision and whom it admits. */
function describePolicy(policy: AccessPolicy): string {
  const admittedBy =
    policyEmails(policy)?.join(', ') ??
    policyServiceTokens(policy)
      ?.map((id) => `service token ${id}`)
      .join(', ') ??
    'not by address or service token'
  return `"${policy.name}" (${policy.decision}, ${admittedBy})`
}

/**
 * Settings of an application this module never sends, each with what makes it
 * worth a line: a value somebody set. The apply's PUT is the whole application,
 * and Cloudflare's API reference gives a field left out its default and does not
 * say the old value is kept.
 */
const NOT_SENT: Record<string, (value: unknown) => boolean> = {
  allowed_idps: (v) => Array.isArray(v) && v.length > 0,
  allow_authenticate_via_warp: (v) => v === true,
  allow_iframe: (v) => v === true,
  auto_redirect_to_identity: (v) => v === true,
  cors_headers: (v) => typeof v === 'object' && v !== null && Object.keys(v).length > 0,
  custom_deny_message: (v) => typeof v === 'string' && v !== '',
  custom_deny_url: (v) => typeof v === 'string' && v !== '',
  custom_non_identity_deny_url: (v) => typeof v === 'string' && v !== '',
  custom_pages: (v) => Array.isArray(v) && v.length > 0,
  // Cloudflare lists the domain itself here; more than that was added.
  destinations: (v) => Array.isArray(v) && v.length > 1,
  logo_url: (v) => typeof v === 'string' && v !== '',
  options_preflight_bypass: (v) => v === true,
  same_site_cookie_attribute: (v) => typeof v === 'string' && !['', 'none'].includes(v),
  service_auth_401_redirect: (v) => v === true,
  skip_interstitial: (v) => v === true,
  tags: (v) => Array.isArray(v) && v.length > 0,
}

/** One field of an application as a plan shows it. */
const fieldText = (value: unknown): string =>
  typeof value === 'string' ? value : (JSON.stringify(value) ?? '(unset)')

export const cloudflareAccessModule = defineModule({
  name: 'cloudflare-access',
  configSchema,
  outputs: z.object({
    appId: z.string(),
    /**
     * The application's audience tag, for a Worker that verifies assertions.
     * Empty when Cloudflare did not return one; never malformed, because a
     * present tag that is not 64 hex characters fails the apply
     * (`assertAudience`).
     */
    aud: z.string(),
    /** Passed on so a Worker derives its issuer and JWKS URL from one value. */
    teamDomain: z.string(),
    /** What the organisation is called after this apply. Cosmetic. */
    orgName: z.string(),
    /** How a person may authenticate after this apply. Empty means nobody can. */
    identityProviders: z.array(z.string()),
    /** Providers the organisation offers that nothing here declares. */
    undeclaredIdentityProviders: z.array(z.string()),
    appDomain: z.string(),
    /** Who the people policy admits, after this apply. */
    emails: z.array(z.string()),
    /** The people policy's id, or empty when no people are declared. */
    policyId: z.string(),
    /** Every policy this instance declares, by id, people first. */
    policyIds: z.array(z.string()),
    /** Every service token admitted without a person: referenced and minted. */
    serviceTokenIds: z.array(z.string()),
    /** The token this module MINTS, if one is declared. Empty otherwise. */
    serviceTokenId: z.string(),
    /** Safe to output: the id is not a secret. */
    clientId: z.string(),
    /**
     * Always false: an apply creates no service token (the `mint` action does).
     * Kept so an importer that reads it keeps resolving.
     */
    created: z.boolean(),
    /** Whether the application was created by this apply. */
    appCreated: z.boolean(),
    /** Policies on this application that nothing here declares, after this apply. */
    undeclared: z.array(z.string()),
    changed: z.boolean(),
  }),
  async apply(config, ctx) {
    const token = resolveAccessToken(config.apiToken, ctx)
    const account = `/accounts/${config.accountId}`
    const domain = normalizeDomain(config.domain)

    // The secret the minted token's holders use. Not needed to converge
    // anything here; required so that a token whose secret nobody stored is
    // found on an apply and not on the day a caller needs it.
    if (typeof config.serviceTokenSecret === 'string') {
      ctx.secret(config.serviceTokenSecret, {
        field: `serviceTokenSecret (the client secret of "${config.serviceTokenName}"; the mint and rotate actions store it)`,
      })
    }

    // Resolved before anything is called, so a service token instance that is
    // not imported fails while nothing has been touched.
    const referencedTokenIds = config.serviceTokens.map((ref, index) =>
      ctx.output(ref, `serviceTokens[${index}]`),
    )

    // 1. The organisation. Two fields off one endpoint, treated in OPPOSITE
    //    ways, and the asymmetry is the whole of this step.
    //
    //    `auth_domain` is COMPARED FIRST and only ever ECHOED BACK. A consumer
    //    Worker derives the issuer it verifies every assertion against from
    //    that string, so a rename in the dashboard that nobody wrote down here
    //    is a silent lockout and this is the only place it can be caught. The
    //    rename below cannot omit the field, because Cloudflare has no PATCH
    //    for this resource and refuses a partial write; what makes that safe is
    //    that the comparison has already thrown unless the value being echoed
    //    is the one live on the account.
    //
    //    Reading needs a scope this module can otherwise live without, so a
    //    failure to READ is a warning and the guard is skipped. A failure to
    //    WRITE is not a warning: somebody asked for that rename in a file.
    let orgName = ''
    let orgRenamed = false
    try {
      const org = await cf<CfOrg>(token, 'GET', `${account}/access/organizations`)
      const live = (org.auth_domain ?? '').trim()
      const normalized = live.toLowerCase()
      const refusal = teamDomainRefusal(config.teamDomain, normalized, config.accountId)
      if (refusal) throw new Error(refusal)
      if (config.teamDomain === undefined) {
        console.log(
          `  Zero Trust organisation: ${normalized || '(no team domain)'}; this instance ` +
            `declares no teamDomain, so nothing is compared. Declare it if anything verifies ` +
            `an Access assertion issued by this organisation.`,
        )
      } else {
        console.log(`  Zero Trust organisation: ${normalized} (matches this instance)`)
      }
      orgName = (org.name ?? '').trim()

      if (config.orgName !== undefined && orgName !== config.orgName) {
        // ⚠️ THE WRITE HAS TO CARRY `auth_domain`, and this is the one place in
        // this module where that is true. Measured on a live account on
        // 2026-08-18: `PUT /access/organizations` with `{name}` alone is
        // refused with `11004 access.api.error.invalid_auth_domain`. There is
        // no PATCH for this resource, so the update is a full replace and the
        // field cannot be left out.
        //
        // What keeps the guarantee is the ORDER, not the omission. The check
        // above has already run and has already thrown unless the live
        // `auth_domain` equals the declared `teamDomain`, so what goes back is
        // the value that was just read and verified. The apply can therefore
        // ECHO the team domain and can never CHANGE it, which is the property
        // the guard exists to hold. Read `live` here as "the verified value",
        // and never replace it with `config.teamDomain`: they are equal by the
        // time this line runs, and only one of them is a fact about the account
        // rather than a hope from a file.
        if (live === '') {
          throw new Error(
            `refusing to apply: this organisation reports no auth_domain, so renaming it would ` +
              `have to invent one, and a Worker's issuer is derived from that value. Set the ` +
              `team domain in the dashboard first, then apply.`,
          )
        }
        const was = orgName === '' ? '(unnamed)' : orgName
        await cf<CfOrg>(token, 'PUT', `${account}/access/organizations`, {
          name: config.orgName,
          auth_domain: live,
        })

        // Read it back with a FRESH GET rather than trusting the response to
        // the write. `name` and `auth_domain` are two fields on one object and
        // "does renaming the organisation move the team domain too" is not a
        // question to settle by assumption on an application somebody is signed
        // in to. If it ever does move, this is a hard error naming both values,
        // because the application is unreachable from that moment and no later
        // step would notice.
        const after = await cf<CfOrg>(token, 'GET', `${account}/access/organizations`)
        const domainAfter = (after.auth_domain ?? '').trim().toLowerCase()
        if (domainAfter !== '' && domainAfter !== config.teamDomain) {
          throw new Error(
            `refusing to apply: renaming the organisation to "${config.orgName}" also moved ` +
              `auth_domain from "${config.teamDomain}" to "${domainAfter}". A Worker's issuer is ` +
              `derived from that value, so the application is unreachable until one of the two ` +
              `is put back by hand in the dashboard.`,
          )
        }
        orgName = (after.name ?? '').trim()
        orgRenamed = true
        console.log(`    renamed the organisation: ${was} -> ${orgName}`)
      }
    } catch (cause) {
      if ((cause as Error).message.startsWith('refusing to apply')) throw cause
      // A read this instance can live without is a warning. A read it CANNOT is
      // not: `orgName` is a rename somebody asked for in a file, and warning
      // about it would leave the apply reporting success over a sign-in screen
      // that still says whatever it said before. Same rule as the identity
      // providers below, for the same reason.
      if (config.orgName !== undefined) throw cause
      console.log(
        `  ⚠️ Could not read the Zero Trust organisation (${(cause as Error).message}). Any ` +
          `declared teamDomain is therefore UNCHECKED this apply. Grant "Access: Organizations ` +
          `Read" to the token this instance imports to get the check back, and "Access: ` +
          `Organizations Write" as well if it declares an orgName.`,
      )
    }

    // 2. The identity providers: HOW a person authenticates, as against WHICH
    //    people the policies further down then admit. Both are required and
    //    neither is sufficient, which is why they live in one file.
    //
    //    ORGANISATION-LEVEL. Undeclared providers are reported and kept. An
    //    extra provider is NOT an open door the way an extra allow policy is,
    //    because the policies still decide who gets through; it is a way to
    //    authenticate that nobody wrote down, which is worth a line and not
    //    worth a deletion, least of all a deletion that reaches every other
    //    application in the account.
    const identityProviders: string[] = []
    const undeclaredIdps: string[] = []
    let idpsCreated = 0
    try {
      const listed = async () =>
        planIdentityProviders({
          declared: config.identityProviders,
          actual: await cf<IdentityProvider[]>(
            token,
            'GET',
            `${account}/access/identity_providers`,
          ),
        })
      let plan = await listed()
      if (plan.create.length > 0) {
        await awaitRead(token, account, 'providers', `the sign-in method "${plan.create[0]}"`)
        plan = await listed()
      }

      for (const type of plan.create) {
        await cf(token, 'POST', `${account}/access/identity_providers`, {
          type,
          name: IDENTITY_PROVIDER_NAMES[type] ?? type,
          config: {},
        })
        idpsCreated++
        identityProviders.push(type)
        console.log(`    + added the "${IDENTITY_PROVIDER_NAMES[type] ?? type}" way to sign in`)
      }
      for (const provider of plan.present) {
        identityProviders.push(provider.type)
      }
      for (const provider of plan.undeclared) {
        undeclaredIdps.push(provider.type)
        console.log(
          `    · "${provider.type}" is offered by this organisation and is declared nowhere. ` +
            `Kept: the policies still decide who gets through, so it is not an open door, and ` +
            `this list is shared with every other application in the account.`,
        )
      }
      if (
        config.emails.length > 0 &&
        config.identityProviders.length === 0 &&
        plan.undeclared.length === 0
      ) {
        console.log(
          `  ⚠️ This organisation offers NO way to sign in, and this instance declares none. ` +
            `Every person on the policy below will be refused. Add 'onetimepin' to ` +
            `identityProviders, or add a provider in the dashboard.`,
        )
      }
    } catch (cause) {
      if (config.identityProviders.length > 0) throw cause
      console.log(
        `  ⚠️ Could not read the identity providers (${(cause as Error).message}). This instance ` +
          `declares none, so nothing was going to change; grant "Access: Identity Providers ` +
          `Read" to see how people sign in.`,
      )
    }

    // 3. List before creating, always. An account with no Zero Trust
    //    organisation fails here, which is the right place for it to fail:
    //    creating the organisation is a console step and is nobody's apply.
    let apps: CfApp[]
    try {
      apps = await listApps(token, account)
    } catch (cause) {
      throw new Error(
        `refusing to apply: could not list Access applications on account ${config.accountId}: ` +
          `${(cause as Error).message}. If this account has no Zero Trust organisation yet, that ` +
          `is a one-time step in the Cloudflare dashboard and nothing here can do it. If it has ` +
          `one, check the imported token holds "Access: Apps and Policies Read".`,
        { cause },
      )
    }

    let found = findApp(apps, { name: config.name, domain })
    if (!found) {
      await awaitRead(token, account, 'apps', `the Access application on ${domain}`)
      found = findApp(await listApps(token, account), { name: config.name, domain })
    }
    const body = appBody({ ...config, domain })

    let app: CfApp
    let appChanged: boolean
    if (found) {
      // ALWAYS a PUT, even when everything agrees: a converge that skips the
      // write leaves whatever the dashboard did to the fields this module owns.
      // What it reports is now derived from the body it is about to send, so
      // every field it writes is a field it compares; see `appDiffers` for why
      // the previous three-field subset was worse than no comparison.
      const differing = appDiffers(body, found.app as unknown as Record<string, unknown>)
      appChanged = differing.length > 0
      app = await cf<CfApp>(token, 'PUT', `${account}/access/apps/${found.app.id}`, body)
      console.log(
        `  Converged Access application "${config.name}" on ${domain} (${app.id}, matched by ` +
          `${found.by})` +
          (appChanged ? `; changed ${differing.join(', ')}` : ''),
      )
    } else {
      app = await cf<CfApp>(token, 'POST', `${account}/access/apps`, body)
      appChanged = true
      console.log(`  Created Access application "${config.name}" on ${domain} (${app.id})`)
    }

    // 3b. The audience, before anything is minted or any policy written: a
    //     malformed one stops here, and an absent one is said out loud.
    assertAudience(app.aud, domain)
    if (!app.aud) {
      console.log(
        `  ⚠️ The Access application on ${domain} came back with no audience tag. The aud ` +
          `output is empty, and an instance that reads it (a Worker verifying assertions) ` +
          `will be refused at its apply.`,
      )
    }

    // 4. The service token this module owns, if one is declared. Found, never
    //    made: an apply that created it would hold a secret it may not store
    //    (ADR-0023) and must not print.
    let mintedTokenId = ''
    let clientId = ''
    if (config.serviceTokenName !== undefined) {
      let svc = await findServiceToken(token, account, config.serviceTokenName)
      if (!svc) {
        const what = `the policy of service token "${config.serviceTokenName}"`
        await awaitRead(token, account, 'serviceTokens', what)
        svc = await findServiceToken(token, account, config.serviceTokenName)
      }
      if (!svc) {
        throw new Error(
          serviceTokenAbsent(config.serviceTokenName, config.serviceTokenHeldElsewhere === true),
        )
      }
      console.log(`  Service token "${config.serviceTokenName}" (${svc.id}) exists`)
      mintedTokenId = svc.id
      clientId = svc.client_id
    }

    const serviceTokenIds = [...referencedTokenIds, ...(mintedTokenId ? [mintedTokenId] : [])]

    // 5. Converge the policies this instance owns, and report every other.
    //
    //    Up to TWO: the people, and the machines. They are planned separately
    //    and each is compared against its OWN idea of a match, so a Service Auth
    //    policy existing cannot make an `everyone` rule beside the addresses
    //    look acceptable.
    const declared = declaredPolicies(config, serviceTokenIds)

    const listed = async () =>
      planPolicies({
        declared,
        actual: await cf<AccessPolicy[]>(token, 'GET', `${account}/access/apps/${app.id}/policies`),
      })
    let plan = await listed()
    // An application made a moment ago holds none, so there is nothing to miss on it.
    const missing = found && plan.plans.find((step) => step.action === 'create')
    if (missing) {
      await awaitRead(token, account, 'policies', `the policy "${missing.declared.name}"`)
      plan = await listed()
    }

    const policyIds: string[] = []
    let rewrote = false
    for (const step of plan.plans) {
      const policyBody = policyBodyFor(step.declared)

      if (step.action === 'create') {
        const created = await cf<{ id: string }>(
          token,
          'POST',
          `${account}/access/apps/${app.id}/policies`,
          policyBody,
        )
        policyIds.push(created.id)
        rewrote = true
        console.log(
          `    + created policy "${step.declared.name}" admitting ${admits(step.declared)}`,
        )
      } else if (step.action === 'update') {
        policyIds.push(step.mine!.id)
        rewrote = true
        await cf(
          token,
          'PUT',
          `${account}/access/apps/${app.id}/policies/${step.mine!.id}`,
          policyBody,
        )
        console.log(
          `    ~ rewrote policy "${step.declared.name}" (${step.reason}) to admit ` +
            `${admits(step.declared)}`,
        )
      } else {
        policyIds.push(step.mine!.id)
        console.log(`    = policy "${step.declared.name}" already admits ${admits(step.declared)}`)
      }
    }

    // The people policy is first when it is declared at all; empty otherwise.
    const policyId = config.emails.length > 0 ? (policyIds[0] ?? '') : ''

    // 6. Anything else on this application. Loud, because unlike an undeclared
    //    DNS record, an undeclared policy is somebody's way in.
    //
    //    `remaining` is what is still there when this loop ends, and it is what
    //    the `undeclared` output reports. Reporting `plan.undeclared` instead
    //    would be reporting the policies this apply just deleted, which reads as
    //    drift that survived rather than drift that was fixed.
    const remaining: AccessPolicy[] = []
    let deleted = 0
    for (const policy of plan.undeclared) {
      const description = describePolicy(policy)
      if (config.allowDelete) {
        await cf(token, 'DELETE', `${account}/access/apps/${app.id}/policies/${policy.id}`)
        deleted++
        console.log(`    - deleted undeclared policy ${description}`)
      } else {
        remaining.push(policy)
        console.log(
          `    ‼️ DRIFT: policy ${description} is on this application and is declared nowhere. ` +
            `If it decides "allow", somebody can reach this application who is not in this ` +
            `file. Remove it in the dashboard, or set allowDelete: true on this instance.`,
        )
      }
    }

    // 7. What a verifying consumer needs, printed as well as returned: an apply
    //    nobody can read is an apply nobody can check.
    if (config.bypass) {
      console.log(
        `  ‼️ BYPASS: ${domain} asks for NO sign-in. Anyone on the internet reaches it, and ` +
          `what answers there must authenticate every request itself.`,
      )
    } else {
      console.log(`  Access is now the way in to ${domain}:`)
    }
    if (config.teamDomain !== undefined) console.log(`      team domain  ${config.teamDomain}`)
    if (app.aud) console.log(`      audience     ${app.aud}`)
    if (config.emails.length > 0) {
      console.log(
        `      sign in with ${signInWith({ declared: identityProviders, undeclared: undeclaredIdps })}`,
      )
      console.log(`      admits       ${config.emails.join(', ')}`)
    }
    if (serviceTokenIds.length > 0) {
      console.log(`      and          ${serviceTokenIds.length} service token(s), without a person`)
    }

    return {
      appId: app.id,
      aud: app.aud ?? '',
      teamDomain: config.teamDomain ?? '',
      orgName,
      identityProviders,
      undeclaredIdentityProviders: undeclaredIdps,
      appDomain: domain,
      emails: [...config.emails],
      policyId,
      policyIds,
      serviceTokenIds,
      serviceTokenId: mintedTokenId,
      clientId,
      created: false,
      appCreated: found === undefined,
      // What is still undeclared AFTER this apply, not what was before it.
      undeclared: remaining.map((policy) => `${policy.name} (${policy.decision})`),
      changed: appChanged || rewrote || deleted > 0 || orgRenamed || idpsCreated > 0,
    }
  },
  async plan(config, ctx) {
    const read = cloudflareApi.planTokenFor(config.apiToken, ctx)
    const token = read.token
    const account = `/accounts/${config.accountId}`
    const domain = normalizeDomain(config.domain)
    const steps: PlanStep[] = cloudflareApi.standInStep(read)

    if (typeof config.serviceTokenSecret === 'string') {
      ctx.secret(config.serviceTokenSecret, { field: 'serviceTokenSecret' })
    }
    // An id that only an apply produces: the policy that names it can't be compared.
    let unknownTokens = 0
    const referencedTokenIds = config.serviceTokens.map((ref, index) => {
      try {
        return ctx.output(ref, `serviceTokens[${index}]`)
      } catch (err) {
        if (!cloudflareApi.isUnknownOutput(err)) throw err
        unknownTokens += 1
        return `the id from ${ref.from}`
      }
    })

    // The organisation: read for what an apply would refuse, or rename.
    if (config.teamDomain !== undefined || config.orgName !== undefined) {
      try {
        const org = await cf<CfOrg>(token, 'GET', `${account}/access/organizations`)
        const live = (org.auth_domain ?? '').trim().toLowerCase()
        const refusal = teamDomainRefusal(config.teamDomain, live, config.accountId)
        if (refusal) {
          steps.push({
            action: 'unknown',
            what: 'an apply would fail',
            why: refusal,
            applyFails: true,
          })
        }
        const name = (org.name ?? '').trim()
        if (config.orgName !== undefined && name !== config.orgName && live === '') {
          // An apply refuses a rename it would have to invent the team domain for.
          steps.push({
            action: 'unknown',
            what: 'an apply would fail',
            why: 'the organisation reports no auth_domain, so it cannot be renamed yet',
            applyFails: true,
          })
        } else if (config.orgName !== undefined && name !== config.orgName) {
          steps.push({
            action: 'change',
            what: 'organisation name',
            from: name || '(unnamed)',
            to: config.orgName,
          })
        }
      } catch (err) {
        steps.push({
          action: 'unknown',
          what: 'Zero Trust organisation',
          why: (err as Error).message,
        })
      }
    }

    // Every Access list here answers empty, not refused, to a token that may not
    // read it, so nothing is "to create" until a read that does refuse has answered.
    const reads = new Map<Read, Promise<boolean>>()
    const mayRead = (kind: Read) => {
      const asked = reads.get(kind) ?? look(token, account, kind).then((said) => said === 'yes')
      reads.set(kind, asked)
      return asked
    }

    // Identity providers: only a declared one is ever added.
    try {
      const actual = await cf<IdentityProvider[]>(
        token,
        'GET',
        `${account}/access/identity_providers`,
      )
      const providers = planIdentityProviders({ declared: config.identityProviders, actual })
      for (const type of providers.create) {
        const what = `sign-in method ${type}`
        steps.push(
          (await mayRead('providers'))
            ? { action: 'create', what }
            : unreadable(what, READS.providers.permission),
        )
      }
    } catch (err) {
      if (config.identityProviders.length > 0) throw err
    }

    const found = findApp(await listApps(token, account), { name: config.name, domain })
    const body = appBody({ ...config, domain })
    const what = `application "${config.name}" on ${domain}`
    if (!found) {
      steps.push(
        (await mayRead('apps'))
          ? { action: 'create', what }
          : unreadable(what, READS.apps.permission),
      )
    } else {
      const live = found.app as unknown as Record<string, unknown>
      const differing = appDiffers(body, live)
      for (const key of differing) {
        steps.push({
          action: 'change',
          what: `${what}: ${key}`,
          from: fieldText(live[key]),
          to: fieldText(body[key]),
        })
      }
      if (differing.length === 0) steps.push({ action: 'keep', what, why: 'as declared' })
      for (const [key, isSet] of Object.entries(NOT_SENT)) {
        if (key in body || !isSet(live[key])) continue
        steps.push({
          action: 'unknown',
          what: `${what}: ${key}`,
          from: fieldText(live[key]),
          why:
            'set on the application and not declared here. An apply sends the whole application ' +
            'without it, so it may return to its default',
        })
      }
    }

    let mintedTokenId = ''
    let clientId = ''
    // Stands in for the id of a service token this token cannot look up.
    let unreadTokenId = ''
    if (config.serviceTokenName !== undefined) {
      const svc = await findServiceToken(token, account, config.serviceTokenName)
      if (svc) {
        mintedTokenId = svc.id
        clientId = svc.client_id
      } else if (await mayRead('serviceTokens')) {
        throw new Error(
          serviceTokenAbsent(config.serviceTokenName, config.serviceTokenHeldElsewhere === true),
        )
      } else {
        const named = `service token "${config.serviceTokenName}"`
        steps.push(unreadable(named, READS.serviceTokens.permission))
        unreadTokenId = `the id of ${config.serviceTokenName}`
      }
    }

    const declared = declaredPolicies(config, [
      ...referencedTokenIds,
      ...[mintedTokenId, unreadTokenId].filter(Boolean),
    ])
    // A new application holds no policy yet, so there is none to read.
    const actual = found
      ? await cf<AccessPolicy[]>(token, 'GET', `${account}/access/apps/${found.app.id}/policies`)
      : []
    const plan = planPolicies({ declared, actual })

    for (const step of plan.plans) {
      const policy = `policy "${step.declared.name}"`
      if (step.action === 'create') {
        // On an application that is itself to be made, the policy is new with it.
        const kind = found ? 'policies' : 'apps'
        steps.push(
          (await mayRead(kind))
            ? { action: 'create', what: policy, to: `admits ${admits(step.declared)}` }
            : unreadable(policy, READS[kind].permission),
        )
      } else if (step.declared.admits === 'service-tokens' && (unknownTokens || unreadTokenId)) {
        steps.push({
          action: 'unknown',
          what: policy,
          why: unreadTokenId
            ? 'it names a service token this token cannot read'
            : 'it names a service token whose id exists only after an apply',
        })
      } else if (step.action === 'update') {
        steps.push({
          action: 'change',
          what: policy,
          from: step.reason,
          to: `admits ${admits(step.declared)}`,
        })
      } else {
        steps.push({ action: 'keep', what: policy, why: `admits ${admits(step.declared)}` })
      }
    }
    for (const policy of plan.undeclared) {
      steps.push(
        config.allowDelete
          ? { action: 'delete', what: `policy ${describePolicy(policy)}`, why: 'undeclared' }
          : {
              action: 'keep',
              what: `policy ${describePolicy(policy)}`,
              why: 'declared nowhere; allowDelete is off',
            },
      )
    }

    return {
      steps,
      outputs: {
        appDomain: domain,
        teamDomain: config.teamDomain ?? '',
        emails: [...config.emails],
        ...(found ? { appId: found.app.id } : {}),
        ...(found?.app.aud ? { aud: found.app.aud } : {}),
        ...(mintedTokenId ? { serviceTokenId: mintedTokenId, clientId } : {}),
      },
    }
  },
  actions: {
    mint: {
      description:
        'Create the service token named by serviceTokenName and store its client secret under serviceTokenSecret',
      async run(config, ctx) {
        const { name, secretKey, clientIdKey, environment, place } = mintedToken(config)
        // Before Cloudflare is asked: a secret with nowhere to go must not be made.
        assertCanStore(ctx, environment)
        const token = resolveAccessToken(config.apiToken, ctx)
        const account = `/accounts/${config.accountId}`
        let existing = await findServiceToken(token, account, name)
        if (!existing) {
          await awaitRead(token, account, 'serviceTokens', `service token "${name}"`)
          existing = await findServiceToken(token, account, name)
        }
        if (existing) {
          throw new Error(
            `Service token "${name}" (${existing.id}) already exists, and Cloudflare does not show an ` +
              `existing token's secret. If you hold it, put it in secrets.yaml under ${place}. ` +
              'If nobody does, run the rotate action (with --yes): the old secret stops working at once.',
          )
        }
        const svc = await cf<ServiceToken>(token, 'POST', `${account}/access/service_tokens`, {
          name,
          duration: '8760h', // one year; Cloudflare's max, and expiry here is an outage
        })
        await storeShownOnce(ctx, secretKey, svc.client_secret ?? '', name, environment)
        await storeClientId(ctx, clientIdKey, svc.client_id, name, environment)
        console.log(`  Created service token "${name}" (${svc.id}), client id ${svc.client_id}`)
        console.log(
          `  Its secret is under ${place}${clientIdKey ? `, its client id under ${clientIdKey} beside it` : ''}. ` +
            'Apply this instance to admit the token.',
        )
      },
    },
    rotate: {
      description:
        "Replace the service token's client secret and store the new one; the old secret stops working at once",
      irreversible: true,
      async run(config, ctx) {
        const { name, secretKey, clientIdKey, environment, place } = mintedToken(config)
        // Before Cloudflare is asked: a secret with nowhere to go must not be made.
        assertCanStore(ctx, environment)
        const token = resolveAccessToken(config.apiToken, ctx)
        const account = `/accounts/${config.accountId}`
        const svc = await findServiceToken(token, account, name)
        if (!svc) {
          throw new Error(
            `Service token "${name}" does not exist, so there is nothing to rotate. Run the mint action.`,
          )
        }
        const fresh = await cf<ServiceToken>(
          token,
          'POST',
          `${account}/access/service_tokens/${svc.id}/rotate`,
        )
        await storeShownOnce(ctx, secretKey, fresh.client_secret ?? '', name, environment)
        await storeClientId(ctx, clientIdKey, svc.client_id, name, environment)
        console.log(`  ROTATED service token "${name}" (${svc.id}): the old secret is dead`)
        console.log(`  The new one is under ${place}. Whatever holds the old secret needs it now.`)
      },
    },
  },
})
