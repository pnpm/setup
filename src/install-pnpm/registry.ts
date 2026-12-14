import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { info, warning } from '@actions/core'
import { parse as parseYaml } from 'yaml'

export const DEFAULT_REGISTRY = 'https://registry.npmjs.org/'

/**
 * The registry to resolve and download pnpm from: the `registry` input, else
 * the nearest workspace registry, else the npm registry.
 *
 * `pnpm_config_registry` and `npm_config_registry` are deliberately not read:
 * workflows already point them at registries that need a token to read, which
 * the download cannot send, and pnpm used to come from npm regardless.
 *
 * The result always ends in a slash. Mirrors are often served from a subpath
 * (`https://artifactory.example.com/api/npm/npm-remote`), and
 * `new URL('pnpm', base)` drops the last segment of a base without one.
 */
export function resolveRegistry (input: string, workingDirectory?: string): string {
  const configured = input.trim() || workspaceRegistry(workingDirectory) || DEFAULT_REGISTRY

  let url: URL
  try {
    url = new URL(configured)
  } catch {
    // Not echoed: an unparseable value may still hold a token.
    throw new Error('Invalid registry URL. Expected an absolute http(s) URL, e.g. https://registry.npmjs.org/.')
  }
  // Credentials in the URL would end up in logs and error messages, and
  // `fetch` refuses such URLs anyway.
  if (url.username || url.password) {
    throw new Error('The registry URL must not contain credentials. Registries that need authentication are not supported yet.')
  }
  // Request paths are resolved against the registry as a base URL, which drops
  // a query or fragment along with the last path segment. Not echoed: a query
  // is a common place for a token.
  if (url.search || url.hash) {
    throw new Error('The registry URL must not contain a query string or fragment.')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`Invalid registry URL "${url.href}". Only http and https registries are supported.`)
  }
  // The download is still checked against npm's signature, but over plain
  // http an attacker can steer which signed version a range or tag picks.
  if (url.protocol === 'http:') {
    warning(`The registry ${url.href} is not served over https, so the pnpm version it resolves can be tampered with in transit.`)
  }
  return url.href.endsWith('/') ? url.href : `${url.href}/`
}

function workspaceRegistry (workingDirectory?: string): string | undefined {
  const checkout = process.env.GITHUB_WORKSPACE
  if (!checkout || !workingDirectory) return undefined

  const root = path.resolve(checkout)
  const prefix = root.endsWith(path.sep) ? root : root + path.sep
  let dir = path.resolve(root, workingDirectory)
  while (dir === root || dir.startsWith(prefix)) {
    const file = path.join(dir, 'pnpm-workspace.yaml')
    if (existsSync(file)) return readWorkspaceRegistry(file)
    if (dir === root) break
    dir = path.dirname(dir)
  }
  return undefined
}

function readWorkspaceRegistry (file: string): string | undefined {
  let registry: unknown
  try {
    registry = parseYaml(readFileSync(file, 'utf8'), { merge: true, prettyErrors: false })?.registry
  } catch {
    // A parser error can include sensitive values from the workspace file.
    warning(`Could not read or parse ${file}. Using ${DEFAULT_REGISTRY} to download pnpm.`)
    return undefined
  }
  if (registry == null) return undefined
  // Never expand repository-controlled placeholders into a download URL.
  if (typeof registry !== 'string' || registry.includes('${')) {
    warning(`Expected a literal registry URL in ${file}. Using ${DEFAULT_REGISTRY} to download pnpm.`)
    return undefined
  }
  if (!registry.trim()) return undefined
  info(`Using the registry from ${file} to download pnpm.`)
  return registry.trim()
}
