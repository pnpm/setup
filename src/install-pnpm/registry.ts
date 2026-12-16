import { setSecret, warning } from '@actions/core'
import { type PnpmRegistryConfig, resolveRegistryConfig } from 'get-pnpm'

/** Resolve only on a cache miss. Keep credentials out of the saved action inputs. */
export function downloadConfig (input: string): PnpmRegistryConfig {
  const config = readRegistryConfig(input)
  const url = new URL(config.registry)
  // Credentials in the URL would end up in logs and error messages, and
  // `fetch` refuses such URLs anyway.
  if (url.username || url.password) {
    throw new Error('The registry URL must not contain credentials. Use a scoped credential in the runner’s user .npmrc.')
  }
  // Request paths are resolved against the registry as a base URL, which drops
  // a query or fragment along with the last path segment. Not echoed: a query
  // is a common place for a token.
  if (url.search || url.hash) {
    throw new Error('The registry URL must not contain a query string or fragment.')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Only http and https registries are supported.')
  }
  // The download is still checked against npm's signature, but over plain
  // http an attacker can steer which signed version a range or tag picks.
  if (url.protocol === 'http:') {
    warning(`The registry ${url.href} is not served over https, so the pnpm version it resolves can be tampered with in transit.`)
  }
  const authorization = config.headers?.authorization
  if (authorization) {
    setSecret(authorization)
    setSecret(authorization.slice(authorization.indexOf(' ') + 1))
  }
  return { ...config, registry: url.href }
}

function readRegistryConfig (input: string): PnpmRegistryConfig {
  try {
    return resolveRegistryConfig({ registry: input.trim() || undefined })
  } catch (error) {
    // Node includes the raw URL in ERR_INVALID_URL, which can expose a token.
    if ((error as NodeJS.ErrnoException).code !== 'ERR_INVALID_URL') throw error
  }
  throw new Error('Invalid registry URL. Expected an absolute http(s) URL, e.g. https://registry.npmjs.org/.')
}
