import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import { downloadConfig } from './registry.ts'

const DEFAULT_REGISTRY = 'https://registry.npmjs.org/'
const home = mkdtempSync(path.join(os.tmpdir(), 'setup-config-'))
process.env.XDG_CONFIG_HOME = home
process.env.pnpm_config_userconfig = path.join(home, '.npmrc')
process.env.GITHUB_WORKSPACE = home
after(() => rmSync(home, { recursive: true, force: true }))

function resolveRegistry (input, cwd) {
  return downloadConfig(input, cwd).registry
}

test('defaults to the npm registry', () => {
  assert.equal(resolveRegistry(''), DEFAULT_REGISTRY)
  assert.equal(resolveRegistry('  '), DEFAULT_REGISTRY)
})

test('ignores registry environment variables', testContext => {
  for (const name of ['pnpm_config_registry', 'npm_config_registry']) {
    const previous = process.env[name]
    process.env[name] = 'https://env.example.com/'
    testContext.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
  }
  assert.equal(resolveRegistry(''), DEFAULT_REGISTRY)
})

test('keeps a subpath usable as a base URL', () => {
  const registry = resolveRegistry('https://artifactory.example.com/api/npm/npm-remote')
  assert.equal(registry, 'https://artifactory.example.com/api/npm/npm-remote/')
  assert.equal(new URL('pnpm', registry).href, 'https://artifactory.example.com/api/npm/npm-remote/pnpm')
})

test('rejects anything but an absolute http(s) URL', () => {
  assert.throws(() => resolveRegistry('registry.example.com'), /Invalid registry URL\. Expected/)
  assert.throws(() => resolveRegistry('file:///srv/registry'), /Only http and https/)
})

test('rejects credentials without echoing them', () => {
  assert.throws(
    () => resolveRegistry('https://user:s3cret@mirror.example.com/'),
    error => /must not contain credentials/.test(error.message) && !error.message.includes('s3cret')
  )
})

test('rejects a query or fragment without echoing it', () => {
  for (const registry of ['https://mirror.example.com/npm?token=s3cret', 'https://mirror.example.com/npm#s3cret']) {
    assert.throws(
      () => resolveRegistry(registry),
      error => /must not contain a query string or fragment/.test(error.message) && !error.message.includes('s3cret')
    )
  }
})

test('accepts plain http registries', () => {
  assert.equal(resolveRegistry('http://mirror.internal/npm'), 'http://mirror.internal/npm/')
})

test('uses the nearest workspace registry within the checkout unless overridden', testContext => {
  const parent = mkdtempSync(path.join(os.tmpdir(), 'setup-registry-'))
  const root = path.join(parent, 'checkout')
  const previous = process.env.GITHUB_WORKSPACE
  testContext.after(() => {
    rmSync(parent, { recursive: true, force: true })
    if (previous === undefined) delete process.env.GITHUB_WORKSPACE
    else process.env.GITHUB_WORKSPACE = previous
  })
  process.env.GITHUB_WORKSPACE = root
  mkdirSync(path.join(root, 'apps/app'), { recursive: true })
  writeFileSync(path.join(parent, 'pnpm-workspace.yaml'), 'registry: https://outside.example.com/')
  assert.equal(resolveRegistry('', 'apps/app'), DEFAULT_REGISTRY)

  writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'registry: "https://mirror.example.com/npm" # mirror')
  assert.equal(resolveRegistry('', '.'), 'https://mirror.example.com/npm/')
  assert.equal(resolveRegistry('', 'apps/app'), 'https://mirror.example.com/npm/')

  const nested = path.join(root, 'apps/pnpm-workspace.yaml')
  writeFileSync(nested, 'packages: ["*"]')
  assert.equal(resolveRegistry('', 'apps/app'), DEFAULT_REGISTRY)
  writeFileSync(nested, 'registry: https://user:password@mirror.example.com/')
  assert.throws(() => resolveRegistry('', 'apps/app'), /must not contain credentials/)
  writeFileSync(nested, 'registry: https://mirror.example.com/${TOKEN}')
  assert.equal(resolveRegistry('', 'apps/app'), DEFAULT_REGISTRY)
  assert.equal(resolveRegistry('https://override.example.com', 'apps/app'), 'https://override.example.com/')
})

test('uses user credentials only for a matching mirror and path', () => {
  writeFileSync(path.join(home, '.npmrc'), '//mirror.test/team/:_authToken=${SETUP_TEST_TOKEN}\n')
  process.env.SETUP_TEST_TOKEN = 'fixture-token'
  const config = downloadConfig('https://mirror.test/team/npm/')
  assert.equal(config.authPath, '/team/')
  assert.equal(config.headers.authorization, 'Bearer fixture-token')
  assert.equal(downloadConfig('https://mirror.test/other/').headers, undefined)
  assert.equal(downloadConfig('https://other.test/team/').headers, undefined)
})
