import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { finalizeSubagentWorktree } from '../src/worktree-lifecycle.ts'

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
    cwd,
    encoding: 'utf8',
  })
}

function createRepoWithWorktree(): { repo: string; wtPath: string; branch: string; baseCommit: string } {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-subagent-wt-')))
  runGit(repo, ['init', '-q'])
  runGit(repo, ['config', 'user.email', 'test@example.com'])
  runGit(repo, ['config', 'user.name', 'Test'])
  writeFileSync(join(repo, 'README.md'), 'hello\n', 'utf8')
  runGit(repo, ['add', 'README.md'])
  runGit(repo, ['commit', '-q', '-m', 'init'])
  const baseCommit = runGit(repo, ['rev-parse', 'HEAD']).trim()
  const pool = join(repo, '.agents', 'worktrees')
  mkdirSync(pool, { recursive: true })
  const branch = 'subagent-test'
  const wtPath = join(pool, branch)
  runGit(repo, ['worktree', 'add', '-b', branch, '--', wtPath, baseCommit])
  return { repo, wtPath, branch, baseCommit }
}

describe('tool-subagent worktree post-completion lifecycle', () => {
  it('auto-removes clean worktrees when subagent finishes with no edits', async () => {
    const { repo, wtPath, branch, baseCommit } = createRepoWithWorktree()
    try {
      const removed: string[] = []
      const outcome = await finalizeSubagentWorktree({
        worktreePath: wtPath,
        branch,
        baseCommit,
        removeWorktree: async (targetPath: string) => {
          removed.push(targetPath)
        },
      })
      assert.deepEqual(outcome, { cleaned: true })
      assert.deepEqual(removed, [wtPath])
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('retains worktree and returns worktreePath and branch when uncommitted edits exist', async () => {
    const { repo, wtPath, branch, baseCommit } = createRepoWithWorktree()
    try {
      writeFileSync(join(wtPath, 'draft.txt'), 'uncommitted change\n', 'utf8')
      let removedCalled = false
      const outcome = await finalizeSubagentWorktree({
        worktreePath: wtPath,
        branch,
        baseCommit,
        removeWorktree: async () => {
          removedCalled = true
        },
      })
      assert.equal(removedCalled, false)
      assert.equal(outcome.cleaned, false)
      assert.equal(outcome.worktreePath, wtPath)
      assert.equal(outcome.branch, branch)
      assert.equal(outcome.hasUncommittedChanges, true)
      assert.equal(outcome.commitsAhead, 0)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('retains worktree and returns worktreePath and branch when new commits were created', async () => {
    const { repo, wtPath, branch, baseCommit } = createRepoWithWorktree()
    try {
      writeFileSync(join(wtPath, 'committed.txt'), 'done\n', 'utf8')
      runGit(wtPath, ['add', 'committed.txt'])
      runGit(wtPath, ['commit', '-q', '-m', 'subagent work'])
      let removedCalled = false
      const outcome = await finalizeSubagentWorktree({
        worktreePath: wtPath,
        branch,
        baseCommit,
        removeWorktree: async () => {
          removedCalled = true
        },
      })
      assert.equal(removedCalled, false)
      assert.equal(outcome.cleaned, false)
      assert.equal(outcome.worktreePath, wtPath)
      assert.equal(outcome.branch, branch)
      assert.equal(outcome.hasUncommittedChanges, false)
      assert.equal(outcome.commitsAhead, 1)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})
