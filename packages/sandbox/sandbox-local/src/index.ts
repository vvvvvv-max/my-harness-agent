/**
 * Local sandbox provider stub. The crawler-focused build keeps the provider
 * contract selectable but deliberately fails closed instead of shipping
 * platform confinement backends.
 * @module @deepseek-ai/dsh-sandbox-local
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { SandboxProvider, SandboxUnavailableError } from '@deepseek-ai/dsh-sandbox'
import type { ConfinedArgv, SandboxPolicy } from '@deepseek-ai/dsh-sandbox'

/** Plugin config retained for profile compatibility. */
export interface Config {
  runnerCommand?: string[]
  runnerFailureSignatures?: string[]
  probeTimeoutMs?: number
}

/** Local sandbox provider placeholder. */
export class LocalSandboxProvider extends SandboxProvider {
  static Config: z<Config> = z.object({
    runnerCommand: z.array(String).default([]),
    runnerFailureSignatures: z.array(String).default([]),
    probeTimeoutMs: z.number().default(2_000),
  })

  constructor(ctx: Context, public readonly config: Config) {
    super(ctx)
  }

  /**
   * Fail closed because no confinement runner is included.
   * @param _argv - caller argv.
   * @param policy - requested confinement policy.
   * @param signal - cancellation signal.
   * @returns never.
   */
  async confine(_argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal): Promise<ConfinedArgv> {
    signal?.throwIfAborted()
    throw new SandboxUnavailableError(policy.mode, 'local sandbox backends are disabled in the crawler-focused harness')
  }
}

export default LocalSandboxProvider
