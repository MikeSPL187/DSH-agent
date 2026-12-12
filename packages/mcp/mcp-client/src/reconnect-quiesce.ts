/**
 * Disposal quiescence helper for supervised MCP server connections.
 *
 * Ensures an in-flight or queued `reconnectNow()` call (`reconnectChain`), the
 * active connection attempt (`settling`), and queued tool syncs (`syncChain`)
 * all finish before tool disposers are cleared.
 *
 * @module
 */

/** Callbacks owned by one connection supervisor instance during teardown. */
export interface ConnectionQuiesceTarget {
  /** Snapshot and clear the active generation's close callback, if any. */
  readonly takeCloseClient: () => (() => Promise<boolean>) | undefined
  /** Report an unconfirmed transport close during disposal. */
  readonly onIncompleteClose: () => void
  /** Await the serialized manual reconnect queue (`reconnectChain`). */
  readonly awaitReconnectChain: () => Promise<void>
  /** Await the latest connection attempt (`settling`). */
  readonly awaitSettling: () => Promise<void>
  /** Await the serialized tool synchronization queue (`syncChain`). */
  readonly awaitSyncChain: () => Promise<void>
  /** Unregister all remaining tools owned by this connection. */
  readonly clearDisposers: () => void
}

/**
 * Quiesce an active MCP connection during disposal without leaving a trailing
 * `reconnectNow()` racing past `dispose()` return.
 */
export async function quiesceConnectionDisposal(target: ConnectionQuiesceTarget): Promise<void> {
  const initialClose = target.takeCloseClient()
  if (initialClose !== undefined && !await initialClose()) {
    target.onIncompleteClose()
  }
  await target.awaitReconnectChain()
  const trailingClose = target.takeCloseClient()
  if (trailingClose !== undefined && !await trailingClose()) {
    target.onIncompleteClose()
  }
  await target.awaitSettling()
  await target.awaitSyncChain()
  target.clearDisposers()
}
