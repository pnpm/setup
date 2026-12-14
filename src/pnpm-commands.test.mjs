import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { after, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { getInputs } from './inputs/index.ts'
      export { resolveCacheDependencyPath } from './cache-restore/run.ts'
      export { runPnpmInstall } from './pnpm-install/index.ts'
      export { pruneStore } from './pnpm-store-prune/index.ts'
    `,
    resolveDir: fileURLToPath(new URL('.', import.meta.url)),
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
})
const bundledModule = { exports: {} }
new Function('require', 'module', 'exports', outputFiles[0].text)(
  createRequire(import.meta.url), bundledModule, bundledModule.exports
)
const { getInputs, runPnpmInstall, pruneStore, resolveCacheDependencyPath } = bundledModule.exports

const root = mkdtempSync(path.join(process.cwd(), '.pnpm-commands-test-'))
const dest = path.join(root, 'pnpm home & tools')
// The executable is passed in, so it is found even outside dest.
const toolDir = path.join(root, 'tool cache', 'pnpm')
const pnpmBin = path.join(toolDir, process.platform === 'win32' ? 'pnpm.exe' : 'pnpm')
const project = path.join(root, 'project')
const record = path.join(root, 'command.json')
mkdirSync(path.join(dest, 'bin'), { recursive: true })
mkdirSync(toolDir, { recursive: true })
mkdirSync(project)
writeFileSync(path.join(project, 'package.json'), '{}')
writeFileSync(path.join(project, 'pnpm-lock.yaml'), '')

// A native executable named pnpm proves direct spawning works even when the
// destination contains spaces or shell metacharacters. Node consumes the
// fixture named "install" as its script, then passes through the install flags.
copyFileSync(process.execPath, pnpmBin)
const recorder = `
  const fs = require('node:fs')
  setTimeout(() => {
    fs.writeFileSync(process.env.PNPM_TEST_RECORD, JSON.stringify({
      args: process.argv.slice(2), cwd: process.cwd(), executable: process.execPath,
    }))
    process.exitCode = Number(process.env.PNPM_TEST_EXIT_CODE || 0)
  }, 25)
`
writeFileSync(path.join(project, 'install'), recorder)
writeFileSync(path.join(project, 'root'), `
  if (process.env.PNPM_TEST_WORKSPACE_ROOT) {
    console.log(require('node:path').join(process.env.PNPM_TEST_WORKSPACE_ROOT, 'node_modules'))
  } else {
    process.exitCode = 1
  }
`)
// Answers `pnpm config get <key>` for the settings the action reads.
writeFileSync(path.join(project, 'config'), `
  console.log(process.argv[3] === 'lockfileDir'
    ? process.env.PNPM_TEST_LOCKFILE_DIR || 'undefined'
    : process.env.PNPM_TEST_SHARED_LOCKFILE || 'true')
`)
const shimScript = path.join(dest, 'record.cjs')
writeFileSync(shimScript, recorder)
const quoteShell = value => `'${value.replaceAll("'", "'\\''")}'`
const shim = process.platform === 'win32'
  ? `@"${process.execPath}" "${shimScript}" %*\r\n`
  : `#!/bin/sh\nexec ${quoteShell(process.execPath)} ${quoteShell(shimScript)} "$@"\n`
writeFileSync(path.join(dest, 'bin', process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'), shim, { mode: 0o755 })
after(() => rmSync(root, { recursive: true, force: true }))

beforeEach(testContext => {
  const previousEnv = { ...process.env }
  const previousExitCode = process.exitCode
  testContext.after(() => {
    for (const name of Object.keys(process.env)) {
      if (!(name in previousEnv)) delete process.env[name]
    }
    Object.assign(process.env, previousEnv)
    process.exitCode = previousExitCode
  })
  Object.assign(process.env, {
    GITHUB_WORKSPACE: root,
    INPUT_DEST: path.relative(process.cwd(), dest),
    INPUT_CACHE: 'true',
    'INPUT_SAVE-CACHE': 'true',
    INPUT_INSTALL: 'true',
    'INPUT_REQUIRE-LOCKFILE': 'true',
    'INPUT_WORKING-DIRECTORY': 'project',
    'INPUT_PACKAGE-JSON-FILE': '',
    'INPUT_NODE-VERSION-FILE': '',
    INPUT_RUNTIME: '',
    INPUT_REGISTRY: '',
    PNPM_TEST_RECORD: record,
    PNPM_TEST_EXIT_CODE: '0',
    PNPM_TEST_WORKSPACE_ROOT: '',
    PNPM_TEST_SHARED_LOCKFILE: 'true',
    PNPM_TEST_LOCKFILE_DIR: '',
  })
  // Simulate the PATH prepared by setup, with self-update's shim first.
  const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
  process.env[pathKey] = [path.join(dest, 'bin'), dest, toolDir, process.env[pathKey]].join(path.delimiter)
  rmSync(record, { force: true })
  rmSync(path.join(root, 'pnpm-lock.yaml'), { force: true })
  writeFileSync(path.join(project, 'pnpm-lock.yaml'), '')
})

const home = path.join(root, 'home & user')
for (const [input, expected, homeDirectory = home] of [
  ['~', home],
  ['~/child', path.join(home, 'child')],
  ['~+', process.cwd()],
  ['~+/child', path.join(process.cwd(), 'child')],
  ['relative/child', 'relative/child'],
  ['./child', './child'],
  [path.join(root, 'absolute'), path.join(root, 'absolute')],
  ['parent/~/child', 'parent/~/child'],
  ['~', '~', ''],
  ['~/child', '~/child', ''],
  ['~+', process.cwd(), ''],
  ['~+/child', path.join(process.cwd(), 'child'), ''],
]) {
  test(`getInputs resolves ${JSON.stringify(input)} with ${homeDirectory ? 'a' : 'no'} home directory`, testContext => {
    testContext.mock.method(os, 'homedir', () => homeDirectory)
    Object.assign(process.env, {
      INPUT_DEST: input,
      'INPUT_WORKING-DIRECTORY': input,
      'INPUT_CACHE-DEPENDENCY-PATH': input,
    })

    const inputs = getInputs()
    assert.equal(inputs.dest, path.resolve(expected))
    assert.equal(inputs.workingDirectory, expected)
    assert.equal(inputs.packageJsonFile, path.join(expected, 'package.json'))
    assert.equal(inputs.cacheDependencyPath, expected)
  })
}

for (const [input, expected] of [
  ['~/child/package.json', path.join(home, 'child', 'package.json')],
  ['~+/child/package.json', path.join(process.cwd(), 'child', 'package.json')],
]) {
  test(`getInputs expands the deprecated manifest path ${input}`, testContext => {
    testContext.mock.method(os, 'homedir', () => home)
    process.env['INPUT_WORKING-DIRECTORY'] = ''
    process.env['INPUT_PACKAGE-JSON-FILE'] = input

    const inputs = getInputs()
    assert.equal(inputs.packageJsonFile, expected)
    assert.equal(inputs.workingDirectory, path.dirname(expected))
  })
}

test('install uses the installed binary, not dest, with a relative dest and a separate project directory', () => {
  const inputs = getInputs()
  assert.equal(inputs.dest, dest)
  runPnpmInstall(inputs, pnpmBin, true)
  const actual = JSON.parse(readFileSync(record, 'utf8'))
  assert.deepEqual(actual.args, ['--frozen-lockfile', '--no-runtime'])
  assert.equal(actual.cwd, project)
  assert.equal(path.dirname(actual.executable), toolDir)
})

test('a standalone project rejects an unrelated parent lockfile before invoking install', () => {
  rmSync(path.join(project, 'pnpm-lock.yaml'))
  writeFileSync(path.join(root, 'pnpm-lock.yaml'), '')
  runPnpmInstall(getInputs(), pnpmBin)
  assert.equal(process.exitCode, 1)
  assert.throws(() => readFileSync(record), { code: 'ENOENT' })
})

test('default cache paths follow workspace membership while explicit paths take precedence', () => {
  const workspaceFile = path.join(root, 'pnpm-workspace.yaml')
  writeFileSync(workspaceFile, "packages: ['project']\n")
  writeFileSync(path.join(root, 'package.json'), '{}')
  try {
    process.env.PNPM_TEST_WORKSPACE_ROOT = root
    assert.equal(resolveCacheDependencyPath(getInputs(), pnpmBin), 'pnpm-lock.yaml')
    process.env.INPUT_CACHE = 'false'
    process.env.INPUT_INSTALL = 'false'
    assert.equal(resolveCacheDependencyPath(getInputs(), pnpmBin), 'pnpm-lock.yaml')
    writeFileSync(workspaceFile, "packages: ['project']\nsharedWorkspaceLockfile: false\n")
    process.env.PNPM_TEST_SHARED_LOCKFILE = 'false'
    assert.equal(resolveCacheDependencyPath(getInputs(), pnpmBin), path.join('project', 'pnpm-lock.yaml'))
    process.env.PNPM_TEST_WORKSPACE_ROOT = ''
    assert.equal(resolveCacheDependencyPath(getInputs(), pnpmBin), path.join('project', 'pnpm-lock.yaml'))
    process.env['INPUT_CACHE-DEPENDENCY-PATH'] = 'custom/pnpm-lock.yaml'
    assert.equal(resolveCacheDependencyPath(getInputs(), pnpmBin), 'custom/pnpm-lock.yaml')
  } finally {
    rmSync(workspaceFile, { force: true })
  }
})

test('binary-only setup reads the workspace registry unless explicitly overridden', () => {
  const workspaceFile = path.join(root, 'pnpm-workspace.yaml')
  writeFileSync(workspaceFile, 'registry: https://mirror.example.com/npm')
  Object.assign(process.env, {
    INPUT_CACHE: 'false',
    INPUT_INSTALL: 'false',
    INPUT_VERSION: '12.8.1',
  })
  try {
    assert.equal(getInputs().registry, 'https://mirror.example.com/npm/')
    writeFileSync(workspaceFile, 'packages: [')
    assert.equal(getInputs().registry, 'https://registry.npmjs.org/')
    process.env.INPUT_REGISTRY = 'https://override.example.com/'
    assert.equal(getInputs().registry, 'https://override.example.com/')
    assert.equal(getInputs().cacheDependencyPath, undefined)
    assert.equal(resolveCacheDependencyPath(getInputs(), pnpmBin), path.join('project', 'pnpm-lock.yaml'))
  } finally {
    rmSync(workspaceFile, { force: true })
  }
})

test('a shared workspace rejects a stale member lockfile when its root lockfile is missing', () => {
  process.env.PNPM_TEST_WORKSPACE_ROOT = root
  runPnpmInstall(getInputs(), pnpmBin)
  assert.equal(process.exitCode, 1)
  assert.throws(() => readFileSync(record), { code: 'ENOENT' })
})

test('a workspace member installs using only the root lockfile', () => {
  process.env.PNPM_TEST_WORKSPACE_ROOT = root
  rmSync(path.join(project, 'pnpm-lock.yaml'))
  writeFileSync(path.join(root, 'pnpm-lock.yaml'), '')
  runPnpmInstall(getInputs(), pnpmBin)
  assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')).args, ['--frozen-lockfile'])
})

test('a workspace with per-project lockfiles installs using the member lockfile', () => {
  process.env.PNPM_TEST_WORKSPACE_ROOT = root
  process.env.PNPM_TEST_SHARED_LOCKFILE = 'false'
  runPnpmInstall(getInputs(), pnpmBin)
  assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')).args, ['--frozen-lockfile'])
})

test('a workspace with lockfileDir requires, installs from and caches the lockfile there', testContext => {
  process.env.PNPM_TEST_WORKSPACE_ROOT = root
  process.env.PNPM_TEST_LOCKFILE_DIR = 'locks'
  const locks = path.join(root, 'locks')
  mkdirSync(locks, { recursive: true })
  testContext.after(() => rmSync(locks, { recursive: true, force: true }))

  // The root lockfile is not the one pnpm reads.
  runPnpmInstall(getInputs(), pnpmBin)
  assert.equal(process.exitCode, 1)
  assert.throws(() => readFileSync(record), { code: 'ENOENT' })

  writeFileSync(path.join(locks, 'pnpm-lock.yaml'), '')
  runPnpmInstall(getInputs(), pnpmBin)
  assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')).args, ['--frozen-lockfile'])
  assert.equal(resolveCacheDependencyPath(getInputs(), pnpmBin), path.join('locks', 'pnpm-lock.yaml'))
})

test('pruning awaits the self-updated shim ahead of the original executable on PATH', async () => {
  await pruneStore(getInputs())
  assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')).args, ['store', 'prune'])
})

test('pruning is skipped when caching is disabled', async () => {
  await pruneStore({ ...getInputs(), cache: false })
  assert.throws(() => readFileSync(record), { code: 'ENOENT' })
})

test('pruning failure warns without failing the action', async testContext => {
  process.env.PNPM_TEST_EXIT_CODE = '7'
  const output = []
  const write = process.stdout.write.bind(process.stdout)
  testContext.mock.method(process.stdout, 'write', (chunk, ...args) => {
    output.push(String(chunk))
    return write(chunk, ...args)
  })
  const previousExitCode = process.exitCode
  await pruneStore(getInputs())
  assert.match(output.join(''), /::warning::.*exit code 7/)
  assert.equal(process.exitCode, previousExitCode)
  assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')).args, ['store', 'prune'])
})
