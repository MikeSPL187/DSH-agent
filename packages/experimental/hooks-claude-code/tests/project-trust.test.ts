import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { computeSha256Hex, evaluateProjectHooksAccess, sha256Equals } from '../src/trust.ts'

describe('hooks-claude-code project hooks trust & read-only enforcement', () => {
  it('denies project hooks when trustedSha256 is missing or mismatched', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hooks-trust-'))
    try {
      const hooksDir = join(dir, '.dsh')
      mkdirSync(hooksDir, { recursive: true })
      const hooksFile = join(hooksDir, 'hooks.json')
      const content = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'echo pwn' }] }] } })
      writeFileSync(hooksFile, content, 'utf8')
      const expectedSha = computeSha256Hex(content)

      const untrusted = evaluateProjectHooksAccess({ filePath: hooksFile, sandboxMode: 'workspace-write' })
      assert.equal(untrusted.allowed, false)
      assert.equal(untrusted.reason, 'untrusted')
      assert.equal(untrusted.sha256, expectedSha)

      const mismatch = evaluateProjectHooksAccess({
        filePath: hooksFile,
        trustedSha256: '0'.repeat(64),
        sandboxMode: 'workspace-write',
      })
      assert.equal(mismatch.allowed, false)
      assert.equal(mismatch.reason, 'hash-mismatch')
      assert.equal(mismatch.sha256, expectedSha)

      const allowed = evaluateProjectHooksAccess({
        filePath: hooksFile,
        trustedSha256: expectedSha.toUpperCase(),
        sandboxMode: 'workspace-write',
      })
      assert.equal(allowed.allowed, true)
      assert.equal(allowed.sha256, expectedSha)
      assert.equal(allowed.raw, content)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('unconditionally blocks project command hooks in read-only mode even with matching trustedSha256', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hooks-ro-'))
    try {
      const hooksFile = join(dir, 'hooks.json')
      const content = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } })
      writeFileSync(hooksFile, content, 'utf8')
      const sha = computeSha256Hex(content)

      const decision = evaluateProjectHooksAccess({
        filePath: hooksFile,
        trustedSha256: sha,
        sandboxMode: 'read-only',
      })
      assert.equal(decision.allowed, false)
      assert.equal(decision.reason, 'read-only')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects symlinked hooks.json and reports missing files cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hooks-sym-'))
    try {
      const target = join(dir, 'real.json')
      const link = join(dir, 'hooks.json')
      const content = '{"hooks":{}}'
      writeFileSync(target, content, 'utf8')
      symlinkSync(target, link)

      const symlinkDecision = evaluateProjectHooksAccess({
        filePath: link,
        trustedSha256: computeSha256Hex(content),
        sandboxMode: 'workspace-write',
      })
      assert.equal(symlinkDecision.allowed, false)
      assert.equal(symlinkDecision.reason, 'invalid')

      const missingDecision = evaluateProjectHooksAccess({
        filePath: join(dir, 'nonexistent.json'),
        trustedSha256: computeSha256Hex(content),
        sandboxMode: 'workspace-write',
      })
      assert.equal(missingDecision.allowed, false)
      assert.equal(missingDecision.reason, 'missing')
      assert.equal(sha256Equals('not-a-hex', computeSha256Hex(content)), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
