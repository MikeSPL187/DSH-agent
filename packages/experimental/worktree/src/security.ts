/**
 * Pure path-containment and Git filter-neutralization helpers for WorktreeService.
 *
 * @module @deepseek-ai/dsh-worktree/security
 */

import { isAbsolute, relative, sep } from 'node:path'

/**
 * Check whether `candidatePath` is strictly contained within `poolPath`
 * (neither equal to `poolPath` nor escaping above it).
 * @param poolPath - Canonical worktree pool directory (e.g. `<repo>/.agents/worktrees`).
 * @param candidatePath - Candidate checkout directory path.
 * @returns True only when `candidatePath` is a proper descendant of `poolPath`.
 */
export function isStrictlyWithinPool(poolPath: string, candidatePath: string): boolean {
  const rel = relative(poolPath, candidatePath)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return false
  }
  return true
}

/**
 * Split the relative path from `baseDir` to `targetPath` into segments when
 * `targetPath` is strictly inside `baseDir`; returns `undefined` otherwise.
 * @param baseDir - Canonical ancestor directory.
 * @param targetPath - Descendant path.
 * @returns Path segments relative to `baseDir`, or `undefined` if outside/equal.
 */
export function segmentsWithin(baseDir: string, targetPath: string): readonly string[] | undefined {
  if (!isStrictlyWithinPool(baseDir, targetPath)) return undefined
  const rel = relative(baseDir, targetPath)
  const parts = rel.split(sep).filter(Boolean)
  return parts.length > 0 ? parts : undefined
}

/**
 * Build `GIT_CONFIG_COUNT` environment overrides neutralizing every configured
 * `filter.<driver>.{clean,smudge,process,required}` entry.
 * @param configuredKeysStdout - NUL-delimited output from `git config --null --name-only --get-regexp '^filter\.'`.
 * @returns Process environment overrides disabling all discovered filter drivers.
 */
export function buildDisabledFilterOverrides(configuredKeysStdout: string): NodeJS.ProcessEnv {
  const drivers = new Set<string>()
  for (const rawKey of configuredKeysStdout.split('\0')) {
    const key = rawKey.trim()
    if (!key.startsWith('filter.')) continue
    const separator = key.lastIndexOf('.')
    if (separator <= 'filter.'.length) continue
    const driver = key.slice('filter.'.length, separator)
    if (driver.length > 0) drivers.add(driver)
  }
  const overrides: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: String(drivers.size * 4) }
  let index = 0
  for (const driver of drivers) {
    for (const attribute of ['clean', 'smudge', 'process', 'required'] as const) {
      overrides[`GIT_CONFIG_KEY_${index}`] = `filter.${driver}.${attribute}`
      overrides[`GIT_CONFIG_VALUE_${index}`] = attribute === 'required' ? 'false' : ''
      index++
    }
  }
  return overrides
}
