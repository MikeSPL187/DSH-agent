/**
 * Trust and sandbox gating for workspace-local `.dsh/hooks.json` command hooks.
 *
 * Project hooks execute arbitrary shell commands, so they are denied by default
 * until the user approves the exact file SHA-256 digest (`trustedSha256`), and
 * are unconditionally blocked whenever the session runs in `read-only` mode.
 *
 * @module @deepseek-ai/dsh-hooks-claude-code/trust
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'

/** Maximum permitted size in bytes for a project `.dsh/hooks.json` file. */
export const MAX_PROJECT_HOOKS_BYTES = 256 * 1024

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/

/** Inputs controlling whether a project-local `.dsh/hooks.json` file may run. */
export interface ProjectHooksTrustInput {
  /** Absolute path to `<workdir>/.dsh/hooks.json`. */
  readonly filePath: string
  /** User-approved SHA-256 hex digest required to authorize project command hooks. */
  readonly trustedSha256?: string
  /** Effective sandbox mode for the current session, if known. */
  readonly sandboxMode?: string
}

/** Result of evaluating trust and sandbox policy for a project hooks file. */
export type ProjectHooksTrustDecision =
  | {
    readonly allowed: true
    readonly sha256: string
    readonly raw: string
    readonly mtimeMs: number
  }
  | {
    readonly allowed: false
    readonly reason: 'missing' | 'read-only' | 'untrusted' | 'hash-mismatch' | 'invalid'
    readonly sha256?: string
    readonly error?: string
  }

/**
 * Compute the lowercase hex SHA-256 digest of raw bytes or UTF-8 text.
 * @param input - File contents to hash.
 * @returns 64-character lowercase hexadecimal SHA-256 digest.
 */
export function computeSha256Hex(input: Buffer | string): string {
  return typeof input === 'string'
    ? createHash('sha256').update(input, 'utf8').digest('hex')
    : createHash('sha256').update(input).digest('hex')
}

/**
 * Constant-time comparison between a computed SHA-256 hex digest and a configured digest.
 * @param actualHex - Computed 64-char hex digest.
 * @param expectedHex - User-supplied trusted SHA-256 hex digest.
 * @returns True only when `expectedHex` is a valid 64-char hex digest matching `actualHex`.
 */
export function sha256Equals(actualHex: string, expectedHex: string | undefined): boolean {
  if (expectedHex === undefined) return false
  const expected = expectedHex.trim().toLowerCase()
  const actual = actualHex.trim().toLowerCase()
  if (!SHA256_HEX_PATTERN.test(expected) || !SHA256_HEX_PATTERN.test(actual)) return false
  const a = Buffer.from(actual, 'hex')
  const b = Buffer.from(expected, 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

function readRegularFileNoFollow(filePath: string, maxBytes: number): {
  readonly ok: true
  readonly bytes: Buffer
  readonly mtimeMs: number
} | {
  readonly ok: false
  readonly missing: boolean
  readonly error: string
} {
  let fd: number | undefined
  try {
    const lst = lstatSync(filePath)
    if (lst.isSymbolicLink()) {
      return { ok: false, missing: false, error: 'symlinks are not permitted for project hooks.json' }
    }
    const noFollowFlag = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
    fd = openSync(filePath, constants.O_RDONLY | noFollowFlag)
    const st = fstatSync(fd)
    if (!st.isFile()) {
      return { ok: false, missing: false, error: 'project hooks.json must be a regular file' }
    }
    if (st.size > maxBytes) {
      return { ok: false, missing: false, error: `project hooks.json exceeds size cap (${maxBytes} bytes)` }
    }
    const chunks: Buffer[] = []
    let total = 0
    const buf = Buffer.alloc(16 * 1024)
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null)
      if (n === 0) break
      total += n
      if (total > maxBytes) {
        return { ok: false, missing: false, error: `project hooks.json exceeds size cap (${maxBytes} bytes)` }
      }
      chunks.push(Buffer.from(buf.subarray(0, n)))
    }
    return { ok: true, bytes: Buffer.concat(chunks, total), mtimeMs: st.mtimeMs }
  } catch (error: unknown) {
    const err = error as NodeJS.ErrnoException
    if (err.code === 'ENOENT') {
      return { ok: false, missing: true, error: 'file not found' }
    }
    if (err.code === 'ELOOP') {
      return { ok: false, missing: false, error: 'symlinks are not permitted for project hooks.json' }
    }
    return { ok: false, missing: false, error: err.message || String(error) }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close failure after read/error.
      }
    }
  }
}

/**
 * Evaluate whether project-local `.dsh/hooks.json` command hooks are authorized to run.
 *
 * Enforces:
 * 1. Unconditional denial in `read-only` sandbox mode (even if `trustedSha256` matches).
 * 2. Symlink-safe (`O_NOFOLLOW`) bounded file reading to avoid TOCTOU between hashing and parsing.
 * 3. Mandatory `trustedSha256` verification before any project command hook may load.
 *
 * @param input - Target file path, user-approved digest, and current sandbox mode.
 * @returns Authorization decision including the verified raw file text when allowed.
 */
export function evaluateProjectHooksAccess(input: ProjectHooksTrustInput): ProjectHooksTrustDecision {
  if (input.sandboxMode === 'read-only') {
    return { allowed: false, reason: 'read-only' }
  }
  const read = readRegularFileNoFollow(input.filePath, MAX_PROJECT_HOOKS_BYTES)
  if (!read.ok) {
    if (read.missing) return { allowed: false, reason: 'missing' }
    return { allowed: false, reason: 'invalid', error: read.error }
  }
  const sha256 = computeSha256Hex(read.bytes)
  const expected = input.trustedSha256?.trim()
  if (expected === undefined || expected.length === 0) {
    return { allowed: false, reason: 'untrusted', sha256 }
  }
  if (!sha256Equals(sha256, expected)) {
    return { allowed: false, reason: 'hash-mismatch', sha256 }
  }
  return {
    allowed: true,
    sha256,
    raw: read.bytes.toString('utf8'),
    mtimeMs: read.mtimeMs,
  }
}
