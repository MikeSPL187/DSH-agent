/** Public requests and results for creating a Git worktree and entering it. */

/** A new checkout from a locally available Git commit, branch, or tag. */
export interface CreateWorktreeRequest {
  /** New branch name, also used as the relative checkout directory; omission generates a name. */
  name?: string
  /** Local revision to resolve before creation; omission selects HEAD. */
  from?: string
}

/** Committed Git baseline and the calling Session's resulting working directory. */
export interface CreatedWorktree {
  /** Canonical absolute checkout directory in the filesystem provider's execution world. */
  path: string
  /** Newly created branch name. */
  branch: string
  /** Resolved commit object name; repository-local replacement refs can change its checked-out content. */
  baseCommit: string
  /** Canonical root of the source checkout. */
  repositoryRoot: string
}

/** One Git worktree discovered by `git worktree list --porcelain`. */
export interface WorktreeEntry {
  /** Absolute checkout path. */
  readonly path: string
  /** Short branch name (empty when detached or bare). */
  readonly branch: string
  /** Checked-out commit SHA. */
  readonly head: string
  /** Whether this entry is a bare repository. */
  readonly bare: boolean
  /** Whether HEAD is detached. */
  readonly detached: boolean
  /** Whether this entry is the primary worktree. */
  readonly main: boolean
}

/** Receipt after removing a linked Git worktree. */
export interface RemovedWorktree {
  readonly removed: true
  readonly path: string
}
