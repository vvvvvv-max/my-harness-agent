/**
 * Ordered view of the message-producing events in an append-only session log.
 * The log remains the source of truth; this layer only validates placement and
 * supplies the model-visible message sequence.
 *
 * @module @deepseek-ai/dsh-session/surface
 */

import type { Message } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, SessionSeq } from './types.ts'
import type {
  SessionEvent,
  SessionSeqCursor,
  SurfaceEvent,
  SurfaceEventType,
  SurfaceOp,
} from './types.ts'

const SURFACE_EVENT_TYPES = new Set<SurfaceEventType>([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

/** Whether an event type can enter the model-visible transcript. */
export function isSurfaceEligibleType(type: string): type is SurfaceEventType {
  return SURFACE_EVENT_TYPES.has(type as SurfaceEventType)
}

/** Narrow one message-producing event carrying a surface marker. */
export function isSurfaceEvent(event: SessionEvent): event is SurfaceEvent {
  return isSurfaceEligibleType(event.type)
    && (event as { surfaceOp?: unknown }).surfaceOp !== undefined
}

/** Narrow an event that appended at its own log position. */
export function isAppendSurfaceEvent(
  event: SessionEvent,
): event is SurfaceEvent & { surfaceOp: 'append' } {
  return isSurfaceEvent(event) && event.surfaceOp === 'append'
}

/** Narrow an event that replaced an earlier surface range. */
export function isReplacementSurfaceEvent(
  event: SessionEvent,
): event is SurfaceEvent & { surfaceOp: Extract<SurfaceOp, { op: 'replace' }> } {
  return isSurfaceEvent(event) && event.surfaceOp !== 'append'
}

/**
 * Derive the message carried by one event, or null for log-only events and
 * empty message nodes.
 */
export function deriveEventMessage(event: SessionEvent): Message | null {
  switch (event.type) {
    case 'user/message':
      return event.data
    case 'system/message':
    case 'developer/message':
    case 'assistant/message':
      return event.data.message.content.length === 0 ? null : event.data.message
    case 'tool/result':
      return event.data.message
    default:
      return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isEventSeq(value: unknown): value is SessionSeq {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= 0
    && !Object.is(value, -0)
}

/** Validate canonical request-header and message-local event fields. */
export function validateSessionEventData(
  event: Pick<SessionEvent, 'type' | 'data'>,
  subject: string,
): void {
  const data: unknown = event.data
  if (isSurfaceEligibleType(event.type) && isRecord(data)) {
    const message = event.type === 'user/message' ? data : data['message']
    if (isRecord(message)) {
      if ((event.type === 'developer/message') !== (message['role'] === 'developer')) {
        throw new Error(`${subject} developer/message and developer role must occur together`)
      }
      if (message['role'] !== 'developer' && Array.isArray(message['content'])
        && message['content'].some((block: unknown) => isRecord(block)
          && (block['type'] === 'tool-addition' || block['type'] === 'tool-removal'))) {
        throw new Error(`${subject} tool-change blocks require developer role`)
      }
      if (event.type === 'developer/message' && Array.isArray(message['content'])) {
        let hasAdditions = false
        for (const block of message['content']) {
          if (!isRecord(block) || (block['type'] !== 'tool-addition' && block['type'] !== 'tool-removal')) continue
          if (typeof block['toolName'] !== 'string' || block['toolName'].length === 0) {
            throw new Error(`${subject} ${String(block['type'])} requires a nonempty toolName`)
          }
          if (block['type'] === 'tool-addition') {
            hasAdditions = true
            if (Object.hasOwn(block, 'tool')) throw new Error(`${subject} tool-addition must omit inline tool definitions`)
          }
        }
        if (hasAdditions ? !isEventSeq(data['headerSeq']) : Object.hasOwn(data, 'headerSeq')) {
          throw new Error(`${subject} requires headerSeq exactly when tool additions are present`)
        }
      }
    }
  }
  if (event.type === 'request/header') {
    if (!isRecord(data)) throw new Error(`${subject} data must be an object`)
    const header = data['header']
    if (!isRecord(header)) throw new Error(`${subject} header must be an object`)
    if (Object.hasOwn(header, 'system')) throw new Error(`${subject} must omit header.system; use system/message`)
    if (Array.isArray(header['tools']) && header['tools'].length === 0) {
      throw new Error(`${subject} must omit empty tools`)
    }
    const defaults = header['adapterDefaults']
    if (isRecord(defaults) && Object.keys(defaults).length === 0) {
      throw new Error(`${subject} must omit empty adapterDefaults`)
    }
  } else if (event.type === 'tool/result') {
    if (!isRecord(data)) throw new Error(`${subject} data must be an object`)
    if (data['error'] === undefined) return
    const message = data['message']
    if (!isRecord(message) || message['isError'] !== true) {
      throw new Error(`${subject} error requires message.isError === true`)
    }
  }
}

/** One replacement observed while replaying a session surface. */
export interface SurfaceFoldReplacement {
  /** Sequence of the event that replaced the earlier range. */
  seq: SessionSeq
  /** Inclusive start of the replaced range. */
  start: SessionSeq
  /** Inclusive end of the replaced range. */
  end: SessionSeq
}

/** Complete result of replaying message placement through a log. */
export interface SurfaceFoldResult {
  /** Current message-event sequences in model-visible order. */
  nodes: SessionSeq[]
  /** Replacement operations in event order. */
  replacements: SurfaceFoldReplacement[]
}

/** Readonly live view of the message-producing events. */
export interface SessionSurface {
  /** Current message-event sequences in model-visible order. */
  readonly nodes: readonly SessionSeq[]
  /** Monotonic count of positional replacements. */
  readonly replaceGeneration: number
  /** Compatibility generation for consumers that cache derived content. */
  readonly contentGeneration: number
}

/** Validate one event's surface marker and source references. */
export function validateSurfaceMetadata(event: SessionEvent): SurfaceOp | undefined {
  const raw = event as { surfaceOp?: unknown; sourceEventSeqs?: unknown }
  if (!isSurfaceEligibleType(event.type)) {
    if (raw.surfaceOp !== undefined || raw.sourceEventSeqs !== undefined) {
      throw new Error(`session event "${event.type}" is not surface-eligible and cannot carry surface metadata`)
    }
    return undefined
  }
  const op = raw.surfaceOp
  if (op === undefined) {
    throw new Error(`session event "${event.type}" is surface-eligible and requires a surfaceOp marker`)
  }
  if (op !== 'append') {
    if (!isRecord(op) || op['op'] !== 'replace'
      || !isEventSeq(op['startSeq']) || !isEventSeq(op['endSeq'])) {
      throw new Error(`session event "${event.type}" carries an invalid surfaceOp`)
    }
    if (op['startSeq'] >= event.seq || op['endSeq'] >= event.seq) {
      throw new Error(`surface replace at seq ${event.seq}: startSeq and endSeq must reference earlier events`)
    }
  }
  const sources = raw.sourceEventSeqs
  if (sources !== undefined) {
    if (!Array.isArray(sources) || sources.length === 0 || !sources.every(isEventSeq)) {
      throw new Error(`sourceEventSeqs on event at seq ${event.seq} must be a non-empty array of event sequences`)
    }
    if (new Set(sources).size !== sources.length || sources.some(seq => seq >= event.seq)) {
      throw new Error(`sourceEventSeqs on event at seq ${event.seq} must be unique earlier events`)
    }
  }
  return op as SurfaceOp
}

interface SurfaceState {
  nodes: SessionSeq[]
  replaceGeneration: number
  contentGeneration: number
}

function createState(): SurfaceState {
  return { nodes: [], replaceGeneration: 0, contentGeneration: 0 }
}

function applyEvent(state: SurfaceState, event: SessionEvent): SurfaceFoldReplacement | undefined {
  const op = validateSurfaceMetadata(event)
  if (op === undefined) return undefined
  if (op === 'append') {
    state.nodes.push(event.seq)
    return undefined
  }
  const startIdx = state.nodes.indexOf(op.startSeq)
  const endIdx = state.nodes.indexOf(op.endSeq)
  if (startIdx < 0 || endIdx < startIdx) {
    throw new Error(`surface replace at seq ${event.seq} does not reference an existing ordered range`)
  }
  state.nodes.splice(startIdx, endIdx - startIdx + 1, event.seq)
  state.replaceGeneration += 1
  state.contentGeneration += 1
  return { seq: event.seq, start: op.startSeq, end: op.endSeq }
}

/** Replay all message placement in a complete session log. */
export function foldSurface(events: readonly SessionEvent[]): SurfaceFoldResult {
  const state = createState()
  const replacements: SurfaceFoldReplacement[] = []
  for (const event of events) {
    const replacement = applyEvent(state, event)
    if (replacement !== undefined) replacements.push(replacement)
  }
  return { nodes: [...state.nodes], replacements }
}

/** Incremental surface validator over one mutable session log. */
export class SurfaceManager implements SessionSurface {
  private readonly state = createState()
  private lastProcessedSeq: SessionSeqCursor

  constructor(
    private readonly log: readonly SessionEvent[],
    private readonly baseSeq: SessionLogOffset = SessionLogOffset(0),
  ) {
    this.lastProcessedSeq = baseSeq === 0 ? -1 : SessionSeq(baseSeq - 1)
  }

  /** Validate a candidate at the next sequence without mutating committed state. */
  validateNext(event: SessionEvent): void {
    this.processDelta()
    const expected = SessionSeq(this.baseSeq + this.log.length)
    if (event.seq !== expected) {
      throw new Error(`session event seq ${event.seq} is not contiguous; expected ${expected}`)
    }
    const op = validateSurfaceMetadata(event)
    if (op !== undefined && op !== 'append') {
      if (!this.state.nodes.includes(op.startSeq) || !this.state.nodes.includes(op.endSeq)) {
        throw new Error(`surface replace at seq ${event.seq} does not reference current surface nodes`)
      }
    }
  }

  get nodes(): readonly SessionSeq[] {
    this.processDelta()
    return this.state.nodes
  }

  get replaceGeneration(): number {
    this.processDelta()
    return this.state.replaceGeneration
  }

  get contentGeneration(): number {
    this.processDelta()
    return this.state.contentGeneration
  }

  /** Derive one event's model-visible message. */
  deriveEventMessage(event: SessionEvent): Message | null {
    return deriveEventMessage(event)
  }

  private processDelta(): void {
    const tailSeq = this.baseSeq + this.log.length - 1
    for (let seq = this.lastProcessedSeq + 1; seq <= tailSeq; seq++) {
      const event = this.log[seq - this.baseSeq]
      if (event !== undefined) applyEvent(this.state, event)
      this.lastProcessedSeq = SessionSeq(seq)
    }
  }
}
