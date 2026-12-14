import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'

// The real tool cache runs against a temporary RUNNER_TOOL_CACHE. get-pnpm is
// stubbed with one that writes a fake executable and records each download.
// The GitHub Actions cache is stubbed with a directory per key, and the
// version an executable reports is read from the fake executable's contents.
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('./download.ts', import.meta.url))],
  bundle: true, platform: 'node', format: 'cjs', write: false,
  plugins: [{
    name: 'download-fixtures',
    setup (build) {
      build.onResolve({ filter: /^(get-pnpm|\.\/musl\.js|\.\/version\.js|\.\/binary-cache\.js|@actions\/core)$/ }, args =>
        args.path === '@actions/core' && !args.importer.endsWith('download.ts') && !args.importer.endsWith('registry.ts') ? undefined : { path: args.path, namespace: 'fixture' })
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents:
        args.path === '@actions/core' ? 'export const setSecret = value => globalThis.masked.push(value); export const info = () => {}; export const warning = message => globalThis.warnings.push(message)' :
          args.path === './musl.js' ? 'export const isMusl = () => globalThis.musl === true' :
            args.path === './version.js' ? `
          import { readFileSync } from 'node:fs'
          export async function readVersion (pnpmBin) {
            const match = /^pnpm (\\S+)$/.exec(readFileSync(pnpmBin, 'utf8'))
            if (!match) throw new Error('does not run')
            return match[1]
          }
        ` : args.path === './binary-cache.js' ? `
          import { cpSync, existsSync } from 'node:fs'
          import path from 'node:path'
          export const binaryCacheKey = (spec, arch) => /^\\d+\\.\\d+\\.\\d+$/.test(spec) ? 'pnpm-binary-' + arch + '-' + spec : undefined
          export const binaryCacheDir = () => path.join(process.env.RUNNER_TEMP, 'setup-pnpm-executable')
          export async function restoreBinary (dir, key) {
            globalThis.restores.push(key)
            const entry = path.join(globalThis.actionsCache, key)
            if (!existsSync(entry)) return false
            cpSync(entry, dir, { recursive: true })
            return true
          }
          export async function saveBinary (dir, key) {
            globalThis.saves.push(key)
            cpSync(dir, path.join(globalThis.actionsCache, key), { recursive: true })
          }
        ` : `
          import { mkdirSync, writeFileSync } from 'node:fs'
          import path from 'node:path'
          export function resolveRegistryConfig ({ registry, cwd }) {
            globalThis.lookups.push(cwd)
            return { registry, headers: { authorization: 'Bearer fixture' }, authPath: '/team/', ca: ['test-ca'] }
          }
          export async function downloadPnpm ({ versionSpec, dest, ...config }) {
            globalThis.config = config
            const version = /^\\d+\\.\\d+\\.\\d+$/.test(versionSpec) ? versionSpec : globalThis.resolvesTo
            globalThis.downloads.push(versionSpec)
            const binPath = path.join(dest, process.platform === 'win32' ? 'pnpm.exe' : 'pnpm')
            writeFileSync(binPath, 'pnpm ' + version)
            mkdirSync(path.join(dest, 'dist'))
            writeFileSync(path.join(dest, 'dist', 'pnpm.cjs'), '')
            writeFileSync(path.join(dest, 'package.json'), '{}')
            return { version, binPath }
          }
        `,
      }))
    },
  }],
})
const bundled = { exports: {} }
new Function('require', 'module', 'exports', outputFiles[0].text)(createRequire(import.meta.url), bundled, bundled.exports)
const { installPnpm } = bundled.exports

const registry = 'https://registry.npmjs.org/'
const exe = name => process.platform === 'win32' ? `${name}.exe` : name
const aliases = ['pnpx', 'pn', 'pnx']

let root
let toolCache
let dest
const previousEnv = { RUNNER_TOOL_CACHE: process.env.RUNNER_TOOL_CACHE, RUNNER_TEMP: process.env.RUNNER_TEMP }

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'setup-download-'))
  toolCache = path.join(root, 'tool-cache')
  dest = path.join(root, 'dest')
  mkdirSync(path.join(root, 'temp'))
  process.env.RUNNER_TOOL_CACHE = toolCache
  process.env.RUNNER_TEMP = path.join(root, 'temp')
  globalThis.lookups = []
  globalThis.masked = []
  globalThis.downloads = []
  globalThis.warnings = []
  globalThis.restores = []
  globalThis.saves = []
  globalThis.actionsCache = path.join(root, 'actions-cache')
  globalThis.musl = false
  globalThis.resolvesTo = undefined
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  for (const [name, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  delete globalThis.config
  delete globalThis.lookups
  delete globalThis.masked
  delete globalThis.downloads
  delete globalThis.warnings
  delete globalThis.restores
  delete globalThis.saves
  delete globalThis.actionsCache
  delete globalThis.musl
  delete globalThis.resolvesTo
})

/** Creates a complete tool cache entry the way `cacheDir` leaves one. */
function seedCacheEntry (version, arch = os.arch()) {
  const entry = path.join(toolCache, 'pnpm', version, arch)
  mkdirSync(entry, { recursive: true })
  writeFileSync(path.join(entry, exe('pnpm')), `cached pnpm ${version}`)
  writeFileSync(`${entry}.complete`, '')
  return entry
}

test('a miss downloads pnpm and adds it to the tool cache', async () => {
  const installed = await installPnpm('12.8.1', registry, dest)

  const entry = path.join(toolCache, 'pnpm', '12.8.1', os.arch())
  assert.deepEqual(installed, { version: '12.8.1', binPath: path.join(dest, exe('pnpm')) })
  assert.deepEqual(globalThis.downloads, ['12.8.1'])
  assert.ok(existsSync(`${entry}.complete`))
  assert.ok(existsSync(path.join(entry, 'dist', 'pnpm.cjs')))
  assert.ok(!existsSync(path.join(entry, 'package.json')))
  for (const alias of aliases) {
    assert.equal(readFileSync(path.join(entry, exe(alias)), 'utf8'), 'pnpm 12.8.1')
  }
  assert.deepEqual(readdirSync(process.env.RUNNER_TEMP), [])
})

test('dest links to the tool cache entry instead of holding a copy', async () => {
  await installPnpm('12.8.1', registry, dest)

  const entry = path.join(toolCache, 'pnpm', '12.8.1', os.arch())
  assert.deepEqual(readdirSync(dest).sort(), readdirSync(entry).sort())
  for (const name of ['pnpm', ...aliases]) {
    // A hard link shares the inode, so the file is not stored twice.
    assert.equal(statSync(path.join(dest, exe(name))).ino, statSync(path.join(entry, exe(name))).ino)
  }
  assert.ok(lstatSync(path.join(dest, 'dist')).isSymbolicLink())
  assert.ok(existsSync(path.join(dest, 'dist', 'pnpm.cjs')))
})

test('removing dest leaves the tool cache entry intact', async () => {
  await installPnpm('12.8.1', registry, dest)
  rmSync(dest, { recursive: true, force: true })

  const entry = path.join(toolCache, 'pnpm', '12.8.1', os.arch())
  assert.equal(readFileSync(path.join(entry, exe('pnpm')), 'utf8'), 'pnpm 12.8.1')
  assert.ok(existsSync(path.join(entry, 'dist', 'pnpm.cjs')))

  await installPnpm('12.8.1', registry, dest)
  assert.equal(readFileSync(path.join(dest, exe('pnpm')), 'utf8'), 'pnpm 12.8.1')
  assert.deepEqual(globalThis.downloads, ['12.8.1'])
})

test('a hit uses the cached pnpm without downloading', async () => {
  await installPnpm('12.8.1', registry, dest)
  rmSync(dest, { recursive: true, force: true })
  const installed = await installPnpm('12.8.1', registry, dest)

  assert.equal(installed.binPath, path.join(dest, exe('pnpm')))
  assert.deepEqual(globalThis.downloads, ['12.8.1'])
})

test('aliases are added to a cached entry, and existing ones are left alone', async () => {
  const entry = seedCacheEntry('12.8.1')
  writeFileSync(path.join(entry, exe('pnpx')), 'existing pnpx')

  await installPnpm('12.8.1', registry, dest)

  assert.deepEqual(globalThis.downloads, [])
  assert.equal(readFileSync(path.join(entry, exe('pnpx')), 'utf8'), 'existing pnpx')
  for (const alias of ['pn', 'pnx']) {
    assert.equal(readFileSync(path.join(entry, exe(alias)), 'utf8'), 'cached pnpm 12.8.1')
  }
})

test('an alias another job is still copying is not linked into dest', async () => {
  const entry = seedCacheEntry('12.8.1')
  writeFileSync(path.join(entry, `${exe('pnpx')}.12345.partial`), 'half a copy')

  await installPnpm('12.8.1', registry, dest)

  assert.ok(!readdirSync(dest).some(name => name.endsWith('.partial')))
  for (const alias of aliases) {
    assert.equal(readFileSync(path.join(dest, exe(alias)), 'utf8'), 'cached pnpm 12.8.1')
  }
})

test('musl hosts use the <arch>-musl tool cache entry', async () => {
  seedCacheEntry('12.8.1')
  globalThis.musl = true

  const installed = await installPnpm('12.8.1', registry, dest)

  assert.ok(existsSync(`${path.join(toolCache, 'pnpm', '12.8.1', `${os.arch()}-musl`)}.complete`))
  assert.equal(readFileSync(installed.binPath, 'utf8'), 'pnpm 12.8.1')
  assert.deepEqual(globalThis.downloads, ['12.8.1'])
})

test('a range is downloaded and cached under the version it resolved to', async () => {
  globalThis.resolvesTo = '12.8.2'

  const installed = await installPnpm('^12.0.0', registry, dest)

  assert.deepEqual(installed, { version: '12.8.2', binPath: path.join(dest, exe('pnpm')) })
  assert.ok(existsSync(`${path.join(toolCache, 'pnpm', '12.8.2', os.arch())}.complete`))
  assert.deepEqual(globalThis.downloads, ['^12.0.0'])
})

test('a range that resolves to a cached version keeps the cached entry', async () => {
  const entry = seedCacheEntry('12.8.2')
  globalThis.resolvesTo = '12.8.2'

  const installed = await installPnpm('latest', registry, dest)

  assert.equal(readFileSync(installed.binPath, 'utf8'), 'cached pnpm 12.8.2')
  assert.equal(readFileSync(path.join(entry, exe('pnpm')), 'utf8'), 'cached pnpm 12.8.2')
  for (const alias of aliases) {
    assert.equal(readFileSync(path.join(dest, exe(alias)), 'utf8'), 'cached pnpm 12.8.2')
  }
})

test('concurrent installs of the same version share one complete entry', async () => {
  const dests = [path.join(root, 'dest-a'), path.join(root, 'dest-b'), path.join(root, 'dest-c')]

  const installed = await Promise.all(dests.map(jobDest => installPnpm('12.8.1', registry, jobDest)))

  // Every job missed the cache, so all of them raced to add the entry.
  assert.deepEqual(globalThis.downloads, ['12.8.1', '12.8.1', '12.8.1'])
  const versionDir = path.join(toolCache, 'pnpm', '12.8.1')
  assert.deepEqual(readdirSync(versionDir).sort(), [os.arch(), `${os.arch()}.complete`])
  const cachedBin = path.join(versionDir, os.arch(), exe('pnpm'))
  for (const { binPath } of installed) {
    // No job deleted and re-created the entry under another job: every dest
    // links to the executable that is in the tool cache now.
    assert.equal(statSync(binPath).ino, statSync(cachedBin).ino)
    assert.equal(readFileSync(binPath, 'utf8'), 'pnpm 12.8.1')
    assert.ok(existsSync(path.join(path.dirname(binPath), 'dist', 'pnpm.cjs')))
  }
  assert.deepEqual(globalThis.warnings, [])
})

test('an unwritable tool cache falls back to installing into dest', async () => {
  // A file where the tool cache directory should be makes every write fail.
  writeFileSync(toolCache, '')

  const installed = await installPnpm('12.8.1', registry, dest)

  assert.deepEqual(installed, { version: '12.8.1', binPath: path.join(dest, exe('pnpm')) })
  assert.equal(readFileSync(installed.binPath, 'utf8'), 'pnpm 12.8.1')
  assert.ok(existsSync(path.join(dest, 'dist', 'pnpm.cjs')))
  for (const alias of aliases) {
    assert.equal(statSync(path.join(dest, exe(alias))).ino, statSync(installed.binPath).ino)
  }
  assert.equal(globalThis.warnings.length, 1)
  assert.deepEqual(readdirSync(process.env.RUNNER_TEMP), [])
})

test('an incomplete entry left by something else is not marked complete or replaced', async () => {
  const entry = path.join(toolCache, 'pnpm', '12.8.1', os.arch())
  mkdirSync(entry, { recursive: true })
  writeFileSync(path.join(entry, exe('pnpm')), 'partial')

  const installed = await installPnpm('12.8.1', registry, dest)

  assert.equal(readFileSync(installed.binPath, 'utf8'), 'pnpm 12.8.1')
  assert.equal(readFileSync(path.join(entry, exe('pnpm')), 'utf8'), 'partial')
  assert.ok(!existsSync(`${entry}.complete`))
  assert.equal(globalThis.warnings.length, 1)
})

const cacheExecutable = { cacheExecutable: true }
const actionsCacheKey = version => `pnpm-binary-${os.arch()}-${version}`

test('without cacheExecutable, the GitHub Actions cache is not used', async () => {
  await installPnpm('12.8.1', registry, dest)

  assert.deepEqual(globalThis.restores, [])
  assert.deepEqual(globalThis.saves, [])
})

test('an exact version missing from both caches is downloaded and saved to the Actions cache', async () => {
  const installed = await installPnpm('12.8.1', registry, dest, cacheExecutable)

  assert.deepEqual(globalThis.restores, [actionsCacheKey('12.8.1')])
  assert.deepEqual(globalThis.downloads, ['12.8.1'])
  assert.deepEqual(globalThis.saves, [actionsCacheKey('12.8.1')])
  // What was saved is the download as get-pnpm left it, before any alias.
  const saved = path.join(globalThis.actionsCache, actionsCacheKey('12.8.1'))
  assert.deepEqual(readdirSync(saved).sort(), ['dist', exe('pnpm')].sort())
  assert.equal(readFileSync(installed.binPath, 'utf8'), 'pnpm 12.8.1')
  assert.ok(existsSync(`${path.join(toolCache, 'pnpm', '12.8.1', os.arch())}.complete`))
  assert.deepEqual(readdirSync(process.env.RUNNER_TEMP), [])
})

test('an exact version in the Actions cache is restored into the tool cache without downloading', async () => {
  await installPnpm('12.8.1', registry, dest, cacheExecutable)
  // A fresh runner: an empty tool cache and dest.
  rmSync(toolCache, { recursive: true })
  rmSync(dest, { recursive: true })
  globalThis.lookups = []
  globalThis.masked = []
  globalThis.downloads = []
  globalThis.saves = []

  const installed = await installPnpm('12.8.1', registry, dest, cacheExecutable)

  assert.deepEqual(globalThis.downloads, [])
  assert.deepEqual(globalThis.saves, [])
  assert.deepEqual(installed, { version: '12.8.1', binPath: path.join(dest, exe('pnpm')) })
  assert.ok(existsSync(path.join(dest, 'dist', 'pnpm.cjs')))
  for (const alias of aliases) {
    assert.equal(readFileSync(path.join(dest, exe(alias)), 'utf8'), 'pnpm 12.8.1')
  }
  assert.ok(existsSync(`${path.join(toolCache, 'pnpm', '12.8.1', os.arch())}.complete`))
})

test('a restored executable that does not report the version is downloaded again and kept out of the tool cache', async () => {
  const saved = path.join(globalThis.actionsCache, actionsCacheKey('12.8.1'))
  mkdirSync(saved, { recursive: true })
  writeFileSync(path.join(saved, exe('pnpm')), 'truncated')

  const installed = await installPnpm('12.8.1', registry, dest, cacheExecutable)

  assert.deepEqual(globalThis.downloads, ['12.8.1'])
  assert.equal(globalThis.warnings.length, 1)
  assert.equal(readFileSync(installed.binPath, 'utf8'), 'pnpm 12.8.1')
  assert.equal(readFileSync(path.join(toolCache, 'pnpm', '12.8.1', os.arch(), exe('pnpm')), 'utf8'), 'pnpm 12.8.1')
})

test('a version in the tool cache is not restored from the Actions cache', async () => {
  seedCacheEntry('12.8.1')

  await installPnpm('12.8.1', registry, dest, cacheExecutable)

  assert.deepEqual(globalThis.restores, [])
  assert.deepEqual(globalThis.downloads, [])
})

test('a range is not looked up in or saved to the Actions cache', async () => {
  globalThis.resolvesTo = '12.8.2'

  await installPnpm('^12.0.0', registry, dest, cacheExecutable)

  assert.deepEqual(globalThis.restores, [])
  assert.deepEqual(globalThis.saves, [])
  assert.deepEqual(globalThis.downloads, ['^12.0.0'])
})

test('without RUNNER_TOOL_CACHE, pnpm is downloaded into dest', async () => {
  delete process.env.RUNNER_TOOL_CACHE

  const installed = await installPnpm('12.8.1', registry, dest)

  assert.deepEqual(installed, { version: '12.8.1', binPath: path.join(dest, exe('pnpm')) })
  assert.ok(!existsSync(path.join(dest, 'package.json')))
  for (const alias of aliases) {
    assert.ok(existsSync(path.join(dest, exe(alias))))
  }
  assert.ok(!existsSync(toolCache))
})

test('an exact version older than v11 is rejected before downloading', async () => {
  await assert.rejects(installPnpm('10.0.0', registry, dest), /only installs pnpm v11 or newer/)
  assert.deepEqual(globalThis.downloads, [])
})

test('passes scoped credentials to the verified download only on a cache miss', async () => {
  const mirror = 'https://mirror.test/team/npm/'
  await installPnpm('12.8.1', mirror, dest, { workingDirectory: 'packages/app' })
  assert.deepEqual(globalThis.config, {
    registry: mirror, headers: { authorization: 'Bearer fixture' }, authPath: '/team/', ca: ['test-ca'],
  })
  assert.deepEqual(globalThis.masked, ['Bearer fixture', 'fixture'])
  await installPnpm('12.8.1', mirror, path.join(root, 'other'))
  assert.deepEqual(globalThis.lookups, [path.resolve(process.env.GITHUB_WORKSPACE || process.cwd(), 'packages/app')])
})
