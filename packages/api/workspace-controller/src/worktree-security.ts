/**
 * Security validation helpers for Git worktree operations:
 * - Workspace boundary & symlink (`lstat`) containment checks
 * - `.agents/worktrees` pool enforcement for create/remove
 * - `GIT_CONFIG_COUNT` filter-disabling environment construction
 *
 * @module @deepseek-ai/dsh-api-workspace-controller/src/worktree-security.ts
 */

import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

/** Minimal workspace record required for boundary validation. */
export interface RegisteredWorkspaceBoundary {
  readonly id: string
  readonly path: string
}

/** Validated workspace match for a requested repository directory. */
export interface AuthorizedWorkspaceDir {
  readonly workspaceId: string
  readonly workspaceRoot: string
  readonly canonicalDir: string
}

/**
 * Check whether `candidate` lies inside `rootDir`.
 * @param rootDir - Canonical root directory.
 * @param candidate - Path to check.
 * @param allowEqual - Whether `candidate === rootDir` counts as inside.
 * @returns True when `candidate` is contained within `rootDir`.
 */
export function isPathInside(rootDir: string, candidate: string, allowEqual: boolean = false): boolean {
  const rel = relative(rootDir, candidate)
  if (rel === '') return allowEqual
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * Walk every existing path segment from `baseDir` down to `targetPath` with `lstatSync`
 * and throw if any segment is a symbolic link.
 * @param baseDir - Canonical base directory (must be an ancestor of or equal to `targetPath`).
 * @param targetPath - Target path to inspect.
 * @param requireTargetExists - Whether `targetPath` itself must exist.
 */
export function assertNoSymlinkSegments(
  baseDir: string,
  targetPath: string,
  requireTargetExists: boolean = true,
): void {
  const baseStat = lstatSync(baseDir)
  if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    throw new Error(`base directory must be a real directory, not a symlink: ${baseDir}`)
  }
  const rel = relative(baseDir, targetPath)
  if (rel === '') return
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`path escapes allowed directory: ${targetPath}`)
  }
  const segments = rel.split(sep).filter(Boolean)
  let current = baseDir
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment)
    const isLast = index === segments.length - 1
    let st: ReturnType<typeof lstatSync>
    try {
      st = lstatSync(current)
    } catch (error: unknown) {
      const err = error as NodeJS.ErrnoException
      if (err.code === 'ENOENT' && !requireTargetExists) {
        return
      }
      throw error
    }
    if (st.isSymbolicLink()) {
      throw new Error(`symbolic links are not allowed in worktree paths: ${current}`)
    }
    if (!isLast && !st.isDirectory()) {
      throw new Error(`non-directory path component encountered: ${current}`)
    }
  }
}

/**
 * Resolve `repoDir` against registered workspaces while forbidding symlinks
 * and escapes outside the registered workspace boundary.
 * @param repoDir - Caller-supplied directory path.
 * @param workspaces - Registered workspaces from `workspaceRegistry`.
 * @returns Matched workspace id, canonical workspace root, and canonical repoDir.
 */
export function resolveAuthorizedWorkspaceDir(
  repoDir: string,
  workspaces: readonly RegisteredWorkspaceBoundary[],
): AuthorizedWorkspaceDir {
  const trimmed = repoDir.trim()
  if (trimmed.length === 0) {
    throw new Error('repoDir must not be empty')
  }
  const resolved = resolve(trimmed)
  let dirStat: ReturnType<typeof lstatSync>
  try {
    dirStat = lstatSync(resolved)
  } catch {
    throw new Error('repoDir must name an existing directory')
  }
  if (dirStat.isSymbolicLink()) {
    throw new Error('repoDir must not be a symbolic link')
  }
  if (!dirStat.isDirectory()) {
    throw new Error('repoDir must name an existing directory')
  }
  const canonicalDir = realpathSync(resolved)

  let matched: { readonly id: string; readonly root: string } | undefined
  for (const ws of workspaces) {
    let wsRoot: string
    try {
      wsRoot = realpathSync(resolve(ws.path))
    } catch {
      continue
    }
    if (!isPathInside(wsRoot, canonicalDir, true)) continue
    if (matched === undefined || wsRoot.length > matched.root.length) {
      matched = { id: ws.id, root: wsRoot }
    }
  }
  if (matched === undefined) {
    throw new Error('repoDir is not inside any registered workspace')
  }
  if (!isPathInside(matched.root, resolved, true)) {
    throw new Error('repoDir traverses a symbolic link outside the registered workspace')
  }
  assertNoSymlinkSegments(matched.root, resolved, true)
  return {
    workspaceId: matched.id,
    workspaceRoot: matched.root,
    canonicalDir,
  }
}

/**
 * Verify that a Git repository root returned by `git rev-parse --show-toplevel`
 * remains inside the authorized workspace and is not a symbolic link.
 * @param workspaceRoot - Canonical authorized workspace root.
 * @param rawRepoRoot - Raw path printed by Git.
 * @returns Canonical repository root path.
 */
export function validateRepoRootInWorkspace(workspaceRoot: string, rawRepoRoot: string): string {
  const trimmed = rawRepoRoot.trim()
  if (trimmed.length === 0) {
    throw new Error('git did not report a repository root')
  }
  const resolved = resolve(trimmed)
  const st = lstatSync(resolved)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error('repository root must be a real directory, not a symlink')
  }
  const canonicalRoot = realpathSync(resolved)
  if (!isPathInside(workspaceRoot, canonicalRoot, true) || !isPathInside(workspaceRoot, resolved, true)) {
    throw new Error('repository root escapes the registered workspace boundary')
  }
  assertNoSymlinkSegments(workspaceRoot, resolved, true)
  return canonicalRoot
}

/**
 * Validate a worktree creation destination under `<repositoryRoot>/<poolRelative>/<branch>`.
 * Rejects path escapes, symlinks along existing segments, and existing/dangling destinations.
 * @param repositoryRoot - Canonical repository root.
 * @param branch - Validated branch name.
 * @param poolRelative - Relative pool path (defaults to `.agents/worktrees`).
 * @returns Canonical pool path and destination path.
 */
export function validateWorktreeCreateDestination(
  repositoryRoot: string,
  branch: string,
  poolRelative: string = '.agents/worktrees',
): { readonly pool: string; readonly destination: string } {
  const realRoot = realpathSync(repositoryRoot)
  const pool = resolve(realRoot, poolRelative)
  if (!isPathInside(realRoot, pool, false)) {
    throw new Error('worktree pool escapes repository root')
  }
  const destination = resolve(pool, branch)
  if (!isPathInside(pool, destination, false)) {
    throw new Error('worktree destination escapes pool directory')
  }
  assertNoSymlinkSegments(realRoot, pool, false)
  assertNoSymlinkSegments(realRoot, destination, false)
  try {
    lstatSync(destination)
    throw new Error(`worktree path already exists: ${destination}`)
  } catch (error: unknown) {
    const err = error as NodeJS.ErrnoException
    if (err.code !== 'ENOENT') throw error
  }
  return { pool, destination }
}

/**
 * Validate that a worktree removal target is a real directory strictly inside
 * `<repositoryRoot>/.agents/worktrees` with no symbolic links along the path.
 * @param repositoryRoot - Canonical repository root.
 * @param targetPath - Caller-supplied worktree path to remove.
 * @param poolRelative - Relative pool path (defaults to `.agents/worktrees`).
 * @returns Canonical path of the worktree to remove.
 */
export function validateWorktreeRemoveTarget(
  repositoryRoot: string,
  targetPath: string,
  poolRelative: string = '.agents/worktrees',
): string {
  const trimmed = targetPath.trim()
  if (trimmed.length === 0) {
    throw new Error('worktree path must not be empty')
  }
  const realRoot = realpathSync(repositoryRoot)
  const pool = resolve(realRoot, poolRelative)
  assertNoSymlinkSegments(realRoot, pool, true)
  const realPool = realpathSync(pool)

  const candidate = resolve(realRoot, trimmed)
  if (candidate === realRoot) {
    throw new Error('cannot remove the main repository worktree')
  }
  if (!isPathInside(realPool, candidate, false)) {
    throw new Error('worktree path must be inside .agents/worktrees pool')
  }
  assertNoSymlinkSegments(realPool, candidate, true)
  const targetStat = lstatSync(candidate)
  if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
    throw new Error('worktree removal target must be a real directory, not a symlink')
  }
  const canonicalTarget = realpathSync(candidate)
  if (canonicalTarget === realRoot || !isPathInside(realPool, canonicalTarget, false)) {
    throw new Error('worktree path resolves outside .agents/worktrees pool')
  }
  return canonicalTarget
}

/**
 * Build Git environment overrides (`GIT_CONFIG_COUNT`) that neutralize every
 * configured `filter.<driver>.{clean,smudge,process,required}` entry so
 * malicious `.gitattributes` files cannot execute code during checkout/reset.
 * @param configuredKeysNullDelimited - Raw stdout of `git config --null --name-only --get-regexp '^filter\.'`.
 * @returns Environment overrides to merge over `process.env`.
 */
export function buildDisabledGitFilterEnv(configuredKeysNullDelimited: string): NodeJS.ProcessEnv {
  const drivers = new Set<string>()
  for (const rawKey of configuredKeysNullDelimited.split('\0')) {
    const key = rawKey.trim()
    if (!key.startsWith('filter.')) continue
    const separator = key.lastIndexOf('.')
    if (separator <= 'filter.'.length) continue
    const driver = key.slice('filter.'.length, separator)
    if (driver.length > 0) drivers.add(driver)
  }
  const overrides: NodeJS.ProcessEnv = {
    GIT_NO_LAZY_FETCH: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: String(drivers.size * 4),
  }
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
