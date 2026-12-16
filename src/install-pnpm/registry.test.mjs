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
process.env.PNPM_CONFIG_HOME = home
for (const name of Object.keys(process.env)) {
  if (/^p?npm_config_(?:registry|\/\/)/i.test(name)) delete process.env[name]
}
after(() => rmSync(home, { recursive: true, force: true }))

function resolveRegistry (input) {
  return downloadConfig(input).registry
}

test('defaults to the npm registry', () => {
  assert.equal(resolveRegistry(''), DEFAULT_REGISTRY)
  assert.equal(resolveRegistry('  '), DEFAULT_REGISTRY)
})

test('the input overrides runner registry settings and pnpm takes precedence over npm', testContext => {
  testContext.after(() => {
    delete process.env.PNPM_CONFIG_REGISTRY
    delete process.env.NPM_CONFIG_REGISTRY
  })
  process.env.NPM_CONFIG_REGISTRY = 'https://npm.example.com/'
  assert.equal(resolveRegistry(''), 'https://npm.example.com/')
  process.env.PNPM_CONFIG_REGISTRY = 'https://pnpm.example.com/'
  assert.equal(resolveRegistry(''), 'https://pnpm.example.com/')
  assert.equal(resolveRegistry('https://override.test'), 'https://override.test/')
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

test('does not expose invalid registry values in errors', testContext => {
  process.env.NPM_CONFIG_REGISTRY = 'invalid-s3cret'
  testContext.after(() => {
    delete process.env.NPM_CONFIG_REGISTRY
  })
  assert.throws(() => downloadConfig(''), error =>
    /Invalid registry URL/.test(error.message) && !JSON.stringify(error).includes('s3cret'))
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

test('checkout files cannot select the download registry or supply credentials', testContext => {
  const checkout = path.join(home, 'checkout')
  mkdirSync(checkout)
  const previous = process.cwd()
  testContext.after(() => process.chdir(previous))
  process.chdir(checkout)
  writeFileSync('pnpm-workspace.yaml', 'registry: https://workspace.test/')
  writeFileSync('.npmrc', 'registry=https://project.test/\n//registry.npmjs.org/:_authToken=project-token')
  assert.deepEqual(downloadConfig(''), { registry: DEFAULT_REGISTRY })
  assert.deepEqual(downloadConfig(DEFAULT_REGISTRY), { registry: DEFAULT_REGISTRY })
})

test('uses scoped environment credentials for the selected registry', testContext => {
  const key = 'npm_config_//mirror.test/team/:_authToken'
  process.env[key] = 'fixture-token'
  testContext.after(() => {
    delete process.env[key]
  })
  assert.equal(downloadConfig('https://mirror.test/team/').headers.authorization, 'Bearer fixture-token')
  assert.equal(downloadConfig('https://other.test/team/').headers, undefined)
})

test('uses user credentials only for a matching mirror and path', () => {
  writeFileSync(path.join(home, '.npmrc'), 'registry=https://mirror.test/team/npm/\n//mirror.test/team/:_authToken=${SETUP_TEST_TOKEN}\n')
  process.env.SETUP_TEST_TOKEN = 'fixture-token'
  const config = downloadConfig('')
  assert.equal(config.registry, 'https://mirror.test/team/npm/')
  assert.equal(config.authPath, '/team/')
  assert.equal(config.headers.authorization, 'Bearer fixture-token')
  assert.equal(downloadConfig('https://mirror.test/other/').headers, undefined)
  assert.equal(downloadConfig('https://other.test/team/').headers, undefined)
})
