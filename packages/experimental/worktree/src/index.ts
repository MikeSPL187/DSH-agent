/** Creates a new Git branch and checkout, then changes the calling Session's working directory. */

import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-working-directory'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { PREPARE_DIRECTORY } from './directory.ts'
import { runCommand } from './process.ts'
import type { ProcessConfig } from './process.ts'
import { buildDisabledFilterOverrides, isStrictlyWithinPool, segmentsWithin } from './security.ts'
import type { CreatedWorktree, CreateWorktreeRequest, RemovedWorktree, WorktreeEntry } from './types.ts'

export type { CreatedWorktree, CreateWorktreeRequest, RemovedWorktree, WorktreeEntry } from './types.ts'
export { buildDisabledFilterOverrides, isStrictlyWithinPool, segmentsWithin } from './security.ts'

/**
 * Parse `git worktree list --porcelain` output into structured entries.
 * @param stdout - Raw porcelain stdout from `git worktree list --porcelain`.
 * @param repositoryRoot - Optional canonical primary repository path.
 * @returns Parsed worktree entries in Git's reported order (first entry is primary).
 */
export function parseWorktreePorcelain(stdout: string, repositoryRoot?: string): WorktreeEntry[] {
  const blocks = stdout.replace(/\r\n/g, '\n').trim().split(/\n\n+/).filter(Boolean)
  const entries: WorktreeEntry[] = []
  for (const [i, block] of blocks.entries()) {
    const lines = block.split('\n')
    let path = ''
    let head = ''
    let branch = ''
    let bare = false
    let detached = false
    for (const line of lines) {
      if (line.startsWith('worktree ')) path = line.slice('worktree '.length).trim()
      else if (line.startsWith('HEAD ')) head = line.slice('HEAD '.length).trim()
      else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim()
        branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
      } else if (line === 'bare') bare = true
      else if (line === 'detached') detached = true
    }
    if (path.length === 0) continue
    entries.push({
      path,
      branch,
      head,
      bare,
      detached,
      main: repositoryRoot !== undefined ? path === repositoryRoot : i === 0,
    })
  }
  return entries
}

/** Worktree location, generated names, executables, and subprocess resource limits. */
export interface Config {
  /** Relative checkout pool inside the source repository. */
  directory?: string
  /** Prefix for automatically generated branch and checkout names. */
  namePrefix?: string
  /** Executable name or absolute execution-world path of a Git release that honors `GIT_NO_LAZY_FETCH`. */
  gitCommand?: string
  /** Node executable used for sandboxed directory allocation. */
  nodeCommand?: string
  /** Deadline in milliseconds for one command. */
  timeoutMs?: number
  /** Subprocess termination grace in milliseconds. */
  graceMs?: number
  /** Maximum captured bytes per subprocess output stream. */
  maxOutputBytes?: number
}

type ResolvedConfig = Required<Config> & ProcessConfig

interface WorktreeSpec {
  branch: string
  revision: string
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    worktrees: WorktreeService
  }
}

/** Reject path traversal independently of Git's branch-name grammar. */
function relativePath(value: string): boolean {
  return value.length > 0 && !value.includes('\\') && !value.includes(':')
    && value.split('/').every(part => part.length > 0 && part !== '.' && part !== '..')
}

/** Creates retained Git worktrees under the mounted filesystem and sandbox providers. */
export class WorktreeService extends Service {
  static inject = ['workingDirectory', 'fs', 'subprocess', 'sandbox', 'sandboxPolicy']

  static Config: z<Config> = z.object({
    directory: z.string().default('.agents/worktrees'),
    namePrefix: z.string().default('worktree-'),
    gitCommand: z.string().default('git'),
    nodeCommand: z.string().default('node'),
    timeoutMs: z.number().default(60_000),
    graceMs: z.number().default(3_000),
    maxOutputBytes: z.number().default(65_536),
  })

  private readonly config: ResolvedConfig
  private readonly lifetime = new AbortController()
  private readonly pending = new Set<Promise<CreatedWorktree>>()

  constructor(ctx: Context, config: Config) {
    super(ctx, 'worktrees')
    this.config = config as ResolvedConfig
    if (!relativePath(this.config.directory)) throw new Error('worktree: directory must be a relative directory without dot segments')
    if (!relativePath(`${this.config.namePrefix}name`) || this.config.namePrefix.startsWith('-')) {
      throw new Error('worktree: namePrefix must produce a relative branch name')
    }
    for (const key of ['gitCommand', 'nodeCommand'] as const) {
      if (this.config[key].trim().length === 0) throw new Error(`worktree: ${key} must not be empty`)
    }
    for (const key of ['timeoutMs', 'graceMs', 'maxOutputBytes'] as const) {
      const value = this.config[key]
      if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_TIMER_DELAY_MS) {
        throw new Error(`worktree: ${key} must be a positive integer no greater than ${MAX_TIMER_DELAY_MS}`)
      }
    }
    ctx.effect(() => async () => {
      this.lifetime.abort(new Error('worktree service disposed'))
      await Promise.allSettled(this.pending)
    })
  }

  /**
   * Create a fresh branch and checkout at a pinned local revision, then enter it.
   * Existing branches or checkout paths fail. Uncommitted files stay in the source checkout.
   * Checkout disables configured clean, smudge, and process filters without changing Git config.
   * Repository-local replacement refs still apply; baseCommit reports the resolved object name.
   * The new checkout becomes current only after Git setup succeeds. Failures may retain newly
   * allocated Git/filesystem artifacts; no branch or checkout is removed automatically.
   * @param agent - caller whose current directory selects the source repository and file policy.
   * @param request - optional new name and local revision; defaults are generated name and HEAD.
   * @param signal - cancellation of lookup, creation, and working-directory publication.
   * @returns canonical checkout path, branch name, pinned commit, and source repository root.
   */
  async create(agent: Agent, request: CreateWorktreeRequest = {}, signal?: AbortSignal): Promise<CreatedWorktree> {
    const operationSignal = signal === undefined ? this.lifetime.signal : AbortSignal.any([this.lifetime.signal, signal])
    operationSignal.throwIfAborted()
    const operation = this.createCheckout(agent, this.resolve(request), true, operationSignal)
    this.pending.add(operation)
    try {
      return await operation
    } finally {
      this.pending.delete(operation)
    }
  }

  /**
   * Create a fresh branch and worktree without changing the calling Agent's working directory.
   * Used when spawning an isolated subagent in its own checkout.
   * @param agent - calling agent whose directory selects the source repository.
   * @param request - optional new branch name and local base revision.
   * @param signal - cancellation signal.
   * @returns canonical checkout path, branch name, pinned commit, and repository root.
   */
  async createDetached(agent: Agent, request: CreateWorktreeRequest = {}, signal?: AbortSignal): Promise<CreatedWorktree> {
    const operationSignal = signal === undefined ? this.lifetime.signal : AbortSignal.any([this.lifetime.signal, signal])
    operationSignal.throwIfAborted()
    const operation = this.createCheckout(agent, this.resolve(request), false, operationSignal)
    this.pending.add(operation)
    try {
      return await operation
    } finally {
      this.pending.delete(operation)
    }
  }

  /**
   * List all Git worktrees belonging to the calling Agent's repository.
   * @param agent - calling agent whose working directory selects the repository.
   * @param signal - cancellation signal.
   * @returns parsed worktree entries.
   */
  async list(agent: Agent, signal?: AbortSignal): Promise<readonly WorktreeEntry[]> {
    const operationSignal = signal === undefined ? this.lifetime.signal : AbortSignal.any([this.lifetime.signal, signal])
    operationSignal.throwIfAborted()
    const cwd = await this.ctx.workingDirectory.ensure(agent, operationSignal)
    const policy = this.ctx.sandboxPolicy.resolve({ session: agent.session })
    const run = (directory: string, args: string[]) => runCommand(
      this.ctx, this.config, policy, directory,
      [this.config.gitCommand, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
      operationSignal,
    )
    const rootOutput = await run(cwd, ['rev-parse', '--show-toplevel'])
    const rootTarget = await this.ctx.fs.resolve(rootOutput.stdout.replace(/\r?\n$/, ''), { cwd, signal: operationSignal })
    const repositoryRoot = this.ctx.fs.processPath(rootTarget)
    const listed = await run(repositoryRoot, ['worktree', 'list', '--porcelain'])
    return parseWorktreePorcelain(listed.stdout, repositoryRoot)
  }

  /**
   * Remove a linked Git worktree strictly inside the configured worktree pool
   * (defaults to `.agents/worktrees`, never the primary repository checkout or symlinks).
   * @param agent - calling agent whose working directory selects the repository.
   * @param targetPath - checkout path inside the worktree pool to remove.
   * @param force - pass `--force` when removing a dirty worktree.
   * @param signal - cancellation signal.
   * @returns removal confirmation.
   */
  async remove(agent: Agent, targetPath: string, force: boolean = false, signal?: AbortSignal): Promise<RemovedWorktree> {
    const operationSignal = signal === undefined ? this.lifetime.signal : AbortSignal.any([this.lifetime.signal, signal])
    operationSignal.throwIfAborted()
    const trimmed = targetPath.trim()
    if (trimmed.length === 0) throw new Error('worktree path must not be empty')
    const cwd = await this.ctx.workingDirectory.ensure(agent, operationSignal)
    const policy = this.ctx.sandboxPolicy.resolve({ session: agent.session })
    const run = (directory: string, args: string[]) => runCommand(
      this.ctx, this.config, policy, directory,
      [this.config.gitCommand, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
      operationSignal,
    )
    const rootOutput = await run(cwd, ['rev-parse', '--show-toplevel'])
    const rootTarget = await this.ctx.fs.resolve(rootOutput.stdout.replace(/\r?\n$/, ''), { cwd, signal: operationSignal })
    const repositoryRoot = this.ctx.fs.processPath(rootTarget)
    const poolLexical = resolve(repositoryRoot, this.config.directory)
    await this.assertNoSymlinksUnder(repositoryRoot, poolLexical, true, operationSignal)
    const poolTarget = await this.ctx.fs.resolve(this.config.directory, { cwd: repositoryRoot, signal: operationSignal })
    const poolPath = this.ctx.fs.processPath(poolTarget)
    if (!isStrictlyWithinPool(repositoryRoot, poolPath)) {
      throw new Error(`worktree pool escapes repository root: ${poolPath}`)
    }
    const candidateLexical = resolve(repositoryRoot, trimmed)
    if (candidateLexical === repositoryRoot) {
      throw new Error('cannot remove the primary repository worktree')
    }
    if (!isStrictlyWithinPool(poolPath, candidateLexical)) {
      throw new Error(`worktree removal target must be inside ${this.config.directory} pool`)
    }
    await this.assertNoSymlinksUnder(poolPath, candidateLexical, true, operationSignal)
    const targetInfo = await this.ctx.fs.lstat(candidateLexical, undefined, operationSignal)
    if (targetInfo === undefined || targetInfo.type !== 'directory') {
      throw new Error('worktree removal target must be an existing directory, not a symlink')
    }
    const resolvedTarget = await this.ctx.fs.resolve(trimmed, { cwd: repositoryRoot, signal: operationSignal })
    const canonicalTarget = this.ctx.fs.processPath(resolvedTarget)
    if (canonicalTarget === repositoryRoot) {
      throw new Error('cannot remove the primary repository worktree')
    }
    if (!isStrictlyWithinPool(poolPath, canonicalTarget)) {
      throw new Error(`worktree removal target resolves outside ${this.config.directory} pool`)
    }
    const args = force
      ? ['worktree', 'remove', '--force', '--', canonicalTarget]
      : ['worktree', 'remove', '--', canonicalTarget]
    await run(repositoryRoot, args)
    return { removed: true, path: canonicalTarget }
  }

  private async assertNoSymlinksUnder(
    baseDir: string,
    targetPath: string,
    requireExists: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const segments = segmentsWithin(baseDir, targetPath)
    if (segments === undefined) {
      throw new Error(`worktree path escapes allowed root: ${targetPath}`)
    }
    let current = baseDir
    for (const [index, segment] of segments.entries()) {
      current = join(current, segment)
      const info = await this.ctx.fs.lstat(current, undefined, signal)
      if (info === undefined) {
        if (requireExists) {
          throw new Error(`worktree path does not exist: ${current}`)
        }
        return
      }
      if (info.type === 'symlink') {
        throw new Error(`symbolic links are not permitted in worktree paths: ${current}`)
      }
      const isLast = index === segments.length - 1
      if (!isLast && info.type !== 'directory') {
        throw new Error(`worktree path component is not a directory: ${current}`)
      }
    }
  }

  private resolve(request: CreateWorktreeRequest): WorktreeSpec {
    const branch = request.name ?? `${this.config.namePrefix}${randomUUID()}`
    if (!relativePath(branch) || branch.startsWith('-')) throw new Error('worktree name must be a relative Git branch name')
    const revision = request.from ?? 'HEAD'
    if (revision.length === 0) throw new Error('worktree from must name a local commit, branch, or tag')
    return { branch, revision }
  }

  private async createCheckout(agent: Agent, { branch, revision }: WorktreeSpec, enter: boolean, signal: AbortSignal): Promise<CreatedWorktree> {
    const cwd = await this.ctx.workingDirectory.ensure(agent, signal)
    const policy = this.ctx.sandboxPolicy.resolve({ session: agent.session })
    const run = (directory: string, args: string[], allowedExitCodes?: number[], env?: NodeJS.ProcessEnv) => runCommand(
      this.ctx, this.config, policy, directory,
      [this.config.gitCommand, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
      signal, allowedExitCodes, env,
    )
    await run(cwd, ['check-ref-format', `refs/heads/${branch}`])
    const rootOutput = await run(cwd, ['rev-parse', '--show-toplevel'])
    const rootTarget = await this.ctx.fs.resolve(rootOutput.stdout.replace(/\r?\n$/, ''), { cwd, signal })
    const repositoryRoot = this.ctx.fs.processPath(rootTarget)
    const base = await run(repositoryRoot, ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`])
    const baseCommit = base.stdout.trim()
    const existing = await run(repositoryRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], [0, 1])
    if (existing.exitCode === 0) throw new Error(`worktree branch already exists: ${branch}`)
    const poolLexical = resolve(repositoryRoot, this.config.directory)
    await this.assertNoSymlinksUnder(repositoryRoot, poolLexical, false, signal)
    const pool = await this.ctx.fs.resolve(this.config.directory, { cwd: repositoryRoot, signal })
    const poolPath = this.ctx.fs.processPath(pool)
    if (!isStrictlyWithinPool(repositoryRoot, poolPath)) {
      throw new Error(`worktree pool escapes repository root: ${poolPath}`)
    }
    const destinationLexical = resolve(poolPath, branch)
    await this.assertNoSymlinksUnder(poolPath, destinationLexical, false, signal)
    const destination = await this.ctx.fs.resolve(branch, { cwd: poolPath, signal })
    const path = this.ctx.fs.processPath(destination)
    if (!isStrictlyWithinPool(poolPath, path)) {
      throw new Error(`worktree destination escapes pool directory: ${path}`)
    }
    if (await this.ctx.fs.lstat(path, undefined, signal) !== undefined) throw new Error(`worktree path already exists: ${path}`)
    try {
      await runCommand(this.ctx, this.config, policy, repositoryRoot,
        [this.config.nodeCommand, '--input-type=module', '-e', PREPARE_DIRECTORY, poolPath, path], signal)
      const repoConfigured = await run(repositoryRoot, ['config', '--null', '--name-only', '--get-regexp', '^filter\\.'], [0, 1])
      const addOverrides = buildDisabledFilterOverrides(repoConfigured.stdout)
      await run(
        repositoryRoot,
        ['--work-tree', repositoryRoot, 'worktree', 'add', '--no-checkout', '-b', branch, '--', path, baseCommit],
        undefined,
        addOverrides,
      )
      const configured = await run(path, ['config', '--null', '--name-only', '--get-regexp', '^filter\\.'], [0, 1])
      const checkoutOverrides = buildDisabledFilterOverrides(`${repoConfigured.stdout}\0${configured.stdout}`)
      await run(path, ['--work-tree', path, 'reset', '--hard', '--no-recurse-submodules', baseCommit], undefined, checkoutOverrides)
      const canonicalPath = enter ? await this.ctx.workingDirectory.set(agent, path, signal) : path
      return { path: canonicalPath, branch, baseCommit, repositoryRoot }
    } catch (error) {
      throw new Error(`Could not finish worktree ${branch} at ${path}. Any created checkout and branch are retained. ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
  }
}

export default WorktreeService
