/**
 * MCP manager compatibility service. Server lifecycle, probing, and connection
 * supervision are intentionally absent; management surfaces receive empty
 * lists and explicit unsupported errors for active operations.
 * @module @deepseek-ai/dsh-mcp-manager
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import z from '@deepseek-ai/schemastery'
import { ReconnectSchema } from '@deepseek-ai/dsh-mcp-client'
import type { McpProbeOptions, McpProbeResult, ReconnectConfig } from '@deepseek-ai/dsh-mcp-client'
import type { McpManagedServerView } from './types.ts'

export type { McpManagedServerStatus, McpManagedServerView } from './types.ts'

/** One managed server entry retained for settings compatibility. */
export interface McpManagedServerEntry {
  transport: 'stdio' | 'streamable-http'
  command: string
  args: string[]
  env: Record<string, string>
  cwd: string
  url: string
  headers: Record<string, string>
  enabled: boolean
  toolCallTimeoutMs?: number
  startupTimeoutMs: number
  closeTimeoutMs?: number
  reconnect: ReconnectConfig
}
/** Manager configuration with live server entries. */
export interface Config {
  servers: Volatile<Record<string, McpManagedServerEntry>>
}

type EntryInput = Omit<McpManagedServerEntry, 'command' | 'url' | 'args' | 'env' | 'cwd' | 'headers' | 'enabled' | 'reconnect' | 'startupTimeoutMs'>
  & Partial<Pick<McpManagedServerEntry, 'command' | 'url' | 'args' | 'env' | 'cwd' | 'headers' | 'enabled' | 'reconnect' | 'startupTimeoutMs'>>

interface ConfigInput {
  servers?: Record<string, EntryInput>
}

/** One server contributed by a plugin. */
export type McpServerRegistration = Omit<EntryInput, 'enabled'>

const ServerEntrySchema = z.object({
  transport: z.union(['stdio', 'streamable-http']).required(),
  command: z.string().default(''),
  args: z.array(String).default([]),
  env: z.dict(String).default({}),
  cwd: z.string().default(''),
  url: z.string().default(''),
  headers: z.dict(String).default({}),
  enabled: z.boolean().default(true),
  toolCallTimeoutMs: z.number(),
  startupTimeoutMs: z.number().min(1).default(30_000),
  closeTimeoutMs: z.number().min(1),
  reconnect: ReconnectSchema,
}) as z<EntryInput, McpManagedServerEntry>

/** MCP manager placeholder service. */
export default class McpServerManager extends TypertRemoteService {
  static Config = z.object({
    servers: z.dict(ServerEntrySchema).default({}).volatile(),
  }) as z<ConfigInput, Config>

  static inject: string[] = []

  constructor(ctx: Context, public config: Config) {
    super(ctx, 'mcpManager')
  }

  /**
   * List configured server names as disabled entries.
   * @returns configured server views.
   */
  list(): McpManagedServerView[] {
    return Object.keys(this.config.servers.get()).map(name => ({
      name,
      configured: true,
      status: { state: 'disabled' },
    }))
  }

  /**
   * Accept a plugin registration without mounting an MCP connection.
   * @param _name - server namespace.
   * @param _entry - server registration.
   * @returns an idempotent disposer.
   */
  register(_name: string, _entry: McpServerRegistration): () => void {
    return () => {}
  }

  /**
   * Stream the current (empty) server list once.
   * @param signal - subscription lifetime.
   * @returns one server-list snapshot.
   */
  @Remote({ mode: 'stream' })
  async* watch(signal: AbortSignal): AsyncIterable<McpManagedServerView[]> {
    if (!signal.aborted) yield this.list()
  }

  /**
   * Reject restart because no managed instances exist.
   * @param _name - server namespace.
   */
  @Remote
  async restart(_name: string): Promise<void> {
    throw new Error('mcp-manager: server lifecycle is disabled in the crawler-focused harness')
  }

  /**
   * Reject probing through a client instance.
   * @param _name - server namespace.
   * @param _signal - cancellation.
   * @returns never.
   */
  @Remote('probe')
  probeFromClient(_name: string, _signal: AbortSignal): Promise<McpProbeResult> {
    return Promise.reject(new Error('mcp-manager: server probing is disabled in the crawler-focused harness'))
  }

  /**
   * Reject probing because no transport exists.
   * @param _name - server namespace.
   * @param _options - probe options.
   * @returns never.
   */
  async probe(_name: string, _options?: McpProbeOptions): Promise<McpProbeResult> {
    throw new Error('mcp-manager: server probing is disabled in the crawler-focused harness')
  }
}
