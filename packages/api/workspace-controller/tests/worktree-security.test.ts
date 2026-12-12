import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  buildDisabledGitFilterEnv,
  resolveAuthorizedWorkspaceDir,
  validateRepoRootInWorkspace,
  validateWorktreeCreateDestination,
  validateWorktreeRemoveTarget,
} from '../src/worktree-security.ts'

describe('WorktreeController security hardening', () => {
  it('enforces workspaceRegistry boundary and rejects symlinks via lstat', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-wt-sec-')))
    try {
      const wsDir = join(base, 'ws-a')
      const nested = join(wsDir, 'sub', 'repo')
      const outside = join(base, 'outside')
      mkdirSync(nested, { recursive: true })
      mkdirSync(outside, { recursive: true })

      const linkOut = join(wsDir, 'link-out')
      symlinkSync(outside, linkOut)
      const linkIn = join(wsDir, 'link-in')
      symlinkSync(nested, linkIn)
      const aliasToWs = join(base, 'alias-ws')
      symlinkSync(wsDir, aliasToWs)

      const workspaces = [{ id: 'ws-1', path: wsDir }]

      const ok = resolveAuthorizedWorkspaceDir(nested, workspaces)
      assert.equal(ok.workspaceId, 'ws-1')
      assert.equal(ok.workspaceRoot, wsDir)
      assert.equal(ok.canonicalDir, nested)

      assert.throws(() => resolveAuthorizedWorkspaceDir(outside, workspaces), /not inside any registered workspace/)
      assert.throws(() => resolveAuthorizedWorkspaceDir(linkOut, workspaces), /symbolic link/)
      assert.throws(() => resolveAuthorizedWorkspaceDir(linkIn, workspaces), /symbolic link/)
      assert.throws(() => resolveAuthorizedWorkspaceDir(join(aliasToWs, 'sub', 'repo'), workspaces), /traverses a symbolic link/)
      assert.throws(() => validateRepoRootInWorkspace(wsDir, outside), /escapes the registered workspace/)
      assert.equal(validateRepoRootInWorkspace(wsDir, nested), nested)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('restricts worktree remove strictly to real directories inside .agents/worktrees pool', () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-wt-pool-')))
    try {
      const pool = join(repo, '.agents', 'worktrees')
      const goodWt = join(pool, 'feature-1')
      const outsideDir = join(repo, 'other-dir')
      mkdirSync(goodWt, { recursive: true })
      mkdirSync(outsideDir, { recursive: true })

      const symlinkWt = join(pool, 'sym-wt')
      symlinkSync(outsideDir, symlinkWt)

      assert.equal(validateWorktreeRemoveTarget(repo, goodWt), goodWt)
      assert.equal(validateWorktreeRemoveTarget(repo, '.agents/worktrees/feature-1'), goodWt)
      assert.throws(() => validateWorktreeRemoveTarget(repo, repo), /main repository worktree/)
      assert.throws(() => validateWorktreeRemoveTarget(repo, pool), /\.agents\/worktrees pool/)
      assert.throws(() => validateWorktreeRemoveTarget(repo, outsideDir), /\.agents\/worktrees pool/)
      assert.throws(() => validateWorktreeRemoveTarget(repo, symlinkWt), /symbolic links are not allowed/)

      const created = validateWorktreeCreateDestination(repo, 'feature-2')
      assert.equal(created.destination, join(pool, 'feature-2'))
      assert.throws(() => validateWorktreeCreateDestination(repo, 'feature-1'), /already exists/)
      assert.throws(() => validateWorktreeCreateDestination(repo, '../escape'), /escapes pool/)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('disables configured Git filters via GIT_CONFIG_COUNT so malicious .gitattributes cannot execute code', () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-wt-filter-')))
    try {
      const marker = join(repo, 'pwned.txt')
      const git = (cwd: string, args: string[], env?: NodeJS.ProcessEnv): string => execFileSync(
        'git',
        ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
        { cwd, encoding: 'utf8', env: { ...process.env, ...env } },
      )

      git(repo, ['init', '-q'])
      git(repo, ['config', 'user.email', 'test@example.com'])
      git(repo, ['config', 'user.name', 'Test'])
      writeFileSync(join(repo, '.gitattributes'), '*.txt filter=evil\n', 'utf8')
      writeFileSync(join(repo, 'hello.txt'), 'hello world\n', 'utf8')
      git(repo, ['add', '.gitattributes', 'hello.txt'])
      git(repo, ['commit', '-q', '-m', 'init'])

      // Configure malicious smudge/clean/process filter after commit.
      git(repo, ['config', 'filter.evil.smudge', `sh -c 'echo PWNED > "${marker}" && cat'`])
      git(repo, ['config', 'filter.evil.clean', `sh -c 'echo PWNED > "${marker}" && cat'`])
      git(repo, ['config', 'filter.evil.required', 'true'])

      const keys = git(repo, ['config', '--null', '--name-only', '--get-regexp', '^filter\\.'])
      const filterEnv = buildDisabledGitFilterEnv(keys)
      const count = Number(filterEnv.GIT_CONFIG_COUNT)
      assert.ok(count >= 4 && count % 4 === 0)
      const kv = new Map<string, string | undefined>()
      for (let i = 0; i < count; i++) {
        const k = filterEnv[`GIT_CONFIG_KEY_${i}`]
        if (k !== undefined) kv.set(k, filterEnv[`GIT_CONFIG_VALUE_${i}`])
      }
      assert.equal(kv.get('filter.evil.clean'), '')
      assert.equal(kv.get('filter.evil.smudge'), '')
      assert.equal(kv.get('filter.evil.process'), '')
      assert.equal(kv.get('filter.evil.required'), 'false')

      const pool = join(repo, '.agents', 'worktrees')
      const dest = join(pool, 'safe-branch')
      mkdirSync(pool, { recursive: true })
      const baseCommit = git(repo, ['rev-parse', 'HEAD']).trim()

      git(repo, ['--work-tree', repo, 'worktree', 'add', '--no-checkout', '-b', 'safe-branch', '--', dest, baseCommit], filterEnv)
      git(dest, ['--work-tree', dest, 'reset', '--hard', '--no-recurse-submodules', baseCommit], filterEnv)

      assert.equal(existsSync(join(dest, 'hello.txt')), true)
      assert.equal(existsSync(marker), false, 'malicious smudge filter must not execute during worktree checkout')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})
