/**
 * Host owner of the `mcp` Remote namespace: live server listing, tool/resource/log
 * inspection, serialized hot reconnect, remote-access enforcement, `O_NOFOLLOW`
 * reading, secret redaction, and SHA-256 trust verification for workspace `.mcp.json`.
 *
 * @module @deepseek-ai/dsh-api-settings-controller/src/mcp-inspector.ts
 */

import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  KeyedSerialQueue,
  MAX_PROJECT_MCP_BYTES,
  parseProjectMcpJson,
  readRegularFileNoFollow,
  sha256Matches,
  validateWorkspaceDirNoSymlink,
  type WorkspaceBoundaryRecord,
} from './mcp-security.ts'
import type {
  McpLogEntry,
  McpProjectReloadResult,
  McpResourceSummary,
  McpServerInspection,
  McpServerSummary,
} from './types.ts'

export {
  KeyedSerialQueue,
  parseProjectMcpJson,
  readRegularFileNoFollow,
  redactMcpArgs,
  redactMcpUrl,
  sha256Matches,
  validateWorkspaceDirNoSymlink,
} from './mcp-security.ts'

const MCP_INSPECTOR_REGISTRY_KEY = Symbol.for('dsh.mcp.inspector.registry')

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

interface RemoteAccessLike {
  allows(resource: { readonly kind: string; readonly id?: string }): boolean
}

interface WorkspaceRegistryLike {
  list(): readonly WorkspaceBoundaryRecord[]
}

function liveRegistryOf(ctx: Context): Map<string, LiveMcpConnection> {
  const holder = ctx.root as unknown as Record<symbol, Map<string, LiveMcpConnection> | undefined>
  return holder[MCP_INSPECTOR_REGISTRY_KEY] ?? new Map<string, LiveMcpConnection>()
}

function optionalService<T>(ctx: Context, name: string): T | undefined {
  return (ctx as unknown as { get(serviceName: string): T | undefined }).get(name)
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

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host owner of the `mcp` Remote namespace. */
    mcpInspectorController: McpInspectorController
  }
}

/** Host service backing `ctx.remote.mcp` (`mcp/list`, `mcp/inspect`, `mcp/reconnect`, `mcp/reloadProject`). */
export class McpInspectorController extends TypertRemoteService {
  private readonly reconnectQueue = new KeyedSerialQueue()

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
    this.assertRemoteAccess('mcp/list', { kind: 'global' })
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
    this.assertRemoteAccess('mcp/inspect', { kind: 'global' })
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
   * Serialized per server name so concurrent reconnect requests never race.
   * @param serverName - Registered MCP server name.
   * @returns Updated server summary after the reconnect attempt settles.
   */
  @Remote('reconnect')
  async reconnect(serverName: string): Promise<McpServerSummary> {
    this.assertRemoteAccess('mcp/reconnect', { kind: 'global' })
    return await this.reconnectQueue.enqueue(serverName, async () => {
      const connection = this.requireConnection(serverName)
      await connection.reconnectNow()
      return toSummary(connection)
    })
  }

  /**
   * Inspect a workspace `.mcp.json` file with remote-access checks, `O_NOFOLLOW`
   * symlink protection, secret redaction, and SHA-256 trust verification.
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
    const workspaceRegistry = optionalService<WorkspaceRegistryLike>(this.ctx, 'workspaceRegistry')
    let validated: { readonly canonicalDir: string; readonly workspaceId?: string }
    try {
      validated = validateWorkspaceDirNoSymlink(trimmed, workspaceRegistry?.list())
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new RemoteError(
        'mcp/invalid-project',
        reason,
        { path: trimmed, reason },
        { cause: error },
      )
    }
    this.assertRemoteAccess(
      'mcp/reloadProject',
      validated.workspaceId !== undefined
        ? { kind: 'workspace', id: validated.workspaceId }
        : { kind: 'global' },
    )
    const configPath = join(validated.canonicalDir, '.mcp.json')
    try {
      const read = readRegularFileNoFollow(configPath, MAX_PROJECT_MCP_BYTES)
      if (!read.exists) {
        return { path: configPath, sha256: '', trusted: false, servers: [] }
      }
      const { sha256, servers } = parseProjectMcpJson(read.raw)
      return {
        path: configPath,
        sha256,
        trusted: sha256Matches(sha256, trustedSha256),
        servers,
      }
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new RemoteError(
        'mcp/invalid-project',
        reason,
        { path: configPath, reason },
        { cause: error },
      )
    }
  }

  private assertRemoteAccess(action: string, resource: { readonly kind: string; readonly id?: string }): void {
    const remoteAccess = optionalService<RemoteAccessLike>(this.ctx, 'remoteAccess')
    if (remoteAccess !== undefined && !remoteAccess.allows(resource)) {
      throw new RemoteError('mcp/access-denied', `access denied for ${action}`, {
        action,
        reason: 'no-allow',
      })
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
