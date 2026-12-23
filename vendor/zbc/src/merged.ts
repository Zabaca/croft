import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { z } from 'zod'

/**
 * Is each file a module is about to run merged: on the project's main branch,
 * as its remote has it NOW, with the same content?
 *
 * For a change that cannot be taken back by applying again, a database
 * migration first among them. The answer is the remote's, never a local
 * `origin/main`: a CI checkout has none, and a laptop that is behind has a
 * stale one. Only the files named are compared, so nothing else a checkout
 * holds (an edited instance file, an unrelated commit) is refused. Asking moves
 * no ref of the checkout's, nor its `FETCH_HEAD`, nor its shallow boundary.
 */

/**
 * The environment variable that lets named files through unmerged, as
 * `<database>:<file>@<content>`, comma-separated. It names one content of one
 * file for one database, so left set in a shell it allows nothing else.
 */
export const ALLOW_UNMERGED = 'ZBC_ALLOW_UNMERGED'

/** The `requireMerged` key of a module's config. */
export const requireMergedSchema = z
  .union([z.boolean(), z.object({ branch: z.string().min(1) })])
  .optional()

/** The folder as the main branch holds it. */
export interface MainFolder {
  /** `origin/main (1a2b3c4)`. */
  ref: string
  /** The branch's own name, `main`. */
  branch: string
  /** Every file that branch holds in the folder, by its path in it. */
  files: string[]
  /** That branch's text of one; undefined when it has none. */
  read(file: string): string | undefined
  /** Files asked about that differ from it and run all the same, named in `ZBC_ALLOW_UNMERGED`. */
  allowed?: string[]
}

export interface GuardMergedOptions {
  /** The instance's `requireMerged`, as configured. */
  setting: z.infer<typeof requireMergedSchema>
  /** How a message names the caller: `d1 "app-prod"`. */
  label: string
  /** The database the files would run on. */
  database: string
  projectRoot: string
  /** `migrationsDir`, relative to the project root. */
  dir: string | undefined
  /** The files in it that would run, by path in the folder. Asked only when they are checked. */
  files: () => string[]
  /**
   * Ask with reads alone, for a plan: nothing is fetched, and a main branch this
   * checkout does not hold is an error marked `zbc.merged.notFetched`.
   */
  readOnly?: boolean
  /** What else than its content decides how a file runs, for a module that has such a thing. */
  decidedBy?: {
    /** As this checkout has it. It is part of what the override names. */
    here: (file: string) => string
    /** As the main branch has it; undefined when it has none. */
    there: (file: string, main: MainFolder) => string | undefined
    /** What a refusal says when the two differ. */
    why: string
  }
}

/** Long enough for a first fetch, short enough that a stuck connection fails the apply. */
const GIT_TIMEOUT_MS = 120_000

/**
 * What `zbc plan` sets before every command: `core.fsmonitor` names a program.
 * The plan's guard matches this and the arguments after it (`read-only.ts`).
 */
const QUIETLY = ['-c', 'core.fsmonitor=false']

/** Keeps a read from writing: no index refresh, no object a partial clone lacks. */
const READS_ONLY = { GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' }

type Git = (cwd: string, args: string[]) => string

/** Run git in `cwd`, or throw with what it said. */
function runGit(cwd: string, args: string[], extra: Record<string, string> = {}): string {
  const env: Record<string, string | undefined> = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    ...extra,
  }
  // Set by a git hook that runs an apply, and each of them outranks `cwd`.
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'])
    delete env[key]
  const res = spawnSync('git', args, {
    cwd,
    env,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  })
  if (res.status !== 0 || res.error) {
    const said = res.stderr?.toString().trim() || res.error?.message || `exit ${res.status}`
    // Past the `-c <setting>` a plan's commands start with.
    const command = args[args[0] === '-c' ? 2 : 0]
    // A remote URL may carry a token.
    throw new Error(`git ${command}: ${said.replace(/\/\/[^/@\s]+@/g, '//')}`)
  }
  return res.stdout.toString()
}

const git: Git = (cwd, args) => runGit(cwd, args)

const readingGit: Git = (cwd, args) => runGit(cwd, [...QUIETLY, ...args], READS_ONLY)

/** `git`, for a command that reaches the remote: in CI a failure is usually the job's credentials. */
function askRemote(run: Git, cwd: string, args: string[]): string {
  try {
    return run(cwd, args)
  } catch (err) {
    if (!process.env.CI) throw err
    throw new Error(
      `${(err as Error).message}\nIn CI the job has to be able to fetch from the remote. On GitHub ` +
        'Actions: `permissions: contents: read`, and leave `persist-credentials` on at actions/checkout.',
      { cause: err },
    )
  }
}

/** The remote asked: `origin`, or the only one there is. */
function remoteOf(run: Git, top: string): string {
  const remotes = run(top, ['remote']).split('\n').filter(Boolean)
  if (remotes.includes('origin')) return 'origin'
  if (remotes.length === 1) return remotes[0]!
  throw new Error(
    remotes.length === 0
      ? 'this repository has no remote'
      : `this repository has no remote named origin, and several others (${remotes.join(', ')})`,
  )
}

/**
 * The main branch's newest commit, fetched if this checkout does not hold it,
 * or refused when only reads are to be made.
 */
function mainCommit(
  run: Git,
  top: string,
  branch: string | undefined,
  readOnly: boolean,
): { label: string; name: string; commit: string } {
  const remote = remoteOf(run, top)
  const listed = askRemote(run, top, [
    'ls-remote',
    '--symref',
    remote,
    branch === undefined ? 'HEAD' : `refs/heads/${branch}`,
  ])
  const name = branch ?? /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(listed)?.[1]
  if (name === undefined) {
    throw new Error(
      `${remote} does not say which branch is its main one: name it, requireMerged: { branch: 'main' }`,
    )
  }
  const sha = /^([0-9a-f]{40,})\t/m.exec(listed)?.[1]
  if (sha === undefined) throw new Error(`${remote} has no branch "${name}"`)
  const label = `${remote}/${name}`
  try {
    run(top, ['cat-file', '-e', `${sha}^{commit}`])
    return { label, name, commit: sha }
  } catch {
    if (readOnly) {
      const message = `${label} is at ${sha.slice(0, 7)}, which this checkout does not hold: run git fetch`
      throw Object.assign(new Error(message), { [Symbol.for('zbc.merged.notFetched')]: true })
    }
    // Not here yet. Fetched into a ref of our own, removed at once, so that
    // nothing of the checkout's moves: `--refmap=` keeps git from updating
    // `origin/<name>` on the side. No `--depth`, which would cut a shallow
    // checkout's history at this commit and leave it no merge base.
    const ref = `refs/zbc/merged/${randomUUID()}`
    askRemote(run, top, [
      'fetch',
      '--quiet',
      '--no-tags',
      '--no-recurse-submodules',
      '--no-write-fetch-head',
      '--refmap=',
      remote,
      `+refs/heads/${name}:${ref}`,
    ])
    try {
      return { label, name, commit: run(top, ['rev-parse', ref]).trim() }
    } finally {
      run(top, ['update-ref', '-d', ref])
    }
  }
}

/**
 * A module's whole `requireMerged` rule, called before it touches anything.
 * Unset, it says once what setting it would do. `true`, or a branch, throws
 * naming each file that is not on the main branch as it reads here and is not
 * named in `ZBC_ALLOW_UNMERGED`; else it answers with that branch's folder.
 */
export function guardMerged(opts: GuardMergedOptions): MainFolder | undefined {
  const { setting, label, dir } = opts
  if (dir === undefined) {
    if (!setting) return undefined
    throw new Error(
      'requireMerged guards the files of migrationsDir, and this instance declares no migrationsDir: set it, or remove the key.',
    )
  }
  if (setting === undefined) {
    console.log(
      `  ${label}: requireMerged is unset, so migrations run whether or not they are merged. ` +
        'requireMerged: true lets only migrations that are on the main branch reach this database; false (a preview) silences this line.',
    )
  }
  if (!setting) return undefined

  const run = opts.readOnly ? readingGit : git
  const files = opts.files()
  const local = new Map<string, string>()
  const onMain = new Map<string, string>()
  let main: MainFolder
  try {
    const top = fs.realpathSync(run(opts.projectRoot, ['rev-parse', '--show-toplevel']).trim())
    const folder = fs.realpathSync(path.resolve(opts.projectRoot, dir))
    const inRepo = path.relative(top, folder).split(path.sep).join('/')
    if (inRepo === '..' || inRepo.startsWith('../')) {
      throw new Error(`${dir} is outside this repository (${top})`)
    }
    const prefix = inRepo === '' ? '' : `${inRepo}/`
    const {
      label: remoteBranch,
      name,
      commit,
    } = mainCommit(
      run,
      top,
      typeof setting === 'object' ? setting.branch : undefined,
      opts.readOnly === true,
    )
    const listed = run(top, ['ls-tree', '-r', '-z', commit, ...(prefix ? ['--', prefix] : [])])
    for (const entry of listed.split('\0')) {
      const found = /^\d+ blob ([0-9a-f]+)\t([\s\S]+)$/.exec(entry)
      if (found) onMain.set(found[2]!.slice(prefix.length), found[1]!)
    }
    // `hash-object` on a path applies the same line-ending filters as a commit,
    // so a checkout that rewrote them still compares equal.
    const present = files.filter((f) => fs.existsSync(path.join(folder, f)))
    if (present.length > 0) {
      const ids = run(top, ['hash-object', '--', ...present.map((f) => prefix + f)]).split('\n')
      present.forEach((file, i) => local.set(file, ids[i]!))
    }
    main = {
      ref: `${remoteBranch} (${commit.slice(0, 7)})`,
      branch: name,
      files: [...onMain.keys()],
      read: (file) => {
        const id = onMain.get(file)
        return id === undefined ? undefined : run(top, ['cat-file', 'blob', id])
      },
    }
  } catch (err) {
    const wanted = typeof setting === 'object' ? `the branch ${setting.branch}` : 'the main branch'
    throw new Error(
      `${label}: not migrating, and nothing was touched: requireMerged is on, and ${wanted} ` +
        `could not be read. ${(err as Error).message}`,
      { cause: err },
    )
  }

  const allowed = new Set((process.env[ALLOW_UNMERGED] ?? '').split(',').map((t) => t.trim()))
  const refused: Array<{ file: string; why: string; token: string }> = []
  const passed: string[] = []
  for (const file of files) {
    const here = local.get(file)
    const there = onMain.get(file)
    const decided = here === undefined ? undefined : opts.decidedBy?.here(file)
    const why =
      here === undefined
        ? 'cannot be read here'
        : there === undefined
          ? 'not on that branch'
          : there !== here
            ? "differs from that branch's"
            : opts.decidedBy && opts.decidedBy.there(file, main) !== decided
              ? opts.decidedBy.why
              : undefined
    if (why === undefined) continue
    const content =
      decided === undefined
        ? (here ?? '')
        : createHash('sha256').update(`${here}\n${decided}`).digest('hex')
    const token = `${opts.database}:${file}@${content.slice(0, 12)}`
    if (allowed.has(token)) passed.push(file)
    else refused.push({ file, why, token })
  }

  if (refused.length > 0) {
    const error = new Error(
      `${label}: not migrating, and nothing was touched: requireMerged is on, and these files ` +
        `in ${dir} are not what ${main.ref} holds:\n` +
        refused.map((r) => `  ${r.file} (${r.why})`).join('\n') +
        `\nMerge them: commit, merge into ${main.branch}, push, and apply again. If that branch ` +
        'already has them, bring this checkout up to date instead.\n' +
        `Running them unmerged on database "${opts.database}" is a person's decision: an agent ` +
        `asks its user first. For one run, ${ALLOW_UNMERGED} takes:\n` +
        `  ${refused.map((r) => r.token).join(',')}`,
    )
    // Told apart from a branch that could not be read, which is not a refusal.
    throw Object.assign(error, { [Symbol.for('zbc.merged.refused')]: true })
  }
  if (passed.length > 0) {
    console.warn(
      `  ⚠ ${label}: running unmerged, allowed by ${ALLOW_UNMERGED}: ${passed.join(', ')}`,
    )
    main.allowed = passed
  }
  return main
}
