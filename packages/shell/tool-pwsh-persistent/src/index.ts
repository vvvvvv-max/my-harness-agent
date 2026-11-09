/** Disabled persistent PowerShell tool placeholder. @module @deepseek-ai/dsh-tool-pwsh-persistent */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

export const name = 'tool-pwsh-persistent'
export const inject: string[] = []

/** Configuration retained for existing profiles. */
export interface Config {
  backendType?: string
  timeoutMs?: number
  maxOutputChars?: number
  description?: string
}

export const Config: z<Config> = z.object({
  backendType: z.string().default('shell'),
  timeoutMs: z.number().default(300_000),
  maxOutputChars: z.number().default(16_000),
  description: z.string().default('Persistent shell disabled'),
})

/**
 * Keep the plugin loadable while persistent terminals are pruned.
 * @param _ctx - plugin context.
 * @param _config - ignored compatibility configuration.
 */
export function apply(_ctx: Context, _config: Config = {}): void {}
