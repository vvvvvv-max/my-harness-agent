import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { createTavilyWebSearchTool } from '@deepseek-ai/dsh-tool-web'

/** Ensure a Tavily key is present before constructing the tool. */
function requireApiKey(apiKey: string): string {
  const value = apiKey.trim()
  if (value.length === 0) throw new Error('Tavily apiKey is required for web_search')
  return value
}

/**
 * Build the Tavily-backed `web_search` tool with an explicit API key.
 * @param apiKey - Tavily API key from config.json.
 * @returns Registry-ready web-search tool.
 */
export function createWebSearchTool(apiKey: string): ToolDefinition {
  return createTavilyWebSearchTool({ apiKey: requireApiKey(apiKey) })
}
