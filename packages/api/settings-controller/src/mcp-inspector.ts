/**
 * Host owner of the `mcp` Remote namespace: live server listing, tool/resource/log
 * inspection, hot reconnect, and SHA-256 trust verification for workspace `.mcp.json`.
 *
 * @module @deepseek-ai/dsh-api-settings-controller/src/mcp-inspector.ts
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {
  McpLogEntry,
  McpProjectReloadResult,
  McpProjectServerSpec,
  McpResourceSummary,
  McpServerInspection,
  McpServerSummary,
} from './types.ts'

const MCP_INSPECTOR_REGISTRY_KEY = Symbol.for('dsh.mcp.inspector.registry')
const MAX_PROJECT_MCP_BYTES = 256 * 1024
const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/

interface LiveMcpConnection {
  inspect(): {
    readonly serverName: string
    readonly transport: 'stdio' | 'streamable-http'
    readonly status: 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'error'
    readonly toolNames: readonly string[]
    readonly connectedAt?: number
    readonly lastError?: string
    readonly instructions: string
    readonly logs: readonly McpLogEntry[]
  }
  listResourcesSafe(signal?: AbortSignal): Promise<readonly McpResourceSummary[]>
  reconnectNow(): Promise<void>
}

function liveRegistryOf(ctx: Context): Map<string, LiveMcpConnection> {
  const holder = ctx.root as unknown as Record<symbol, Map<string, LiveMcpConnection> | undefined>
  return holder[MCP_INSPECTOR_REGISTRY_KEY] ?? new Map<string, LiveMcpConnection>()
}

function toSummary(connection: LiveMcpConnection): McpServerSummary {
  const snap = connection.inspect()
  return {
    serverName: snap.serverName,
    transport: snap.transport,
    status: snap.status,
    toolCount: snap.toolNames.length,
    ...(snap.connectedAt === undefined ? {} : { connectedAt: snap.connectedAt }),
    ...(snap.lastError === undefined ? {} : { lastError: snap.lastError }),
  }
}

/**
 * Parse sanitized MCP server entries from a workspace `.mcp.json` raw UTF-8 payload.
 * Never returns environment variable or header secret values.
 * @param raw - Raw UTF-8 JSON content of `.mcp.json`.
 * @returns Sanitized server list and SHA-256 hex digest of the exact file bytes.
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
    const url = typeof rec.url === 'string' && rec.url.trim().length > 0 ? rec.url.trim() : undefined
    const command = typeof rec.command === 'string' && rec.command.trim().length > 0 ? rec.command.trim() : undefined
    const args = Array.isArray(rec.args)
      ? rec.args.filter((item): item is string => typeof item === 'string')
      : undefined
    if (url !== undefined) {
      servers.push({ serverName: name, transport: 'streamable-http', url })
    } else if (command !== undefined) {
      servers.push({
        serverName: name,
        transport: 'stdio',
        command,
        ...(args !== undefined ? { args } : {}),
      })
    }
  }
  return { sha256, servers }
}

function sha256Matches(actualHex: string, expectedHex: string | undefined): boolean {
  if (expectedHex === undefined) return false
  const clean = expectedHex.trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(clean)) return false
  const a = Buffer.from(actualHex.toLowerCase(), 'hex')
  const b = Buffer.from(clean, 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host owner of the `mcp` Remote namespace. */
    mcpInspectorController: McpInspectorController
  }
}

/** Host service backing `ctx.remote.mcp` (`mcp/list`, `mcp/inspect`, `mcp/reconnect`, `mcp/reloadProject`). */
export class McpInspectorController extends TypertRemoteService {
  /** @param ctx - Host context sharing the process MCP connection registry. */
  constructor(ctx: Context) {
    super(ctx, 'mcpInspectorController', { namespace: 'mcp' })
  }

  /**
   * List every mounted MCP server and its live connection state.
   * @returns Sorted server summaries.
   */
  @Remote('list')
  list(): McpServerSummary[] {
    return [...liveRegistryOf(this.ctx).values()]
      .map(toSummary)
      .sort((a, b) => a.serverName.localeCompare(b.serverName))
  }

  /**
   * Inspect one mounted MCP server: tools, live resources, instructions, and bounded logs.
   * @param serverName - Registered MCP server name.
   * @param signal - Cancellation for the live resource probe.
   * @returns Detailed server inspection snapshot.
   */
  @Remote('inspect')
  async inspect(serverName: string, signal: AbortSignal): Promise<McpServerInspection> {
    const connection = this.requireConnection(serverName)
    const snap = connection.inspect()
    const resources = await connection.listResourcesSafe(signal)
    return {
      serverName: snap.serverName,
      transport: snap.transport,
      status: snap.status,
      toolCount: snap.toolNames.length,
      ...(snap.connectedAt === undefined ? {} : { connectedAt: snap.connectedAt }),
      ...(snap.lastError === undefined ? {} : { lastError: snap.lastError }),
      tools: snap.toolNames,
      resources,
      logs: snap.logs,
      instructions: snap.instructions,
    }
  }

  /**
   * Force an immediate hot reconnect for one mounted MCP server.
   * @param serverName - Registered MCP server name.
   * @returns Updated server summary after the reconnect attempt settles.
   */
  @Remote('reconnect')
  async reconnect(serverName: string): Promise<McpServerSummary> {
    const connection = this.requireConnection(serverName)
    await connection.reconnectNow()
    return toSummary(connection)
  }

  /**
   * Inspect a workspace `.mcp.json` file and verify its SHA-256 trust digest.
   * @param workspaceDir - Canonical workspace directory containing `.mcp.json`.
   * @param trustedSha256 - Previously user-approved SHA-256 hex digest, if any.
   * @returns File path, SHA-256 digest, trust decision, and sanitized server specs.
   */
  @Remote('reloadProject')
  reloadProject(workspaceDir: string, trustedSha256?: string): McpProjectReloadResult {
    const trimmed = workspaceDir.trim()
    if (trimmed.length === 0) {
      throw new RemoteError('gateway/bad-request', 'workspaceDir must not be empty', {})
    }
    const configPath = join(resolve(trimmed), '.mcp.json')
    if (!existsSync(configPath)) {
      return { path: configPath, sha256: '', trusted: false, servers: [] }
    }
    try {
      const st = statSync(configPath)
      if (!st.isFile() || st.size > MAX_PROJECT_MCP_BYTES) {
        throw new Error(`.mcp.json exceeds size cap (${MAX_PROJECT_MCP_BYTES} bytes) or is not a regular file`)
      }
      const raw = readFileSync(configPath, 'utf8')
      const { sha256, servers } = parseProjectMcpJson(raw)
      return {
        path: configPath,
        sha256,
        trusted: sha256Matches(sha256, trustedSha256),
        servers,
      }
    } catch (error: unknown) {
      throw new RemoteError(
        'mcp/invalid-project',
        error instanceof Error ? error.message : String(error),
        { path: configPath, reason: error instanceof Error ? error.message : String(error) },
        { cause: error },
      )
    }
  }

  private requireConnection(serverName: string): LiveMcpConnection {
    const connection = liveRegistryOf(this.ctx).get(serverName)
    if (connection === undefined) {
      throw new RemoteError('mcp/not-found', `MCP server "${serverName}" is not active`, { serverName })
    }
    return connection
  }
}

export default McpInspectorController
