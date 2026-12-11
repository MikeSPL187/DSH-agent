/**
 * Host Remote owner for the `worktrees` namespace (`worktrees/list`, `worktrees/create`,
 * `worktrees/remove`) backed by hook-safe Git subprocess calls.
 *
 * @module @deepseek-ai/dsh-api-workspace-controller/src/worktrees.ts
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {
  WorkspaceWorktreeCreated,
  WorkspaceWorktreeRemoved,
  WorkspaceWorktreeView,
} from './types.ts'

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 30_000
const GIT_MAX_BUFFER = 512 * 1024
const SAFE_BRANCH_SEGMENT = /^[A-Za-z0-9._-]+$/

function validateBranchName(branch: string): boolean {
  if (branch.length === 0 || branch.startsWith('-') || branch.includes('\\') || branch.includes(':')) return false
  return branch.split('/').every(part => part.length > 0 && part !== '.' && part !== '..' && SAFE_BRANCH_SEGMENT.test(part))
}

async function runGitSafe(cwd: string, args: readonly string[], signal?: AbortSignal): Promise<string> {
  const fullArgs = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args]
  try {
    const { stdout } = await execFileAsync('git', fullArgs, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      encoding: 'utf8',
      signal,
    })
    return stdout
  } catch (error: unknown) {
    if (signal?.aborted) {
      throw new RemoteError('gateway/cancelled', 'worktree operation was cancelled', {})
    }
    const err = error as { stderr?: string; message?: string }
    const detail = (err.stderr?.trim() || err.message || String(error)).slice(0, 400)
    throw new RemoteError('worktree/failed', detail, { reason: detail }, { cause: error })
  }
}

/**
 * Parse `git worktree list --porcelain` output into browser-safe views.
 * @param stdout - Raw porcelain stdout from Git.
 * @param repositoryRoot - Canonical repository root path.
 * @returns Parsed worktree views.
 */
export function parseWorkspaceWorktrees(stdout: string, repositoryRoot?: string): WorkspaceWorktreeView[] {
  const blocks = stdout.replace(/\r\n/g, '\n').trim().split(/\n\n+/).filter(Boolean)
  const items: WorkspaceWorktreeView[] = []
  for (let i = 0; i < blocks.length; i++) {
    let path = ''
    let head = ''
    let branch = ''
    let bare = false
    let detached = false
    for (const line of blocks[i].split('\n')) {
      if (line.startsWith('worktree ')) path = line.slice('worktree '.length).trim()
      else if (line.startsWith('HEAD ')) head = line.slice('HEAD '.length).trim()
      else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim()
        branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
      } else if (line === 'bare') bare = true
      else if (line === 'detached') detached = true
    }
    if (path.length === 0) continue
    items.push({
      path,
      branch,
      head,
      bare,
      detached,
      main: repositoryRoot !== undefined ? resolve(path) === resolve(repositoryRoot) : i === 0,
    })
  }
  return items
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host owner of the `worktrees` Remote namespace. */
    worktreeController: WorktreeController
  }
}

/** Host service backing `ctx.remote.worktrees` (`worktrees/list`, `worktrees/create`, `worktrees/remove`). */
export class WorktreeController extends TypertRemoteService {
  /** @param ctx - Host context. */
  constructor(ctx: Context) {
    super(ctx, 'worktreeController', { namespace: 'worktrees' })
  }

  /**
   * List all Git worktrees for one repository directory.
   * @param repoDir - Directory inside a Git repository.
   * @param signal - Cancellation signal.
   * @returns Parsed worktree list.
   */
  @Remote('list')
  async list(repoDir: string, signal: AbortSignal): Promise<readonly WorkspaceWorktreeView[]> {
    const root = await this.resolveRepoRoot(repoDir, signal)
    const stdout = await runGitSafe(root, ['worktree', 'list', '--porcelain'], signal)
    return parseWorkspaceWorktrees(stdout, root)
  }

  /**
   * Create a linked Git worktree under `<repoRoot>/.agents/worktrees/<branch>`.
   * @param repoDir - Directory inside the source Git repository.
   * @param name - Optional new branch name; generated when omitted.
   * @param from - Optional local commit/branch/tag; defaults to `HEAD`.
   * @param signal - Cancellation signal.
   * @returns Created worktree metadata.
   */
  @Remote('create')
  async create(
    repoDir: string,
    name: string | undefined,
    from: string | undefined,
    signal: AbortSignal,
  ): Promise<WorkspaceWorktreeCreated> {
    const root = await this.resolveRepoRoot(repoDir, signal)
    const branch = (name !== undefined && name.trim().length > 0) ? name.trim() : `worktree-${randomUUID().slice(0, 8)}`
    if (!validateBranchName(branch)) {
      throw new RemoteError('gateway/bad-request', 'invalid worktree branch name', { branch })
    }
    const revision = (from !== undefined && from.trim().length > 0) ? from.trim() : 'HEAD'
    await runGitSafe(root, ['check-ref-format', `refs/heads/${branch}`], signal)
    const baseCommit = (await runGitSafe(root, ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`], signal)).trim()
    const destination = resolve(join(root, '.agents', 'worktrees', branch))
    const pool = resolve(join(root, '.agents', 'worktrees'))
    if (!destination.startsWith(`${pool}/`) && destination !== pool) {
      throw new RemoteError('gateway/bad-request', 'worktree destination escapes pool directory', { branch })
    }
    if (existsSync(destination)) {
      throw new RemoteError('worktree/failed', `worktree path already exists: ${destination}`, { reason: 'path exists' })
    }
    mkdirSync(dirname(destination), { recursive: true })
    await runGitSafe(root, ['worktree', 'add', '-b', branch, '--', destination, baseCommit], signal)
    return { path: destination, branch, baseCommit, repositoryRoot: root }
  }

  /**
   * Remove one linked Git worktree (refuses to remove the main checkout).
   * @param repoDir - Directory inside the source Git repository.
   * @param path - Path of the linked worktree to remove.
   * @param force - Pass `--force` when removing a dirty checkout.
   * @param signal - Cancellation signal.
   * @returns Removal receipt.
   */
  @Remote('remove')
  async remove(
    repoDir: string,
    path: string,
    force: boolean | undefined,
    signal: AbortSignal,
  ): Promise<WorkspaceWorktreeRemoved> {
    const root = await this.resolveRepoRoot(repoDir, signal)
    const trimmed = path.trim()
    if (trimmed.length === 0) {
      throw new RemoteError('gateway/bad-request', 'worktree path must not be empty', {})
    }
    const target = resolve(root, trimmed)
    if (target === root) {
      throw new RemoteError('worktree/failed', 'cannot remove the main repository worktree', { reason: 'main worktree' })
    }
    const args = force === true
      ? ['worktree', 'remove', '--force', '--', target]
      : ['worktree', 'remove', '--', target]
    await runGitSafe(root, args, signal)
    return { removed: true, path: target }
  }

  private async resolveRepoRoot(repoDir: string, signal: AbortSignal): Promise<string> {
    const trimmed = repoDir.trim()
    if (trimmed.length === 0 || !existsSync(trimmed)) {
      throw new RemoteError('gateway/bad-request', 'repoDir must name an existing directory', { repoDir })
    }
    const top = await runGitSafe(resolve(trimmed), ['rev-parse', '--show-toplevel'], signal)
    return resolve(top.trim())
  }
}

export default WorktreeController
