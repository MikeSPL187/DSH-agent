/**
 * Security utilities for MCP Inspector:
 * - Per-server serialization lock/queue for `mcp/reconnect`
 * - `O_NOFOLLOW` symlink-safe bounded file reading for `.mcp.json`
 * - Workspace boundary + symlink verification
 * - Secret/token redaction in MCP `url` and `args`
 *
 * @module @deepseek-ai/dsh-api-settings-controller/src/mcp-security.ts
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { McpProjectServerSpec } from './types.ts'

/** Maximum permitted byte size of a workspace `.mcp.json` file. */
export const MAX_PROJECT_MCP_BYTES = 256 * 1024

const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/
const REDACTED = '***'

const SENSITIVE_KEY_PATTERN = /(?:^|[_.-])(token|key|secret|auth|authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|password|passwd|pwd|bearer|credential|credentials|private[_-]?key|signature|sig|jwt|session|cookie)(?:$|[_.-])|(?:token|key|secret|auth|password|passwd|bearer|credential)$/i

const SENSITIVE_FLAG_PATTERN = /^--?(?:[a-z0-9_-]*(?:token|api[-_]?key|secret|auth|authorization|password|passwd|pwd|bearer|credential|private[-_]?key|key))$/i

const HEADER_FLAG_PATTERN = /^(?:-H|--header)$/i

const SECRET_PREFIX_PATTERN = /^(?:sk-[A-Za-z0-9_-]{12,}|sk-ant-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[bpas]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})$/

const AUTH_SCHEME_PATTERN = /\b(Bearer|Basic|Token)\s+([^\s'"]+)/gi

/** Minimal registered workspace shape for containment validation. */
export interface WorkspaceBoundaryRecord {
  readonly id: string
  readonly path: string
}

/** Per-key async serialization queue preventing concurrent races on the same server. */
export class KeyedSerialQueue {
  private readonly tails = new Map<string, Promise<unknown>>()

  /**
   * Run `task` strictly after any previously queued work for `key` settles.
   * @param key - Serialization partition key (e.g. MCP server name).
   * @param task - Asynchronous operation to execute exclusively for `key`.
   * @returns Result of `task`.
   */
  enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const run = previous.then(task, task)
    const guard = run.then(() => undefined, () => undefined)
    this.tails.set(key, guard)
    void guard.finally(() => {
      if (this.tails.get(key) === guard) {
        this.tails.delete(key)
      }
    })
    return run
  }
}

/**
 * Constant-time SHA-256 hex digest comparison.
 * @param actualHex - Computed 64-char hex digest.
 * @param expectedHex - Caller-supplied trusted digest.
 * @returns True only when `expectedHex` is a valid 64-char hex string equal to `actualHex`.
 */
export function sha256Matches(actualHex: string, expectedHex: string | undefined): boolean {
  if (expectedHex === undefined) return false
  const clean = expectedHex.trim().toLowerCase()
  const actual = actualHex.trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(clean) || !/^[0-9a-f]{64}$/.test(actual)) return false
  const a = Buffer.from(actual, 'hex')
  const b = Buffer.from(clean, 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

function isInside(rootDir: string, candidate: string, allowEqual: boolean): boolean {
  const rel = relative(rootDir, candidate)
  if (rel === '') return allowEqual
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function assertNoSymlinkSegments(baseDir: string, targetPath: string): void {
  const baseStat = lstatSync(baseDir)
  if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    throw new Error(`base directory must be a real directory, not a symlink: ${baseDir}`)
  }
  const rel = relative(baseDir, targetPath)
  if (rel === '') return
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`workspaceDir escapes registered workspace: ${targetPath}`)
  }
  let current = baseDir
  for (const segment of rel.split(sep).filter(Boolean)) {
    current = join(current, segment)
    const st = lstatSync(current)
    if (st.isSymbolicLink()) {
      throw new Error(`symlinks are not permitted in workspaceDir: ${current}`)
    }
    if (!st.isDirectory()) {
      throw new Error(`workspaceDir path component is not a directory: ${current}`)
    }
  }
}

/**
 * Validate `workspaceDir` is an existing non-symlink directory, and when
 * `registeredWorkspaces` is supplied, verify it lies within a registered
 * workspace without traversing any symlink.
 * @param workspaceDir - Caller-supplied directory path.
 * @param registeredWorkspaces - Optional list of registered workspaces.
 * @returns Canonical directory path and matched workspace id when available.
 */
export function validateWorkspaceDirNoSymlink(
  workspaceDir: string,
  registeredWorkspaces?: readonly WorkspaceBoundaryRecord[],
): { readonly canonicalDir: string; readonly workspaceId?: string } {
  const trimmed = workspaceDir.trim()
  if (trimmed.length === 0) {
    throw new Error('workspaceDir must not be empty')
  }
  const resolved = resolve(trimmed)
  const st = lstatSync(resolved)
  if (st.isSymbolicLink()) {
    throw new Error('workspaceDir must not be a symbolic link')
  }
  if (!st.isDirectory()) {
    throw new Error('workspaceDir must be an existing directory')
  }
  const canonicalDir = realpathSync(resolved)
  if (registeredWorkspaces === undefined) {
    return { canonicalDir }
  }
  let matched: { readonly id: string; readonly root: string } | undefined
  for (const ws of registeredWorkspaces) {
    let wsRoot: string
    try {
      wsRoot = realpathSync(resolve(ws.path))
    } catch {
      continue
    }
    if (!isInside(wsRoot, canonicalDir, true)) continue
    if (matched === undefined || wsRoot.length > matched.root.length) {
      matched = { id: ws.id, root: wsRoot }
    }
  }
  if (matched === undefined) {
    throw new Error('workspaceDir is not inside any registered workspace')
  }
  if (!isInside(matched.root, resolved, true)) {
    throw new Error('workspaceDir traverses a symbolic link outside the registered workspace')
  }
  assertNoSymlinkSegments(matched.root, resolved)
  return { canonicalDir, workspaceId: matched.id }
}

/**
 * Read a regular file using `O_NOFOLLOW` + `fstatSync` so symlinks are never followed
 * and size caps are enforced on the exact opened file descriptor.
 * @param filePath - Path to read.
 * @param maxBytes - Maximum allowed file size in bytes.
 * @returns `{ exists: false }` on ENOENT, or `{ exists: true, raw }` with UTF-8 content.
 */
export function readRegularFileNoFollow(
  filePath: string,
  maxBytes: number = MAX_PROJECT_MCP_BYTES,
): { readonly exists: false } | { readonly exists: true; readonly raw: string } {
  let fd: number | undefined
  try {
    const lst = lstatSync(filePath)
    if (lst.isSymbolicLink()) {
      throw new Error('symlinks are not permitted for .mcp.json')
    }
    const noFollowFlag = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
    fd = openSync(filePath, constants.O_RDONLY | noFollowFlag)
    const st = fstatSync(fd)
    if (!st.isFile() || st.size > maxBytes) {
      throw new Error(`.mcp.json exceeds size cap (${maxBytes} bytes) or is not a regular file`)
    }
    const chunks: Buffer[] = []
    let total = 0
    const buf = Buffer.alloc(16 * 1024)
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null)
      if (n === 0) break
      total += n
      if (total > maxBytes) {
        throw new Error(`.mcp.json exceeds size cap (${maxBytes} bytes)`)
      }
      chunks.push(Buffer.from(buf.subarray(0, n)))
    }
    return { exists: true, raw: Buffer.concat(chunks, total).toString('utf8') }
  } catch (error: unknown) {
    const err = error as NodeJS.ErrnoException
    if (err.code === 'ENOENT') {
      return { exists: false }
    }
    if (err.code === 'ELOOP') {
      throw new Error('symlinks are not permitted for .mcp.json', { cause: error })
    }
    throw error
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

function isSensitiveParamName(name: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(name.trim())
}

function looksLikeSecretValue(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed.length === 0) return false
  if (SECRET_PREFIX_PATTERN.test(trimmed)) return true
  if (/^(?:Bearer|Basic|Token)\s+\S+/i.test(trimmed)) return true
  return false
}

/**
 * Mask userinfo credentials and sensitive query parameters in an MCP server URL.
 * @param rawUrl - Raw URL string from `.mcp.json`.
 * @returns Sanitized URL with secrets replaced by `***`.
 */
export function redactMcpUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  try {
    const parsed = new URL(trimmed)
    if (parsed.username.length > 0) parsed.username = REDACTED
    if (parsed.password.length > 0) parsed.password = REDACTED
    for (const [key, value] of [...parsed.searchParams.entries()]) {
      if (isSensitiveParamName(key) || looksLikeSecretValue(value)) {
        parsed.searchParams.set(key, REDACTED)
      }
    }
    if (parsed.hash.length > 1) {
      const hashBody = parsed.hash.slice(1)
      if (/(?:token|key|secret|auth|password|bearer)/i.test(hashBody)) {
        parsed.hash = `#${hashBody.replace(/([^=&]*?(?:token|key|secret|auth|password|bearer)[^=&]*)=([^&]*)/gi, `$1=${REDACTED}`)}`
      }
    }
    return parsed.toString()
  } catch {
    return trimmed
      .replace(/(:\/\/)([^/@\s]+)@/g, `$1${REDACTED}@`)
      .replace(/([?&][^=&]*(?:token|key|secret|auth|api_key|access_token|password|passwd|bearer|credential)[^=&]*)=([^&#]*)/gi, `$1=${REDACTED}`)
      .replace(AUTH_SCHEME_PATTERN, `$1 ${REDACTED}`)
  }
}

function redactInlineText(value: string): string {
  if (SECRET_PREFIX_PATTERN.test(value.trim())) return REDACTED
  if (/^https?:\/\/|^wss?:\/\//i.test(value.trim())) {
    return redactMcpUrl(value)
  }
  let out = value.replace(AUTH_SCHEME_PATTERN, `$1 ${REDACTED}`)
  out = out.replace(/https?:\/\/[^\s'"]+|wss?:\/\/[^\s'"]+/gi, match => redactMcpUrl(match))
  return out
}

function redactHeaderArg(header: string): string {
  const colon = header.indexOf(':')
  if (colon <= 0) return redactInlineText(header)
  const headerName = header.slice(0, colon).trim()
  const headerValue = header.slice(colon + 1).trim()
  if (
    /^(?:authorization|proxy-authorization|x-api-key|api-key|x-auth-token|x-access-token|cookie|set-cookie)$/i.test(headerName)
    || isSensitiveParamName(headerName)
    || looksLikeSecretValue(headerValue)
  ) {
    const schemeMatch = /^(Bearer|Basic|Token)\s+/i.exec(headerValue)
    if (schemeMatch !== null) {
      return `${headerName}: ${schemeMatch[1]} ${REDACTED}`
    }
    return `${headerName}: ${REDACTED}`
  }
  return `${headerName}: ${redactInlineText(headerValue)}`
}

/**
 * Mask secret values inside stdio MCP server `args` (flags like `--token`,
 * `--api-key`, `--secret`, `KEY=val`, `Bearer ...`, header flags, and inline URLs).
 * @param args - Raw command-line arguments from `.mcp.json`.
 * @returns New array with sensitive values replaced by `***`.
 */
export function redactMcpArgs(args: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const current = args[i]
    if (current === undefined) continue

    // 1. `--header` / `-H` followed by header value
    if (HEADER_FLAG_PATTERN.test(current)) {
      out.push(current)
      const next = args[i + 1]
      if (next !== undefined) {
        out.push(redactHeaderArg(next))
        i++
      }
      continue
    }

    // 2. `--flag=value` or `-f=value`
    if (current.startsWith('-')) {
      const eq = current.indexOf('=')
      if (eq > 0) {
        const flag = current.slice(0, eq)
        const val = current.slice(eq + 1)
        if (HEADER_FLAG_PATTERN.test(flag)) {
          out.push(`${flag}=${redactHeaderArg(val)}`)
        } else if (SENSITIVE_FLAG_PATTERN.test(flag) || looksLikeSecretValue(val)) {
          out.push(`${flag}=${REDACTED}`)
        } else {
          out.push(`${flag}=${redactInlineText(val)}`)
        }
        continue
      }
      // 3. `--token <value>` / `--api-key <value>` / `--secret <value>`
      if (SENSITIVE_FLAG_PATTERN.test(current)) {
        out.push(current)
        if (i + 1 < args.length) {
          out.push(REDACTED)
          i++
        }
        continue
      }
      out.push(redactInlineText(current))
      continue
    }

    // 4. `KEY=val` environment-style arguments
    const kvMatch = /^([A-Za-z_][A-Za-z0-9_.-]*)=([\s\S]*)$/.exec(current)
    if (kvMatch !== null) {
      const key = kvMatch[1] ?? ''
      const val = kvMatch[2] ?? ''
      if (isSensitiveParamName(key) || looksLikeSecretValue(val)) {
        out.push(`${key}=${REDACTED}`)
      } else {
        out.push(`${key}=${redactInlineText(val)}`)
      }
      continue
    }

    // 5. Inline Bearer/Basic tokens, secret prefixes, or URLs with embedded credentials
    out.push(redactInlineText(current))
  }
  return out
}

/**
 * Parse and redact MCP server entries from a workspace `.mcp.json` UTF-8 payload.
 * Never returns env/header secret values, URL credentials/tokens, or sensitive CLI args.
 * @param raw - Raw UTF-8 JSON content of `.mcp.json`.
 * @returns Sanitized server list and SHA-256 hex digest of the exact raw payload.
 */
export function parseProjectMcpJson(raw: string): { readonly sha256: string; readonly servers: readonly McpProjectServerSpec[] } {
  const sha256 = createHash('sha256').update(raw, 'utf8').digest('hex')
  const parsed: unknown = JSON.parse(raw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('.mcp.json root must be a JSON object')
  }
  const root = parsed as Record<string, unknown>
  const container = root.mcpServers ?? root.servers ?? {}
  if (typeof container !== 'object' || container === null || Array.isArray(container)) {
    throw new Error('.mcp.json "mcpServers" must be an object')
  }
  const servers: McpProjectServerSpec[] = []
  for (const [name, entry] of Object.entries(container as Record<string, unknown>)) {
    if (!SERVER_NAME_PATTERN.test(name)) continue
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const rec = entry as Record<string, unknown>
    const rawUrl = typeof rec.url === 'string' && rec.url.trim().length > 0 ? rec.url.trim() : undefined
    const command = typeof rec.command === 'string' && rec.command.trim().length > 0 ? rec.command.trim() : undefined
    const rawArgs = Array.isArray(rec.args)
      ? rec.args.filter((item): item is string => typeof item === 'string')
      : undefined
    if (rawUrl !== undefined) {
      servers.push({ serverName: name, transport: 'streamable-http', url: redactMcpUrl(rawUrl) })
    } else if (command !== undefined) {
      servers.push({
        serverName: name,
        transport: 'stdio',
        command,
        ...(rawArgs !== undefined ? { args: redactMcpArgs(rawArgs) } : {}),
      })
    }
  }
  return { sha256, servers }
}
