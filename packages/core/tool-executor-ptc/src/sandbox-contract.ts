/** Minimal sandbox vocabulary used by PTC without depending on a sandbox host package. */
import type { Session } from '@deepseek-ai/dsh-session'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'

/** File-effect mode recorded by the optional sandbox policy service. */
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

/** File-effect policy resolved for one tool call. */
export interface SandboxExecutionPolicy {
  mode: SandboxMode
  workspaceRoot: string
  additionalWritableRoots?: readonly string[]
  sessionId?: Session['id']
}

/** Structural service surface consumed by PTC; implementations may live outside core. */
export interface SandboxPolicyLike {
  resolve(request?: { session?: Session }): SandboxExecutionPolicy
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    sandboxPolicy?: SandboxPolicyLike
  }
}

/** Modes that a call may request explicitly. */
export const ESCALATION_TARGETS = ['workspace-write', 'danger-full-access'] as const

const WIDER_MODES: Record<SandboxMode, readonly SandboxMode[]> = {
  'read-only': ['workspace-write', 'danger-full-access'],
  'workspace-write': ['danger-full-access'],
  'danger-full-access': [],
}

interface EscalationApprover<A, C> {
  request(request: {
    agent: A
    toolName: string
    callId: C
    reason: string
    displayReason?: { en: string }
    signal?: AbortSignal
  }): Promise<ApprovalOutcome>
}

interface EscalationApproval<A, C> {
  approver: EscalationApprover<A, C> | undefined
  agent: A | undefined
  callId: C
  toolName: string
  signal?: AbortSignal
}

/** Validate the paired escalation arguments before any policy or approval work. */
export function validateEscalationArgs(sandboxPermissions: string | undefined, justification: string | undefined): void {
  if ((sandboxPermissions === undefined) !== (justification === undefined)) {
    throw new Error('sandbox_permissions and justification must be provided together')
  }
  if (justification !== undefined && justification.trim().length === 0) {
    throw new Error('justification must be a non-empty string when sandbox_permissions is provided')
  }
}

/** Resolve a strictly wider mode through the optional approval service. */
export async function approveEscalation<A, C>(
  request: {
    requestedMode: string
    justification: string
    effectiveMode: SandboxMode
    subject: string
  },
  approval: EscalationApproval<A, C>,
): Promise<SandboxMode> {
  const { requestedMode, justification, effectiveMode, subject } = request
  if (requestedMode === effectiveMode) return effectiveMode
  if (!(WIDER_MODES[effectiveMode] ?? []).includes(requestedMode as SandboxMode)) {
    throw new Error(`sandbox escalation to "${requestedMode}" is not strictly wider than this call's current "${effectiveMode}" mode`)
  }
  if (approval.approver === undefined) {
    throw new Error(`sandbox escalation to "${requestedMode}" requires approval, but no approval service is composed`)
  }
  if (approval.agent === undefined) {
    throw new Error(`sandbox escalation to "${requestedMode}" requires approval, but the call has no agent to route it through`)
  }
  const outcome = await approval.approver.request({
    agent: approval.agent,
    toolName: approval.toolName,
    callId: approval.callId,
    reason: `escalate sandbox to ${requestedMode}: ${justification}`,
    displayReason: { en: `Escalate sandbox to ${requestedMode}: ${justification}` },
    ...approval.signal === undefined ? {} : { signal: approval.signal },
  })
  switch (outcome) {
    case 'allowed-once': return requestedMode as SandboxMode
    case 'rejected': throw new Error(`the user rejected escalating this ${subject} to "${requestedMode}"; it stays denied, so stop and explain instead of working around it`)
    case 'cancelled': throw new Error(`approval for escalating to "${requestedMode}" was cancelled`)
    case 'unavailable': throw new Error(`sandbox escalation to "${requestedMode}" requires approval, but no approval channel is available`)
    default: throw new Error(`unknown approval outcome: ${String(outcome)}`)
  }
}

