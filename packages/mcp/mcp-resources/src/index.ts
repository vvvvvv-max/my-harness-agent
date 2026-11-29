/** Scoped MCP resource registry placeholder. @module @deepseek-ai/dsh-mcp-resources */

import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mcpResources: McpResourceRuntime
  }
}

/** One supported resource operation. */
export type McpResourceRequest =
  | { method: 'resources/list' | 'resources/templates/list'; cursor?: string }
  | { method: 'resources/read'; uri: string }

/** One server's resource access provider. */
export interface McpResourceProvider {
  request(request: McpResourceRequest, exec: ToolExecution): Promise<JsonValue>
}

/** Resource registry service retained for plugin composition. */
export class McpResourceRuntime extends Service {
  static inject: string[] = []

  private readonly providers = new Map<string, McpResourceProvider>()

  constructor(ctx: Context) {
    super(ctx, 'mcpResources')
  }

  /**
   * Retain one server provider without registering resource tools.
   * @param server - configured server name.
   * @param provider - resource operations supplied by the caller.
   * @returns a disposer removing this registration.
   */
  register(server: string, provider: McpResourceProvider): () => void {
    this.providers.set(server, provider)
    return () => {
      if (this.providers.get(server) === provider) this.providers.delete(server)
    }
  }
}

export default McpResourceRuntime
