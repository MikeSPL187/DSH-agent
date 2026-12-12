import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { quiesceConnectionDisposal } from '../src/reconnect-quiesce.ts'

describe('mcp-client disposal quiescence', () => {
  it('awaits reconnectChain, closes any trailing generation, and clears disposers only after quiescence', async () => {
    const events: string[] = []
    let closeClientCalls = 0
    let disposed = false
    let cleared = false

    const reconnectGate: PromiseWithResolvers<void> = Promise.withResolvers()
    const settlingGate: PromiseWithResolvers<void> = Promise.withResolvers()
    const syncGate: PromiseWithResolvers<void> = Promise.withResolvers()

    let currentClose: (() => Promise<boolean>) | undefined = async () => {
      closeClientCalls++
      events.push('close-initial')
      return true
    }

    const reconnectChain = (async () => {
      await reconnectGate.promise
      events.push('reconnect-chain-settled')
      currentClose = async () => {
        closeClientCalls++
        events.push('close-trailing')
        return true
      }
    })()

    const settling = (async () => {
      await settlingGate.promise
      events.push('settling-settled')
    })()

    const syncChain = (async () => {
      await syncGate.promise
      events.push('sync-settled')
    })()

    disposed = true
    const disposalPromise = quiesceConnectionDisposal({
      takeCloseClient: () => {
        const fn = currentClose
        currentClose = undefined
        return fn
      },
      onIncompleteClose: () => {
        events.push('incomplete-close')
      },
      awaitReconnectChain: () => reconnectChain,
      awaitSettling: () => settling,
      awaitSyncChain: () => syncChain,
      clearDisposers: () => {
        cleared = true
        events.push('clear-disposers')
      },
    })

    await new Promise(resolve => setTimeout(resolve, 15))
    assert.equal(disposed, true)
    assert.equal(cleared, false, 'dispose must not clear disposers before reconnectChain finishes')

    reconnectGate.resolve()
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.equal(cleared, false, 'dispose must wait for settling and syncChain after reconnectChain')

    settlingGate.resolve()
    syncGate.resolve()
    await disposalPromise

    assert.equal(cleared, true)
    assert.equal(closeClientCalls, 2)
    assert.deepEqual(events, [
      'close-initial',
      'reconnect-chain-settled',
      'close-trailing',
      'settling-settled',
      'sync-settled',
      'clear-disposers',
    ])
  })
})
