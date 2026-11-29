/** Disabled PowerShell tool placeholder. @module @deepseek-ai/dsh-tool-pwsh */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

export const name = 'tool-pwsh'
export const inject: string[] = []

/** Configuration retained for existing profiles. */
export interface Config {
  enableRunInBackground?: boolean
  promoteOnTimeout?: boolean
}

/** Runtime configuration schema retained for loader compatibility. */
export const Config: z<Config> = z.object({
  enableRunInBackground: z.boolean().default(true),
  promoteOnTimeout: z.boolean().default(true),
})

/**
 * Keep the plugin loadable without exposing shell execution.
 * @param _ctx - plugin context.
 * @param _config - ignored compatibility configuration.
 */
export function apply(_ctx: Context, _config: Config = {}): void {}
