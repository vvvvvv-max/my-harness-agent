import type { Context } from '@deepseek-ai/cordis'
import { applyWebFetchTool } from '@deepseek-ai/dsh-tool-web'

/** Default cooperative timeout for one `web_fetch` call, in milliseconds. */
export const DEFAULT_WEB_FETCH_TIMEOUT_MS = 30_000

/** Default cap on the complete rendered `web_fetch` output, in characters. */
export const DEFAULT_WEB_FETCH_MAX_OUTPUT_CHARS = 200_000

/**
 * Register the `web_fetch` tool and its system-prompt guidance.
 * @param ctx - Context whose tool and system-prompt registries receive the registrations.
 * @param timeoutMs - Cooperative timeout for one fetch, in milliseconds.
 * @param maxOutputChars - Cap on the complete rendered output, in characters.
 * @returns Nothing; registrations follow the context lifecycle.
 */
export function registerWebFetchTool(
  ctx: Context,
  timeoutMs: number = DEFAULT_WEB_FETCH_TIMEOUT_MS,
  maxOutputChars: number = DEFAULT_WEB_FETCH_MAX_OUTPUT_CHARS,
): void {
  applyWebFetchTool(ctx, timeoutMs, maxOutputChars)
}
