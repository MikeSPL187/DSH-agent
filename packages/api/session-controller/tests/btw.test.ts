import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Message, MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import { buildBtwRequest, MAX_BTW_PROMPT_CHARS, normalizeBtwPrompt, streamBtwFrames, type BtwLlmChunk } from '../src/btw.ts'

const DEFAULT_ROUTE = { provider: 'deepseek', model: 'deepseek-chat' } as const

function freezeDeep<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) {
      freezeDeep(child)
    }
  }
  return value
}

describe('session/btw KV-cache preservation, role alternation, and resilient streaming', () => {
  it('preserves system/message and original prefix byte-for-byte without mutating frozen messages', () => {
    const sysMsg: Message = freezeDeep({
      id: 'm-sys' as MessageId,
      role: 'system',
      source: { kind: 'system-prompt' },
      content: [{ type: 'text', text: 'Original system prompt for KV cache' }],
    })
    const u1: Message = freezeDeep({
      id: 'm-u1' as MessageId,
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'First question' }],
    })
    const a1: Message = freezeDeep({
      id: 'm-a1' as MessageId,
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-reasoner' },
      content: [{ type: 'text', text: 'First answer' }],
    })

    const built = buildBtwRequest({
      events: [
        {
          seq: 0 as SessionSeq,
          time: 1,
          type: 'request/header',
          data: { reason: 'initial', header: { config: { provider: 'deepseek', model: 'deepseek-reasoner' } } },
        } as SessionEvent,
      ],
      surfaceMessages: [sysMsg, u1, a1],
      defaultRoute: DEFAULT_ROUTE,
      question: 'Quick side question?',
    })

    assert.equal(built.provider, 'deepseek')
    assert.equal(built.model, 'deepseek-reasoner')
    assert.equal(built.system, undefined, 'must not override existing system/message to preserve KV cache')
    assert.deepEqual(built.tools, [])
    assert.equal(built.messages.length, 4)
    assert.strictEqual(built.messages[0], sysMsg)
    assert.strictEqual(built.messages[1], u1)
    assert.strictEqual(built.messages[2], a1)
    assert.equal(built.messages[3]?.role, 'user')
  })

  it('fixes role alternation without mutating prefix when ending on user, consecutive users, or pending tool calls', () => {
    const u1: Message = freezeDeep({
      id: 'm-u1' as MessageId,
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'User msg 1' }],
    })
    const u2: Message = freezeDeep({
      id: 'm-u2' as MessageId,
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Injected context' }],
    })

    const builtEndingOnUser = buildBtwRequest({
      events: [],
      surfaceMessages: [u1, u2],
      defaultRoute: DEFAULT_ROUTE,
      question: 'Side question while turn is open',
    })

    // Merged u1+u2 (fresh copy, originals untouched) -> synthetic assistant bridge -> btw user
    assert.deepEqual(
      builtEndingOnUser.messages.map(m => m.role),
      ['user', 'assistant', 'user'],
    )
    assert.equal(u1.content.length, 1, 'original u1 must not be mutated')
    assert.equal(u2.content.length, 1, 'original u2 must not be mutated')
    assert.equal(builtEndingOnUser.messages[0]?.content.length, 2)
    assert.equal(typeof builtEndingOnUser.system, 'string', 'fallback system prompt used only when no system/message exists')

    const assistantWithPendingTool: Message = freezeDeep({
      id: 'm-a-tool' as MessageId,
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      content: [{ type: 'tool-call', id: 'tc-1' as ToolCallId, name: 'bash', arguments: '{}' }],
    })
    const builtPendingTool = buildBtwRequest({
      events: [],
      surfaceMessages: [u1, assistantWithPendingTool],
      defaultRoute: DEFAULT_ROUTE,
      question: 'What is running?',
    })
    assert.deepEqual(
      builtPendingTool.messages.map(m => m.role),
      ['user', 'assistant', 'tool', 'assistant', 'user'],
    )
    assert.strictEqual(builtPendingTool.messages[1], assistantWithPendingTool)
  })

  it('wraps stream reads in try/catch, cleans up iterators, and delivers error frames on failure or abort', async () => {
    let closedOnThrow = false
    const throwingStream = (): AsyncIterable<BtwLlmChunk> => ({
      [Symbol.asyncIterator]() {
        let step = 0
        return {
          async next() {
            if (step === 0) {
              step++
              return { done: false, value: { type: 'text-delta', text: 'partial ' } }
            }
            throw new Error('upstream socket reset')
          },
          async return() {
            closedOnThrow = true
            return { done: true, value: undefined }
          },
        }
      },
    })

    const controller = new AbortController()
    const errorFrames = []
    for await (const frame of streamBtwFrames(throwingStream, controller.signal)) {
      errorFrames.push(frame)
    }
    assert.equal(closedOnThrow, true)
    assert.deepEqual(errorFrames, [
      { type: 'delta', text: 'partial ' },
      { type: 'error', message: 'upstream socket reset' },
    ])

    let closedOnAbort = false
    const abortController = new AbortController()
    const abortingStream = (): AsyncIterable<BtwLlmChunk> => ({
      [Symbol.asyncIterator]() {
        return {
          async next() {
            abortController.abort()
            return { done: false, value: { type: 'text-delta', text: 'ignored' } }
          },
          async return() {
            closedOnAbort = true
            return { done: true, value: undefined }
          },
        }
      },
    })
    const abortFrames = []
    for await (const frame of streamBtwFrames(abortingStream, abortController.signal)) {
      abortFrames.push(frame)
    }
    assert.equal(closedOnAbort, true)
    assert.deepEqual(abortFrames, [
      { type: 'delta', text: 'ignored' },
      { type: 'error', message: 'btw request cancelled' },
    ])
  })

  it('enforces the 32,768 character prompt limit before trimming and in buildBtwRequest', () => {
    const exactMax = 'a'.repeat(MAX_BTW_PROMPT_CHARS)
    assert.equal(normalizeBtwPrompt(exactMax).length, MAX_BTW_PROMPT_CHARS)
    assert.equal(normalizeBtwPrompt('  hello  '), 'hello')

    assert.throws(() => normalizeBtwPrompt('   '), /must not be empty/)
    assert.throws(() => normalizeBtwPrompt('a'.repeat(MAX_BTW_PROMPT_CHARS + 1)), /at most 32768/)
    assert.throws(() => normalizeBtwPrompt(' '.repeat(MAX_BTW_PROMPT_CHARS + 1)), /at most 32768/)

    assert.throws(
      () => buildBtwRequest({
        events: [],
        surfaceMessages: [],
        defaultRoute: DEFAULT_ROUTE,
        question: 'x'.repeat(MAX_BTW_PROMPT_CHARS + 1),
      }),
      /at most 32768/,
    )
  })
})
