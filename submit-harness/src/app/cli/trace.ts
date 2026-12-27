import { appendFileSync, writeFileSync } from 'node:fs'
import type { TraceEvent, TraceSink } from '../trace.ts'

/** One line of the Runner trace file. */
interface TraceLine {
  seq: number
  turn: number
  time: number
  role: 'system' | 'user' | 'context' | 'assistant' | 'tool'
  content?: string
  name?: string
  arguments?: unknown
  result?: string
  end_time?: number
}

/** Append-only JSONL recorder that scrubs the temporary credential. */
export class TraceRecorder {
  readonly sink: TraceSink
  private seq = 0
  private readonly turn = 1
  private readonly pending: Array<{ name: string; args: unknown; start: number }> = []

  constructor(readonly path: string, private readonly secret: string) {
    writeFileSync(this.path, '', 'utf8')
    this.sink = event => this.handle(event)
  }

  /** Remove every occurrence of the credential from one string. */
  scrub(text: string): string {
    if (this.secret.length === 0) return text
    return text.split(this.secret).join('<redacted>')
  }

  private scrubDeep(value: unknown): unknown {
    if (typeof value === 'string') return this.scrub(value)
    if (Array.isArray(value)) return value.map(item => this.scrubDeep(item))
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = this.scrubDeep(v)
      return out
    }
    return value
  }

  private write(line: TraceLine): void {
    appendFileSync(this.path, `${JSON.stringify(line)}\n`, 'utf8')
    this.seq += 1
  }

  /** Record the task prompt as the first user message. */
  user(content: string): void {
    this.write({ seq: this.seq, turn: this.turn, time: Date.now(), role: 'user', content: this.scrub(content) })
  }

  /** Record the final assistant answer. */
  assistant(content: string): void {
    this.write({ seq: this.seq, turn: this.turn, time: Date.now(), role: 'assistant', content: this.scrub(content) })
  }

  private handle(event: TraceEvent): void {
    switch (event.type) {
      case 'tool-start':
        this.pending.push({ name: event.tool, args: event.input ?? {}, start: Date.now() })
        return
      case 'tool-end': {
        const entry = this.pending.shift()
        const name = entry?.name ?? event.tool
        const result = event.outcome === 'completed'
          ? `completed (${Math.max(0, Math.round(event.durationMs ?? 0))} ms)`
          : 'denied'
        this.write({
          seq: this.seq,
          turn: this.turn,
          time: entry?.start ?? Date.now(),
          role: 'tool',
          name,
          arguments: this.scrubDeep(entry?.args ?? {}),
          result,
          end_time: Date.now(),
        })
        return
      }
      default:
        return
    }
  }
}
