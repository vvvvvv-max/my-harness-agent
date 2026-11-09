/** Sandbox PowerShell executor stub. @module @deepseek-ai/dsh-pwsh-sandbox */

import type { Context } from '@deepseek-ai/cordis'
import { PwshLocalExecutor } from '@deepseek-ai/dsh-pwsh-local'
import type { Config as LocalConfig } from '@deepseek-ai/dsh-pwsh-local'

/** Inherits the local executor's configuration surface. */
export type Config = LocalConfig

/** Sandboxing executor placeholder; applications can keep the plugin selected without shipping confinement code. */
export class SandboxPwshExecutor extends PwshLocalExecutor {
  static override inject = ['sandbox', 'sandboxPolicy']

  constructor(ctx: Context, config: Config) {
    super(ctx, config)
  }
}

export default SandboxPwshExecutor
