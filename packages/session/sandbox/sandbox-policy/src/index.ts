/**
 * Deployment sandbox policy service without session projections or prompt
 * contribution. The last `sandbox/mode` event is read directly from the
 * session log.
 * @module @deepseek-ai/dsh-sandbox-policy
 */

import { isAbsolute } from 'node:path'
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type { Session } from '@deepseek-ai/dsh-session'

export { SANDBOX_MODES, setSandboxMode } from './session-mode.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    sandboxPolicy: SandboxPolicyService
  }
}

/** Deployment defaults for resolved sandbox policies. */
export interface Config {
  mode?: SandboxMode
  workspaceRoot?: string
  additionalWritableRoots?: string[]
}

/** Inputs that select the sandbox policy for one capability call. */
export interface SandboxPolicyRequest {
  session?: Session
  mode?: SandboxMode
}

function resolveWorkspaceRoot(path: string): string {
  if (!isAbsolute(path) || path.includes('\0')) {
    throw new Error('sandbox-policy: workspace root must be an absolute execution-world path without NUL bytes')
  }
  return path
}

/** Sandbox policy service placeholder that only resolves policy data. */
export class SandboxPolicyService extends Service {
  static Config: z<Config> = z.object({
    mode: z.union(['read-only', 'workspace-write', 'danger-full-access'] as const).default('read-only'),
    workspaceRoot: z.string(),
    additionalWritableRoots: z.array(z.string()).default([]),
  })

  static inject: string[] = []

  readonly defaultMode: SandboxMode
  readonly workspaceRoot: string
  readonly additionalWritableRoots: readonly string[] | undefined

  constructor(ctx: Context, config: Config) {
    super(ctx, 'sandboxPolicy')
    this.defaultMode = config.mode ?? 'read-only'
    this.workspaceRoot = resolveWorkspaceRoot(config.workspaceRoot ?? process.cwd())
    const roots = config.additionalWritableRoots ?? []
    for (const root of roots) {
      if (!isAbsolute(root) || root.includes('\0')) {
        throw new Error('sandbox-policy: additionalWritableRoots entries must be absolute execution-world paths')
      }
    }
    this.additionalWritableRoots = roots.length === 0 ? undefined : Object.freeze([...new Set(roots)])
  }

  /**
   * Resolve the policy for one capability call.
   * @param request - optional session and explicit mode.
   * @returns the resolved file-effect policy.
   */
  resolve(request: SandboxPolicyRequest = {}): SandboxExecutionPolicy {
    const { session } = request
    return {
      mode: request.mode ?? (session === undefined ? undefined : this.overrideOf(session)) ?? this.defaultMode,
      workspaceRoot: resolveWorkspaceRoot(session?.header.cwd ?? this.workspaceRoot),
      ...this.additionalWritableRoots === undefined ? {} : { additionalWritableRoots: this.additionalWritableRoots },
      ...session === undefined ? {} : { sessionId: session.id },
    }
  }

  /**
   * Read the last durable sandbox-mode override.
   * @param session - session whose log supplies the override.
   * @returns the last logged mode, if any.
   */
  overrideOf(session: Session): SandboxMode | undefined {
    const events = session.snapshotEvents()
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index]
      if (event?.type === 'sandbox/mode') return event.data.mode
    }
    return undefined
  }
}

export default SandboxPolicyService
