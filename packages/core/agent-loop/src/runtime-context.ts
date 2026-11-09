/**
 * Append-only system prompt and runtime-context admission for the loop.
 * @module @deepseek-ai/dsh-agent-loop/runtime-context
 */

import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed, ContextSnapshotSection, Message } from '@deepseek-ai/dsh-llm'
import type { Session, SystemMessage, UserMessage } from '@deepseek-ai/dsh-session'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'runtime-context': { kind: 'runtime-context' } & ContextFormed
  }
}

const SOURCE = 'runtime-context'
const CLEARED = 'Current runtime context: none. Earlier runtime-context snapshots no longer apply.'

function textOf(message: Message): string | undefined {
  const [block] = message.content
  return message.content.length === 1 && block?.type === 'text' ? block.text : undefined
}

/**
 * Tracks the last admitted prompt and runtime snapshot so repeated steps do not
 * append identical messages. It never replaces or rewrites committed history.
 */
export class LoopContextProjection {
  private lastSystem: string | undefined
  private lastRuntime: string | undefined

  constructor(session: Session) {
    for (const event of session.snapshotEvents()) {
      if (event.type === 'system/message') {
        this.lastSystem = event.data.message.content.length === 0 ? '' : textOf(event.data.message)
      } else if (event.type === 'user/message' && event.data.source.kind === SOURCE) {
        this.lastRuntime = textOf(event.data)
      }
    }
  }

  /** Return the next system message to append, or undefined when unchanged. */
  systemPrompt(rendered: string): SystemMessage | undefined {
    if (this.lastSystem === rendered) return undefined
    this.lastSystem = rendered
    return createSystemMessage(rendered)
  }

  /** Return the next runtime-context message to append, or undefined when unchanged. */
  runtimeContext(
    current: string,
    sections: readonly ContextSnapshotSection[],
  ): UserMessage | undefined {
    if (this.lastRuntime === undefined && current.length === 0) return undefined
    if (this.lastRuntime === current) return undefined
    this.lastRuntime = current
    const text = current.length === 0 ? CLEARED : current
    return createUserMessage({
      content: [{ type: 'text', text }],
      source: sections.length === 0
        ? { kind: SOURCE }
        : { kind: SOURCE, form: 'snapshot', sections },
    })
  }
}
