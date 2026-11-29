/**
 * Lightweight MCP tool-definition adapter retained for packages that build
 * tool declarations without a live MCP client.
 * @module @deepseek-ai/dsh-mcp-client/tools
 */

import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

/** Canonical MCP result value. */
export type McpResult<Structured extends JsonValue = JsonValue> = {
  content: JsonValue[]
  structuredContent?: Structured
}

/** One upstream MCP tool and its raw-result callback. */
export interface McpToolDefinitionOptions {
  name: string
  rawName: string
  description: string
  inputSchema: Record<string, unknown>
  outputSchema?: unknown
  taskRequired?: boolean
  call(args: Record<string, unknown>, execution: ToolExecution): Promise<unknown>
}

/** Derive the model-facing tool name for one server/tool pair. */
export function publicToolName(serverName: string, rawName: string): string {
  const joined = `mcp__${serverName}__${rawName}`
  const normalized = joined.replace(/[^A-Za-z0-9_-]/g, '_')
  if (normalized === joined && normalized.length <= 64) return normalized
  const hash = createHash('sha256').update(`${serverName}\0${rawName}`).digest('hex').slice(0, 12)
  return `${normalized.slice(0, 51)}_${hash}`
}

/**
 * Build a tool definition that forwards calls to a caller-owned MCP callback.
 * @param _ctx - plugin context; attachments are intentionally not handled here.
 * @param options - upstream tool metadata and callback.
 * @returns an unregistered tool definition.
 */
export function createMcpToolDefinition(_ctx: Context, options: McpToolDefinitionOptions): ToolDefinition {
  return {
    name: options.name,
    description: options.description,
    parameters: options.inputSchema,
    output: {
      schema: { type: 'object' },
      render(_args: unknown, value: JsonValue) {
        return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }]
      },
    },
    async execute(args: unknown, execution: ToolExecution): Promise<unknown> {
      if (options.taskRequired === true) {
        throw new Error(`Tool "${options.rawName}" requires task-based execution, which this bridge does not support`)
      }
      const record = typeof args === 'object' && args !== null && !Array.isArray(args)
        ? args as Record<string, unknown>
        : {}
      return options.call(record, execution)
    },
  }
}
