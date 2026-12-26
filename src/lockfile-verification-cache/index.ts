import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { restoreCache, saveCache } from '@actions/cache'
import { debug, getState, info, saveState, warning } from '@actions/core'
import { getExecOutput } from '@actions/exec'

import { removeWindowsExtendedPathPrefix } from '../windows-path/index.js'

/**
 * Where pnpm v11+ memoizes which lockfile passed which supply-chain policies.
 * A job without it re-checks every lockfile entry against the registry, which
 * on a large repository costs more than the install.
 */
const VERIFICATION_CACHE_FILE = 'lockfile-verified.jsonl'

const PATH_STATE = 'lockfile_verification_cache_path'
const KEY_STATE = 'lockfile_verification_cache_key'
const STORED_STATE = 'lockfile_verification_cache_stored'
const SNAPSHOT_STATE = 'lockfile_verification_cache_snapshot'

/**
 * Where the log lives and under which key it belongs in the cache. Held in
 * memory as well as in the action's state because the main and post steps run
 * as separate processes, and state written by one is only readable by the
 * other.
 */
let target: { cacheFilePath: string, key: string } | undefined

/** Whether this process already restored the log or decided whether to save it. */
let stored = false

/**
 * The log as it stood before the install ran, as a record count and a digest
 * over those records. Held this way rather than as the records themselves so
 * it survives into the post step: the two run as separate processes, and a
 * log near pnpm's thousand-record compaction threshold is far too large to
 * hand across in the action's state.
 */
interface LogSnapshot {
  readonly count: number
  readonly digest: string
}

let snapshotBeforeInstall: LogSnapshot | undefined

/**
 * The verdict is only valid for the exact lockfile content it was recorded
 * for, so this cache is keyed on the same lockfile hash as the store cache
 * but restored without prefix fallback: an older entry could never be used.
 */
export async function restoreVerificationCache (lockfileHash: string): Promise<void> {
  try {
    const cacheFilePath = path.join(await getPnpmCacheDirectory(), VERIFICATION_CACHE_FILE)
    const key = `pnpm-lockfile-verified-${process.env.RUNNER_OS}-${os.arch()}-${lockfileHash}`
    target = { cacheFilePath, key }
    saveState(PATH_STATE, cacheFilePath)
    saveState(KEY_STATE, key)
    debug(`Lockfile verification cache path is ${cacheFilePath}, key is ${key}`)

    const restoredKey = await restoreCache([cacheFilePath], key)
    if (!restoredKey) {
      info('Lockfile verification cache is not found')
      return
    }

    stored = true
    saveState(STORED_STATE, 'true')
    info(`Lockfile verification cache restored from key: ${restoredKey}`)
  } catch (error) {
    // The gate only costs time, never correctness — a job that cannot reuse
    // a past verdict re-verifies and moves on.
    warning(`Failed to restore the lockfile verification cache: ${(error as Error).message}`)
  }
}

/**
 * Record the log's shape immediately before the install whose growth is about
 * to be bounded. Taken here rather than when the cache is restored because the
 * runtime installs that run in between append a record each — and because on a
 * cold cache the log does not exist yet at restore time, which would waive the
 * check for exactly the runs that go on to publish a new entry.
 */
export function snapshotVerificationLog (): void {
  const cacheFilePath = target?.cacheFilePath ?? getState(PATH_STATE)
  if (!cacheFilePath) return

  const records = readRecords(cacheFilePath)
  if (records === undefined) return

  snapshotBeforeInstall = { count: records.length, digest: digestRecords(records) }
  saveState(SNAPSHOT_STATE, JSON.stringify(snapshotBeforeInstall))
}

/**
 * Uploaded as soon as the install that produced the log finishes, rather than
 * at the end of the job: whatever a job runs after installing can rewrite the
 * log on disk, and the job's own cache write would then publish that for later
 * jobs to trust. Lifecycle scripts of the installed packages stay inside the
 * window — they run during the install — but pnpm only runs those the
 * repository has allow-listed, and `expectedNewRecords` catches what they
 * append.
 *
 * Safe to call more than once; the first call that finds the log decides
 * whether it is saved, and later calls are no-ops. The post step checks with
 * no bound on what was added, so letting it retry would upload a log the main
 * step rejected, and retrying a save that lost a race to another job only
 * repeats the warning.
 */
export async function saveVerificationCache (expectedNewRecords = Infinity): Promise<void> {
  if (stored || getState(STORED_STATE) === 'true') return

  const cacheFilePath = target?.cacheFilePath ?? getState(PATH_STATE)
  const key = target?.key ?? getState(KEY_STATE)
  if (!cacheFilePath || !key || !existsSync(cacheFilePath)) return

  stored = true
  saveState(STORED_STATE, 'true')
  if (!onlyGrewAsExpected(cacheFilePath, expectedNewRecords)) return

  try {
    const cacheId = await saveCache([cacheFilePath], key)
    if (cacheId === -1) return
    info(`Lockfile verification cache saved with the key: ${key}`)
  } catch (error) {
    warning(`Failed to save the lockfile verification cache: ${(error as Error).message}`)
  }
}

/**
 * An install appends its own verdict and leaves every earlier record in place.
 * Anything else — a record the install did not write, or an earlier one gone —
 * means something other than pnpm's verification wrote to the log, and
 * uploading it would hand that to every later job. pnpm compacting the log
 * (past a thousand records) lands here too, at the cost of one re-verification.
 */
function onlyGrewAsExpected (cacheFilePath: string, expectedNewRecords: number): boolean {
  const before = snapshotBeforeInstall ?? readSnapshotState()
  if (before === undefined) return true

  const after = readRecords(cacheFilePath)
  if (after === undefined) return false

  if (after.length < before.count || digestRecords(after.slice(0, before.count)) !== before.digest) {
    warning(
      'Records that predate the install are missing from the lockfile verification log; not caching it.'
    )
    return false
  }

  const added = after.slice(before.count)
  if (added.length > expectedNewRecords) {
    warning([
      `The lockfile verification log gained ${added.length} records during the install, expected at most ${expectedNewRecords}; not caching it:`,
      ...added.map(record => `  ${describeRecord(record)}`),
    ].join('\n'))
    return false
  }

  return true
}

/** The lockfile a record is about, or a placeholder when the record does not name one. */
function describeRecord (record: string): string {
  try {
    const lockfilePath: unknown = JSON.parse(record)?.lockfile?.path
    if (typeof lockfilePath === 'string') return lockfilePath
  } catch {
    // Anything that ran during the install could have written this line.
  }
  return '(a record without a lockfile path)'
}

function readSnapshotState (): LogSnapshot | undefined {
  const raw = getState(SNAPSHOT_STATE)
  if (!raw) return undefined
  try {
    return JSON.parse(raw) as LogSnapshot
  } catch {
    return undefined
  }
}

function digestRecords (records: readonly string[]): string {
  return createHash('sha256').update(records.join('\n')).digest('hex')
}

function readRecords (cacheFilePath: string): string[] | undefined {
  try {
    return readFileSync(cacheFilePath, 'utf8').split('\n').filter(Boolean)
  } catch {
    return undefined
  }
}

/**
 * `pnpm cache path` reports this directly, but not every release the action
 * installs has the subcommand — 12.0.0-rc.4 does not, while 11.22.0 does — so
 * older ones still need pnpm's default derived here. `pnpm config get` cannot
 * stand in for it: that reports settings, not defaults, and prints `undefined`
 * for an unset `cacheDir`.
 */
async function getPnpmCacheDirectory (): Promise<string> {
  const reported = await runPnpmCachePath()
  if (reported) return removeWindowsExtendedPathPrefix(reported)

  const { stdout } = await getExecOutput('pnpm config get cacheDir', undefined, {
    silent: true,
    ignoreReturnCode: true,
  })
  const configured = reportedPath(stdout)
  if (configured) return removeWindowsExtendedPathPrefix(configured)
  return defaultPnpmCacheDirectory()
}

async function runPnpmCachePath (): Promise<string | undefined> {
  const { exitCode, stdout } = await getExecOutput('pnpm cache path', undefined, {
    silent: true,
    ignoreReturnCode: true,
  })
  if (exitCode !== 0) return undefined
  return reportedPath(stdout)
}

/**
 * pnpm can print more than the path: a `devEngines` warning goes to stdout
 * ahead of it, and releases without `pnpm cache path` print the usage text of
 * `pnpm cache` and exit with 0. Only an absolute path on the last line counts,
 * which also rules out the `undefined` printed for an unset `cacheDir`.
 */
function reportedPath (stdout: string): string | undefined {
  const lastLine = stdout.trim().split(/\r?\n/).at(-1)?.trim()
  return lastLine && path.isAbsolute(lastLine) ? lastLine : undefined
}

/** Mirrors pnpm's own `cacheDir` default, for releases that cannot report it. */
function defaultPnpmCacheDirectory (): string {
  const { XDG_CACHE_HOME, LOCALAPPDATA } = process.env
  if (XDG_CACHE_HOME) return path.join(XDG_CACHE_HOME, 'pnpm')

  const homeDir = os.homedir()
  switch (process.platform) {
    case 'darwin':
      return path.join(homeDir, 'Library', 'Caches', 'pnpm')
    case 'win32':
      return LOCALAPPDATA ? path.join(LOCALAPPDATA, 'pnpm-cache') : path.join(homeDir, '.pnpm-cache')
    default:
      return path.join(homeDir, '.cache', 'pnpm')
  }
}
