/**
 * Minimal local PowerShell executor skeleton.
 * @module @deepseek-ai/dsh-pwsh-local
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { ShellExecutor } from '@deepseek-ai/dsh-shell'
import type { ShellExecRequest, ShellExecSpec, ShellExecution } from '@deepseek-ai/dsh-shell'
import { resolvePwshPath } from './resolve.ts'

/** Maximum delay accepted by Node timers. */
const MAX_TIMER_DELAY_MS = 2_147_483_647

/** Model-friendly environment overrides kept for executor parity. */
export const ENV_OVERRIDES = {
  NO_COLOR: '1',
  TERM: 'dumb',
  PAGER: 'cat',
  GIT_PAGER: 'cat',
} as const

/** UTF-8 output pinning retained for terminal consumers. */
export const ENCODING_PREAMBLE =
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false); '

/** Validated plugin configuration with live command budgets. */
export interface Config {
  cwd: Volatile<string | undefined>
  timeoutMs: Volatile<number>
  maxTimeoutMs: Volatile<number>
  maxOutputBytes: Volatile<number>
  maxSpillBytes: Volatile<number>
  graceMs: Volatile<number>
  pwshPath: Volatile<string | undefined>
}

export { candidatePwshPaths, resolvePwshPath } from './resolve.ts'

function assertPositiveFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`pwsh-local: ${name} must be a positive finite number`)
  }
}

/**
 * Validate the numeric budgets carried by the live configuration.
 * @param config - executor configuration.
 */
export function assertServiceablePwshConfig(config: Config): void {
  assertPositiveFinite('timeoutMs', config.timeoutMs.get())
  assertPositiveFinite('maxTimeoutMs', config.maxTimeoutMs.get())
  assertPositiveFinite('maxOutputBytes', config.maxOutputBytes.get())
  assertPositiveFinite('maxSpillBytes', config.maxSpillBytes.get())
  assertPositiveFinite('graceMs', config.graceMs.get())
  if (config.graceMs.get() > MAX_TIMER_DELAY_MS) {
    throw new Error(`pwsh-local: graceMs must be no greater than ${MAX_TIMER_DELAY_MS}`)
  }
}

/** Local PowerShell executor stub. */
export class PwshLocalExecutor extends ShellExecutor {
  static Config = z.object({
    cwd: z.string().volatile(),
    timeoutMs: z.number().default(120_000).volatile(),
    maxTimeoutMs: z.number().default(600_000).volatile(),
    maxOutputBytes: z.number().default(64_000).volatile(),
    maxSpillBytes: z.number().default(64 * 1024 * 1024).volatile(),
    graceMs: z.number().default(3_000).volatile(),
    pwshPath: z.string().volatile(),
  })

  constructor(ctx: Context, readonly config: Config) {
    super(ctx)
  }

  /** The executable selected by the current live configuration. */
  get pwshPath(): string {
    return resolvePwshPath(this.config.pwshPath.get())
  }

  /**
   * Fill defaults and cap the caller's timeout.
   * @param request - raw execution request.
   * @returns a fully specified execution request.
   */
  resolve(request: ShellExecRequest): ShellExecSpec {
    assertServiceablePwshConfig(this.config)
    const requested = request.timeoutMs ?? this.config.timeoutMs.get()
    const timeoutMs = Math.min(requested, this.config.maxTimeoutMs.get())
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error('pwsh-local: request.timeoutMs must be a positive finite number')
    }
    const stdoutMaxBytes = request.stdoutMaxBytes ?? this.config.maxOutputBytes.get()
    assertPositiveFinite('request.stdoutMaxBytes', stdoutMaxBytes)
    return {
      command: request.command,
      workdir: request.workdir ?? this.config.cwd.get() ?? process.cwd(),
      timeoutMs,
      onExpiry: request.onExpiry ?? 'kill',
      stdoutMaxBytes,
      ...request.signal === undefined ? {} : { signal: request.signal },
      ...request.stdin === undefined ? {} : { stdin: request.stdin },
      ...request.env === undefined ? {} : { env: request.env },
      ...request.dshEnv === undefined ? {} : { dshEnv: request.dshEnv },
      sandboxPolicy: request.sandboxPolicy,
    }
  }

  /**
   * Reject execution because PowerShell execution is outside this build.
   * @param _spec - resolved execution request.
   * @returns never.
   */
  async execute(_spec: ShellExecSpec): Promise<ShellExecution> {
    throw new Error('pwsh-local: command execution is disabled in the crawler-focused harness')
  }
}

export default PwshLocalExecutor
