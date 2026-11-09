/**
 * MCP client compatibility shell. This build keeps configuration and plugin
 * loading, but does not open transports or register external tools.
 * @module @deepseek-ai/dsh-mcp-client
 */

import type { Context, Fiber } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { McpCloseResult, McpConnectionStatus, McpProbeResult } from './types.ts'
import { createMcpToolDefinition } from './tools.ts'

export { createMcpToolDefinition } from './tools.ts'
export type { McpResult, McpToolDefinitionOptions } from './tools.ts'
export type * from './types.ts'

/** Cordis plugin name. */
export const name = 'mcp-client'

/** No services are required by the disabled client. */
export const inject: string[] = []

/** Valid server namespace pattern retained for config compatibility. */
export const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/

/** Maximum delay accepted by Node timers. */
const MAX_TIMER_DELAY_MS = 2_147_483_647

/** Automatic reconnect policy retained as configuration metadata. */
export interface ReconnectConfig {
  enabled?: boolean
  initialDelayMs?: number
  maxDelayMs?: number
  maxAttempts?: number
}

/** Fully resolved reconnect policy retained for consumers that inspect it. */
export type ResolvedReconnectPolicy = Readonly<Required<ReconnectConfig>>

/** Defaults used by the resolver. */
export const RECONNECT_DEFAULTS: Required<ReconnectConfig> = Object.freeze({
  enabled: true,
  initialDelayMs: 500,
  maxDelayMs: 30_000,
  maxAttempts: 10,
})

/** Read-and-observe status handle retained at the package boundary. */
export interface McpConnectionStatusHandle {
  current(): McpConnectionStatus
  closure(): McpCloseResult
  onChange(callback: (status: McpConnectionStatus) => void | Promise<void>): () => void
}

/** Options accepted by the disabled one-shot probe. */
export interface McpProbeOptions {
  timeoutMs?: number
  maxPages?: number
  maxToolNames?: number
  signal?: AbortSignal
}

/**
 * Resolve defaults and validate a reconnect policy.
 * @param config - optional reconnect configuration.
 * @param path - diagnostic prefix.
 * @returns the frozen resolved policy.
 */
export function resolveReconnectPolicy(config: ReconnectConfig | undefined, path: string): ResolvedReconnectPolicy {
  const policy = { ...RECONNECT_DEFAULTS, ...config }
  if (!Number.isFinite(policy.initialDelayMs) || policy.initialDelayMs <= 0 || policy.initialDelayMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`${path}.initialDelayMs must be a positive timer delay`)
  }
  if (!Number.isFinite(policy.maxDelayMs) || policy.maxDelayMs <= 0 || policy.maxDelayMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`${path}.maxDelayMs must be a positive timer delay`)
  }
  if (policy.initialDelayMs > policy.maxDelayMs) {
    throw new Error(`${path}.initialDelayMs must be less than or equal to maxDelayMs`)
  }
  if (!Number.isInteger(policy.maxAttempts) || policy.maxAttempts < 1) {
    throw new Error(`${path}.maxAttempts must be a positive integer`)
  }
  return Object.freeze(policy)
}

/** Config for a stdio MCP server. */
export interface StdioConfig {
  transport: 'stdio'
  serverName: string
  command: string
  args: string[]
  env: Record<string, string>
  cwd: string
  toolCallTimeoutMs: number
  startupTimeoutMs?: number
  closeTimeoutMs: number
  expandTemplates: boolean
  failOnStartupError: boolean
  maxInstructionBytes?: number
  reconnect?: ReconnectConfig
}

/** Config for a Streamable HTTP MCP server. */
export interface StreamableHttpConfig {
  transport: 'streamable-http'
  serverName: string
  url: string
  headers: Record<string, string>
  toolCallTimeoutMs: number
  startupTimeoutMs?: number
  closeTimeoutMs: number
  expandTemplates: boolean
  failOnStartupError: boolean
  maxInstructionBytes?: number
  reconnect?: ReconnectConfig
}

/** Configuration for one MCP server. */
export type Config = StdioConfig | StreamableHttpConfig

type StdioConfigInput = Omit<StdioConfig, 'args' | 'env' | 'cwd' | 'toolCallTimeoutMs' | 'startupTimeoutMs' | 'failOnStartupError' | 'closeTimeoutMs' | 'expandTemplates'>
  & Partial<Pick<StdioConfig, 'args' | 'env' | 'cwd' | 'toolCallTimeoutMs' | 'startupTimeoutMs' | 'failOnStartupError' | 'closeTimeoutMs' | 'expandTemplates'>>
type StreamableHttpConfigInput = Omit<StreamableHttpConfig, 'headers' | 'toolCallTimeoutMs' | 'startupTimeoutMs' | 'failOnStartupError' | 'closeTimeoutMs' | 'expandTemplates'>
  & Partial<Pick<StreamableHttpConfig, 'headers' | 'toolCallTimeoutMs' | 'startupTimeoutMs' | 'failOnStartupError' | 'closeTimeoutMs' | 'expandTemplates'>>
type ConfigInput = StdioConfigInput | StreamableHttpConfigInput

/** Reconnect-policy schema shared with the manager. */
export const ReconnectSchema: z<ReconnectConfig> = z.object({
  enabled: z.boolean().default(RECONNECT_DEFAULTS.enabled),
  initialDelayMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(RECONNECT_DEFAULTS.initialDelayMs),
  maxDelayMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(RECONNECT_DEFAULTS.maxDelayMs),
  maxAttempts: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(RECONNECT_DEFAULTS.maxAttempts),
})

/** Configuration schema retained for existing profiles. */
export const Config = z.union([
  z.object({
    transport: z.const('stdio'),
    serverName: z.string().required().pattern(SERVER_NAME_PATTERN),
    command: z.string().required(),
    args: z.array(String).default([]),
    env: z.dict(String).default({}),
    cwd: z.string().default(''),
    toolCallTimeoutMs: z.number().default(60_000),
    startupTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS),
    closeTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(5_000),
    expandTemplates: z.boolean().default(false),
    failOnStartupError: z.boolean().default(false),
    maxInstructionBytes: z.number().step(1).min(1).default(32_768),
    reconnect: ReconnectSchema,
  }),
  z.object({
    transport: z.const('streamable-http'),
    serverName: z.string().required().pattern(SERVER_NAME_PATTERN),
    url: z.string().required(),
    headers: z.dict(String).default({}),
    toolCallTimeoutMs: z.number().default(60_000),
    startupTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS),
    closeTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(5_000),
    expandTemplates: z.boolean().default(false),
    failOnStartupError: z.boolean().default(false),
    maxInstructionBytes: z.number().step(1).min(1).default(32_768),
    reconnect: ReconnectSchema,
  }),
]) as z<ConfigInput, Config>

/**
 * Validate that a template token has a closing brace.
 * @param value - transport string that may contain credential templates.
 */
export function assertTemplateSyntax(value: string): void {
  const start = value.indexOf('${')
  if (start >= 0 && value.indexOf('}', start + 2) < 0) {
    throw new Error('mcp-client: malformed credential template')
  }
}

/**
 * Validate one plugin instance without opening a connection.
 * @param _ctx - plugin context.
 * @param config - transport configuration.
 */
export async function apply(_ctx: Context, config: Config): Promise<void> {
  if (!SERVER_NAME_PATTERN.test(config.serverName)) {
    throw new Error(`mcp-client: invalid serverName ${JSON.stringify(config.serverName)}`)
  }
  resolveReconnectPolicy(config.reconnect, `mcp-client(${config.serverName}): reconnect`)
}

/**
 * Return the retained status handle, if one exists.
 * @param _fiber - plugin fiber.
 * @returns always undefined in the compatibility build.
 */
export function connectionStatusOf(_fiber: Fiber): McpConnectionStatusHandle | undefined {
  return undefined
}

/**
 * Report that server probing is unavailable.
 * @param _ctx - plugin context.
 * @param _config - transport configuration.
 * @param _options - probe options.
 * @returns a connect-stage failure.
 */
export async function probeServer(_ctx: Context, _config: Config, _options: McpProbeOptions = {}): Promise<McpProbeResult> {
  return {
    ok: false,
    stage: 'connect',
    message: 'MCP transport support is disabled in the crawler-focused harness',
    durationMs: 0,
    closeConfirmed: true,
  }
}
