import path from 'node:path'

import { info, setSecret, warning } from '@actions/core'
import { type PnpmRegistryConfig, resolveRegistryConfig } from 'get-pnpm'

/** Resolve only on a cache miss. The result contains secrets and must stay out of action state. */
export function downloadConfig (input: string, workingDirectory = '.'): PnpmRegistryConfig {
  const root = process.env.GITHUB_WORKSPACE || process.cwd()
  const config = resolveRegistryConfig({
    registry: input,
    cwd: path.resolve(root, workingDirectory),
    root,
    readProjectNpmrc: true,
    onWarning: warning,
    onWorkspaceRegistry: file => info(`Using the registry from ${file} to download pnpm.`),
  })
  const authorization = config.headers?.authorization
  if (authorization) {
    setSecret(authorization)
    setSecret(authorization.slice(authorization.indexOf(' ') + 1))
  }
  return config
}
