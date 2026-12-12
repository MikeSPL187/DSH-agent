/**
 * Post-completion worktree lifecycle helper for `tool-subagent`:
 * automatically deletes clean subagent worktrees (no uncommitted files and no
 * new commits beyond `baseCommit`) and retains dirty worktrees while returning
 * their `worktreePath` and `branch`.
 *
 * @module @deepseek-ai/dsh-tool-subagent/worktree-lifecycle
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 15_000
const GIT_MAX_BUFFER = 512 * 1024

/** Summary of uncommitted and committed changes inside a subagent worktree. */
export interface WorktreeChangeSummary {
  readonly hasChanges: boolean
  readonly hasUncommittedChanges: boolean
  readonly commitsAhead: number
}

/** Outcome of finalizing a subagent worktree after child completion. */
export type SubagentWorktreeOutcome =
  | {
    readonly cleaned: true
  }
  | {
    readonly cleaned: false
    readonly worktreePath: string
    readonly branch: string
    readonly hasUncommittedChanges: boolean
    readonly commitsAhead: number
  }

/** Options for finalizing one subagent-owned worktree. */
export interface FinalizeSubagentWorktreeOptions {
  readonly worktreePath: string
  readonly branch: string
  readonly baseCommit?: string
  readonly removeWorktree: (targetPath: string, force: boolean) => Promise<void>
  readonly inspectChanges?: (worktreePath: string, baseCommit?: string) => Promise<WorktreeChangeSummary>
}

async function runReadOnlyGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
    {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_NO_LAZY_FETCH: '1',
        GIT_TERMINAL_PROMPT: '0',
      },
    },
  )
  return stdout
}

/**
 * Inspect a Git worktree for uncommitted changes (staged, unstaged, untracked)
 * and new commits ahead of `baseCommit`.
 * @param worktreePath - Worktree checkout path.
 * @param baseCommit - Original commit SHA the worktree branched from.
 * @returns Change summary indicating whether any edits exist.
 */
export async function inspectWorktreeChanges(
  worktreePath: string,
  baseCommit?: string,
): Promise<WorktreeChangeSummary> {
  const statusOut = await runReadOnlyGit(worktreePath, ['status', '--porcelain'])
  const hasUncommittedChanges = statusOut.trim().length > 0
  let commitsAhead = 0
  if (baseCommit !== undefined && baseCommit.trim().length > 0) {
    const revOut = await runReadOnlyGit(worktreePath, ['rev-list', '--count', `${baseCommit.trim()}..HEAD`])
    const parsed = Number.parseInt(revOut.trim(), 10)
    if (Number.isFinite(parsed) && parsed > 0) {
      commitsAhead = parsed
    }
  }
  return {
    hasChanges: hasUncommittedChanges || commitsAhead > 0,
    hasUncommittedChanges,
    commitsAhead,
  }
}

/**
 * Clean up a subagent's worktree if it has no edits, or retain it and return
 * `{ worktreePath, branch }` when changes were produced.
 * @param options - Worktree metadata, removal callback, and optional inspector override.
 * @returns `{ cleaned: true }` when auto-removed, or retained worktree details when dirty.
 */
export async function finalizeSubagentWorktree(
  options: FinalizeSubagentWorktreeOptions,
): Promise<SubagentWorktreeOutcome> {
  const inspect = options.inspectChanges ?? inspectWorktreeChanges
  let summary: WorktreeChangeSummary
  try {
    summary = await inspect(options.worktreePath, options.baseCommit)
  } catch {
    // Never delete a worktree when inspection fails; retain so potential work is not lost.
    return {
      cleaned: false,
      worktreePath: options.worktreePath,
      branch: options.branch,
      hasUncommittedChanges: true,
      commitsAhead: 0,
    }
  }
  if (!summary.hasChanges) {
    await options.removeWorktree(options.worktreePath, false)
    return { cleaned: true }
  }
  return {
    cleaned: false,
    worktreePath: options.worktreePath,
    branch: options.branch,
    hasUncommittedChanges: summary.hasUncommittedChanges,
    commitsAhead: summary.commitsAhead,
  }
}
