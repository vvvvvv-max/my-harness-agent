/** Sandbox bash executor stub. @module @deepseek-ai/dsh-bash-sandbox */

import type { Context } from '@deepseek-ai/cordis'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import type { Config as LocalConfig } from '@deepseek-ai/dsh-bash-local'

/** Inherits the local executor's configuration surface. */
export type Config = LocalConfig

/** Sandboxing executor placeholder; applications can keep the plugin selected without shipping confinement code. */
export class SandboxBashExecutor extends LocalBashExecutor {
  static override inject = ['sandbox', 'sandboxPolicy']

  constructor(ctx: Context, config: Config) {
    super(ctx, config)
  }
}

export default SandboxBashExecutor
