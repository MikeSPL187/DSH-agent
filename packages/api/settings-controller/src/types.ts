/**
 * Browser-safe failure vocabulary of the configuration surfaces this package
 * serves. The redacted views themselves live with their seam in
 * `@deepseek-ai/dsh-settings/types`, whose Cordis event declarations already
 * register that file for the Client compilation face.
 *
 * @module @deepseek-ai/dsh-api-settings-controller/types
 */

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /**
     * Every seam refusal that is not a stale write: an unregistered or malformed
     * namespace, a read-only provider, schema validation, storage.
     */
    'settings/rejected': { readonly ns: string }
    /**
     * The stored revision moved after the caller read it. Its own outcome rather
     * than an invalid request: the caller must re-read and re-apply.
     */
    'settings/conflict': { readonly ns: string; readonly expected: number; readonly actual: number }
    /**
     * The provider refused a valid credential write, for example because the
     * stored document no longer parses. The details name only the reference,
     * never the value.
     */
    'credential/rejected': { readonly ref: string }
    /** Requested MCP server name is not mounted in the live registry. */
    'mcp/not-found': { readonly serverName: string }
    /** Project `.mcp.json` could not be read or parsed safely. */
    'mcp/invalid-project': { readonly path: string; readonly reason: string }
    /** Caller is not authorized by remoteAccess to invoke this MCP operation. */
    'mcp/access-denied': { readonly action: string; readonly reason: string }
  }
}

/** Confirmation that the settings document was handed to the native editor. */
export interface SettingsDocumentOpenValue {
  readonly opened: true
}

/** One log entry recorded by a live MCP server connection. */
export interface McpLogEntry {
  readonly timestamp: number
  readonly level: 'info' | 'warn' | 'error'
  readonly message: string
}

/** Live summary of one mounted MCP server. */
export interface McpServerSummary {
  readonly serverName: string
  readonly transport: 'stdio' | 'streamable-http'
  readonly status: 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'error'
  readonly toolCount: number
  readonly connectedAt?: number
  readonly lastError?: string
}

/** Summary of one MCP resource exposed by a live server. */
export interface McpResourceSummary {
  readonly uri: string
  readonly name: string
  readonly description?: string
  readonly mimeType?: string
}

/** Full live inspection payload for one MCP server. */
export interface McpServerInspection extends McpServerSummary {
  readonly tools: readonly string[]
  readonly resources: readonly McpResourceSummary[]
  readonly logs: readonly McpLogEntry[]
  readonly instructions: string
}

/** Sanitized specification of one server declared in a workspace `.mcp.json`. */
export interface McpProjectServerSpec {
  readonly serverName: string
  readonly transport: 'stdio' | 'streamable-http'
  readonly command?: string
  readonly args?: readonly string[]
  readonly url?: string
}

/** Result of inspecting or approving a workspace `.mcp.json` with SHA-256 trust. */
export interface McpProjectReloadResult {
  readonly path: string
  readonly sha256: string
  readonly trusted: boolean
  readonly servers: readonly McpProjectServerSpec[]
}
