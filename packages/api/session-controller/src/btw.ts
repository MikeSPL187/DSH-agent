/**
 * Ephemeral cache-preserving request builder and resilient stream driver for `session/btw`.
 *
 * Guarantees:
 * - Preserves the session's exact `system/message` and conversation prefix for KV-cache reuse
 *   without mutating any original message object.
 * - Enforces strict user/assistant role alternation (never emits consecutive `user` or
 *   consecutive `assistant` messages, and bridges unresolved tail tool calls or trailing
 *   user/tool turns without altering the prefix).
 * - Wraps stream opening, iteration, and frame emission in `try/catch/finally` with
 *   iterator cleanup and structured `{ type: 'error', message }` delivery.
 *
 * @module @deepseek-ai/dsh-api-session-controller/src/btw.ts
 */

import { randomUUID } from 'node:crypto'
import type {
  AssistantMessage,
  Message,
  MessageId,
  ReasoningEffortId,
  RequestMessage,
  ToolCallBlock,
  ToolResultMessage,
  UserMessage,
} from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionBtwFrame } from './types.ts'

/** Fallback system instruction used only when the Session has no `system/message` yet. */
export const BTW_FALLBACK_SYSTEM_PROMPT =
  'Answer this brief ephemeral side-question directly and concisely using the conversation context. Do not call or request any tools.'

/** Hard maximum length for a `session/btw` ephemeral prompt (32 KiB / characters). */
export const MAX_BTW_PROMPT_CHARS = 32_768

const BTW_QUESTION_PREAMBLE =
  '[Ephemeral side-question — answer directly and concisely using the conversation context. Do not call or request any tools.]'

/**
 * Validate and trim an ephemeral `session/btw` prompt against empty and oversized inputs.
 * Checks raw length before trimming so whitespace-padded bombs are rejected in O(1).
 * @param rawPrompt - Unvalidated caller prompt string.
 * @returns Trimmed non-empty prompt within {@link MAX_BTW_PROMPT_CHARS}.
 */
export function normalizeBtwPrompt(rawPrompt: string): string {
  if (rawPrompt.length > MAX_BTW_PROMPT_CHARS || Buffer.byteLength(rawPrompt, 'utf8') > MAX_BTW_PROMPT_CHARS * 4) {
    throw new RangeError(`btw prompt must be at most ${MAX_BTW_PROMPT_CHARS} characters`)
  }
  const trimmed = rawPrompt.trim()
  if (trimmed.length === 0) {
    throw new RangeError('btw prompt must not be empty')
  }
  return trimmed
}

/** Default model route when the Session has not recorded a `request/header` yet. */
export interface BtwRouteSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: ReasoningEffortId
}

/** Inputs to assemble a KV-cache-preserving `session/btw` model request. */
export interface BuildBtwRequestInput {
  readonly events: readonly SessionEvent[]
  readonly surfaceMessages?: readonly Message[]
  readonly defaultRoute: BtwRouteSelection
  readonly question: string
  readonly maxTokens?: number
}

/** Assembled LLM request options for `session/btw`. */
export interface BuiltBtwRequest {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: ReasoningEffortId
  readonly system?: string
  readonly messages: RequestMessage[]
  readonly tools: []
  readonly maxTokens: number
}

/** Minimal stream chunk union consumed by {@link streamBtwFrames}. */
export type BtwLlmChunk =
  | { readonly type: 'text-delta'; readonly text: string }
  | { readonly type: 'reasoning-delta'; readonly text: string }
  | { readonly type: 'usage'; readonly usage: { readonly inputTokens?: number; readonly outputTokens?: number } }
  | {
    readonly type: 'finish'
    readonly reason:
      | { readonly kind: 'error'; readonly failure: { readonly message: string } }
      | { readonly kind: string }
  }
  | { readonly type: string }

/**
 * Derive active surface messages from cold session events without mutating any
 * event or message object, honoring surface replacement operations.
 * @param events - Ordered Session events.
 * @returns Active model-visible messages in surface order.
 */
export function deriveBtwSurfaceMessages(events: readonly SessionEvent[]): Message[] {
  const bySeq = new Map<SessionSeq, SessionEvent>()
  const nodes: SessionSeq[] = []
  for (const event of events) {
    bySeq.set(event.seq, event)
    if (
      event.type !== 'system/message'
      && event.type !== 'developer/message'
      && event.type !== 'user/message'
      && event.type !== 'assistant/message'
      && event.type !== 'tool/result'
    ) {
      continue
    }
    const raw = event as { readonly surfaceOp?: 'append' | { readonly op: 'replace'; readonly startSeq: SessionSeq; readonly endSeq: SessionSeq } }
    if (raw.surfaceOp !== undefined && raw.surfaceOp !== 'append' && raw.surfaceOp.op === 'replace') {
      const { startSeq, endSeq } = raw.surfaceOp
      const startIdx = nodes.indexOf(startSeq)
      const endIdx = nodes.indexOf(endSeq)
      if (startIdx >= 0 && endIdx >= startIdx) {
        nodes.splice(startIdx, endIdx - startIdx + 1, event.seq)
        continue
      }
    }
    nodes.push(event.seq)
  }

  const messages: Message[] = []
  for (const seq of nodes) {
    const event = bySeq.get(seq)
    if (event === undefined) continue
    switch (event.type) {
      case 'user/message':
        messages.push(event.data)
        break
      case 'system/message':
      case 'developer/message':
      case 'assistant/message':
        if (event.data.message.content.length > 0) {
          messages.push(event.data.message)
        }
        break
      case 'tool/result':
        messages.push(event.data.message)
        break
      default:
        break
    }
  }
  return messages
}

function makeAssistantBridge(provider: string, model: string, text: string): AssistantMessage {
  return {
    id: randomUUID() as MessageId,
    role: 'assistant',
    content: [{ type: 'text', text }],
    source: { kind: 'model', provider, model },
  }
}

function makePendingToolResult(call: ToolCallBlock): ToolResultMessage {
  return {
    id: randomUUID() as MessageId,
    role: 'tool',
    source: { kind: 'tool', callId: call.id },
    toolCallId: call.id,
    content: [{ type: 'text', text: '(tool execution in progress)' }],
    isError: false,
  }
}

function mergeSameRole(
  prev: UserMessage | AssistantMessage,
  next: UserMessage | AssistantMessage,
): UserMessage | AssistantMessage {
  if (prev.role === 'user' && next.role === 'user') {
    const merged: UserMessage = {
      ...prev,
      content: [...prev.content, ...next.content],
    }
    return merged
  }
  const merged: AssistantMessage = {
    ...(prev as AssistantMessage),
    content: [...prev.content, ...next.content],
  }
  return merged
}

/**
 * Format the ephemeral side-question text carried in the appended `user` turn.
 * @param question - Trimmed user side-question.
 * @returns Framed side-question prompt text.
 */
export function formatBtwQuestion(question: string): string {
  return `${BTW_QUESTION_PREAMBLE}\n\n${question}`
}

/**
 * Assemble a KV-cache-preserving, role-alternating LLM request for `session/btw`.
 *
 * - Keeps the session's leading `system/message` intact (`system` option omitted when present).
 * - Never mutates any input event or message object.
 * - Merges adjacent identical `user`/`assistant` roles inside historical prefix using fresh copies.
 * - Appends synthetic bridge message(s) after a trailing `user`, `tool`, or unresolved tool-call
 *   turn so the original prefix remains byte-identical while guaranteeing strict role alternation.
 *
 * @param input - Session events/messages, default model route, and ephemeral question.
 * @returns Request payload ready for `ctx.llm.stream(...)`.
 */
export function buildBtwRequest(input: BuildBtwRequestInput): BuiltBtwRequest {
  if (input.question.length > MAX_BTW_PROMPT_CHARS) {
    throw new RangeError(`btw prompt must be at most ${MAX_BTW_PROMPT_CHARS} characters`)
  }
  let provider = input.defaultRoute.provider
  let model = input.defaultRoute.model
  let reasoningEffort = input.defaultRoute.reasoningEffort

  for (const event of input.events) {
    if (event.type === 'request/header') {
      provider = event.data.header.config.provider
      model = event.data.header.config.model
      reasoningEffort = event.data.header.config.reasoningEffort
    }
  }

  const prefix = input.surfaceMessages ?? deriveBtwSurfaceMessages(input.events)
  let hasSystemMessage = false
  const messages: RequestMessage[] = []

  for (const msg of prefix) {
    if (msg.role === 'system') {
      if (msg.content.length > 0) hasSystemMessage = true
      messages.push(msg)
      continue
    }
    if (msg.role === 'developer' || msg.role === 'tool') {
      messages.push(msg)
      continue
    }
    const prev = messages.at(-1)
    if (prev !== undefined && (prev.role === 'user' || prev.role === 'assistant') && prev.role === msg.role) {
      messages[messages.length - 1] = mergeSameRole(
        prev as UserMessage | AssistantMessage,
        msg,
      )
      continue
    }
    messages.push(msg)
  }

  // If the prefix ends on an assistant turn with unanswered tool calls, append
  // synthetic tool results without mutating the original assistant message.
  const lastBeforeTail = messages.at(-1)
  if (lastBeforeTail !== undefined && lastBeforeTail.role === 'assistant') {
    const unresolvedCalls = lastBeforeTail.content.filter(
      (block): block is ToolCallBlock => block.type === 'tool-call',
    )
    for (const call of unresolvedCalls) {
      messages.push(makePendingToolResult(call))
    }
  }

  // Never append a `user` turn directly after `user` or `tool` (and never mutate
  // the last prefix message, which would invalidate KV-cache reuse).
  const tail = messages.at(-1)
  if (tail !== undefined && (tail.role === 'user' || tail.role === 'tool')) {
    messages.push(makeAssistantBridge(provider, model, 'Understood.'))
  }

  messages.push({
    role: 'user',
    content: [{ type: 'text', text: formatBtwQuestion(input.question) }],
  })

  const maxTokens = input.maxTokens !== undefined && input.maxTokens > 0
    ? Math.min(input.maxTokens, 4096)
    : 1024

  return {
    provider,
    model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(hasSystemMessage ? {} : { system: BTW_FALLBACK_SYSTEM_PROMPT }),
    messages,
    tools: [],
    maxTokens,
  }
}

function formatBtwError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message
  return String(error)
}

/**
 * Consume an LLM stream safely and translate chunks into `SessionBtwFrame`s.
 * Wraps stream creation, reads, and yields in `try/catch/finally` so errors
 * produce a terminal `{ type: 'error', message }` frame and underlying iterators
 * are always closed.
 * @param openStream - Factory returning the provider stream iterable.
 * @param signal - Cancellation signal for the RPC stream.
 * @returns Stream of `SessionBtwFrame` values terminating in `done` or `error`.
 */
export async function* streamBtwFrames(
  openStream: () => AsyncIterable<BtwLlmChunk>,
  signal: AbortSignal,
): AsyncIterable<SessionBtwFrame> {
  let iterator: AsyncIterator<BtwLlmChunk> | undefined
  let inputTokens: number | undefined
  let outputTokens: number | undefined
  let terminated = false

  try {
    if (signal.aborted) {
      terminated = true
      yield { type: 'error', message: 'btw request cancelled' }
      return
    }
    const stream = openStream()
    iterator = stream[Symbol.asyncIterator]()
    while (true) {
      if (signal.aborted) {
        terminated = true
        yield { type: 'error', message: 'btw request cancelled' }
        return
      }
      const step = await iterator.next()
      if (step.done === true) break
      const chunk = step.value
      if (chunk.type === 'text-delta' && 'text' in chunk && typeof chunk.text === 'string' && chunk.text.length > 0) {
        yield { type: 'delta', text: chunk.text }
      } else if (chunk.type === 'reasoning-delta' && 'text' in chunk && typeof chunk.text === 'string' && chunk.text.length > 0) {
        yield { type: 'reasoning', text: chunk.text }
      } else if (chunk.type === 'usage' && 'usage' in chunk && typeof chunk.usage === 'object' && chunk.usage !== null) {
        const usage = chunk.usage as { readonly inputTokens?: number; readonly outputTokens?: number }
        inputTokens = usage.inputTokens
        outputTokens = usage.outputTokens
      } else if (chunk.type === 'finish' && 'reason' in chunk && typeof chunk.reason === 'object' && chunk.reason !== null) {
        const reason = chunk.reason as { readonly kind: string; readonly failure?: { readonly message: string } }
        terminated = true
        if (reason.kind === 'error') {
          yield { type: 'error', message: reason.failure?.message ?? 'model stream failed' }
          return
        }
        yield {
          type: 'done',
          ...(inputTokens === undefined ? {} : { inputTokens }),
          ...(outputTokens === undefined ? {} : { outputTokens }),
        }
        return
      }
    }
    if (!terminated) {
      terminated = true
      if (signal.aborted) {
        yield { type: 'error', message: 'btw request cancelled' }
      } else {
        yield {
          type: 'done',
          ...(inputTokens === undefined ? {} : { inputTokens }),
          ...(outputTokens === undefined ? {} : { outputTokens }),
        }
      }
    }
  } catch (error: unknown) {
    if (!terminated) {
      terminated = true
      yield {
        type: 'error',
        message: signal.aborted ? 'btw request cancelled' : formatBtwError(error),
      }
    }
  } finally {
    if (iterator !== undefined && typeof iterator.return === 'function') {
      try {
        await iterator.return()
      } catch {
        // Never allow iterator teardown errors to mask stream results or errors.
      }
    }
  }
}
