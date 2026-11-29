import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as DeepSeekApiKey from '@deepseek-ai/dsh-llm-deepseek-api-key'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { PostToolDecision, PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import WebRuntime from '@deepseek-ai/dsh-web'
import * as WebFetchHttp from '@deepseek-ai/dsh-web-fetch-http'
import { createDeepSeekSearchTool } from '../plugins/deepseek-search/index.ts'
import { registerWebFetchTool } from '../plugins/web-fetch/index.ts'
import { createWebSearchTool } from '../plugins/web-search/index.ts'
import { loadConfig } from './config.ts'
import type { DshConfig } from './config.ts'
import { createConfigCredentials } from './credentials.ts'
import type { TraceSink } from './trace.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Enforcement notices for the web research agent's tool-call budget. */
    'web-agent-budget': { kind: 'web-agent-budget' }
  }
}

/** Hard upper bound on model/tool steps in one turn. */
export const MAX_AGENT_STEPS = 10

/** Tool-call arguments accumulated from one streamed content block. */
interface PendingToolCall {
  id: string
  name?: string
  argumentsText: string
}

const MAX_WEB_SEARCHES = 1
const MAX_WEB_FETCHES = 2
const WEB_AGENT_TOOL_BUDGET_PROMPT = '你最多只能调用 `web_search` 1 次。最多只能调用 `web_fetch` 抓取 2 个网页。一旦获得了 2 个网页的内容，你必须立刻停止调用任何工具，直接输出最终的中文总结。严禁反复搜索和抓取！'
const WEB_SEARCH_PARALLEL_PROMPT = '你拥有两个搜索工具：`web_search`（Tavily）和 `deepseek_search`（DeepSeek 自研）。当用户提出需要搜索网络的问题时，请务必同时调用 `web_search` 和 `deepseek_search` 两个工具。如果某一项搜索返回了足够的信息，你可以停止；但如果是为了交叉验证或寻找特定中文社区内容，请将两个结果结合后综合回答。'
const FORCE_SUMMARY_INSTRUCTION = '工具预算已耗尽：你已经调用 web_fetch 抓取 2 个网页，当前网页内容已经返回。现在禁止调用任何工具（包括 web_search 和 web_fetch）。立即停止检索，只基于已经获得的网页内容，直接用中文输出最终总结。不要再搜索、抓取、重试或补充资料。'

const PROVIDER = 'deepseek-official'

/** Parse streamed tool arguments, keeping the raw text if the model emitted invalid JSON. */
function parseToolArguments(text: string): unknown {
  const value = text.trim()
  if (value.length === 0) return {}
  try {
    return JSON.parse(value) as unknown
  } catch (_invalidArguments) {
    return value
  }
}

/** Parse only complete JSON so a streamed tool call is announced exactly once. */
function tryParseToolArguments(text: string): unknown | undefined {
  const value = text.trim()
  if (value.length === 0) return undefined
  try {
    return JSON.parse(value) as unknown
  } catch (_incompleteArguments) {
    return undefined
  }
}

/** Announce one model-requested tool call before its first execution event. */
function announceToolCall(
  trace: TraceSink | undefined, announced: Set<string>, callId: string, tool: string, input: unknown,
): void {
  if (trace === undefined || announced.has(callId)) return
  announced.add(callId)
  trace({ type: 'tool-start', tool, input })
}

/** Final text and terminal failure produced by one web-agent turn. */
export interface WebAgentResult {
  /** Text content of the final assistant message. */
  answer: string
  /** Terminal turn failure suitable for user-facing diagnostics. */
  error?: string
}

/** Construction options for one reusable web-agent runtime. */
export interface WebAgentRuntimeOptions {
  /** Preloaded configuration; loaded from config.json when omitted. */
  readonly config?: DshConfig
  /** Optional observer for tool and budget trace events. */
  readonly trace?: TraceSink
}

/** Reusable web-agent context that executes turns sequentially. */
export interface WebAgentRuntime {
  /** Names of every tool registered in the runtime's global tool view. */
  readonly toolNames: readonly string[]
  /** Execute one prompt through the Agent Loop. */
  run(prompt: string): Promise<WebAgentResult>
  /** Release every plugin and session resource owned by the runtime. */
  dispose(): Promise<void>
}

/** Install the pre-step guard that refuses any step above the hard limit. */
export function installMaxStepsGuard(ctx: Context, trace?: TraceSink): void {
  ctx.on('agent/pre-step', async ({ step }, next) => {
    if (step > MAX_AGENT_STEPS) {
      trace?.({ type: 'step-limit', step, maxSteps: MAX_AGENT_STEPS })
      throw new Error(`max steps exceeded: the agent attempted step ${step}, but the hard limit is ${MAX_AGENT_STEPS}`)
    }
    return await next()
  })
}

/** Enforce hard web-search and web-fetch budgets for one agent context. */
export function installWebToolBudget(ctx: Context, trace?: TraceSink, announcedToolCalls: Set<string> = new Set()): void {
  const budget = {
    searches: 0,
    fetches: 0,
    exhausted: false,
    searchRestricted: false,
    fetchRestricted: false,
    summaryRequested: false,
  }
  const toolStarts = new Map<string, number>()

  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    announceToolCall(trace, announcedToolCalls, String(exec.callId), exec.name, exec.arguments)
    if (budget.exhausted) {
      trace?.({ type: 'tool-end', tool: exec.name, outcome: 'denied' })
      return { kind: 'deny', reason: FORCE_SUMMARY_INSTRUCTION }
    }

    if (exec.name === 'web_search') {
      if (budget.searches >= MAX_WEB_SEARCHES) {
        trace?.({ type: 'budget', message: 'web_search 调用预算已耗尽' })
        trace?.({ type: 'tool-end', tool: exec.name, outcome: 'denied' })
        return { kind: 'deny', reason: 'web_search 调用预算已耗尽（最多 1 次）。禁止再次搜索；如果已有网页内容，立即输出最终中文总结；否则只允许使用 web_fetch 读取具体 URL。' }
      }
      budget.searches += 1
    } else if (exec.name === 'web_fetch') {
      if (budget.fetches >= MAX_WEB_FETCHES) {
        budget.exhausted = true
        trace?.({ type: 'budget', message: 'web_fetch 调用预算已耗尽，转入总结' })
        trace?.({ type: 'tool-end', tool: exec.name, outcome: 'denied' })
        return { kind: 'deny', reason: FORCE_SUMMARY_INSTRUCTION }
      }
      budget.fetches += 1
      if (budget.fetches >= MAX_WEB_FETCHES) budget.exhausted = true
    }

    toolStarts.set(String(exec.callId), performance.now())
    return next()
  })

  ctx.on('tools/post-execute', async (exec, _result, next): Promise<PostToolDecision> => {
    const callId = String(exec.callId)
    const startedAt = toolStarts.get(callId)
    toolStarts.delete(callId)
    const durationMs = startedAt === undefined ? 0 : performance.now() - startedAt
    const decision = await next()
    trace?.({ type: 'tool-end', tool: exec.name, outcome: 'completed', durationMs })

    if (exec.name === 'web_search' && budget.searches >= MAX_WEB_SEARCHES && !budget.searchRestricted) {
      budget.searchRestricted = true
      restrictTools(exec, ['web_search'])
    }

    if (exec.name === 'web_fetch' && budget.fetches >= MAX_WEB_FETCHES) {
      if (!budget.fetchRestricted) {
        budget.fetchRestricted = true
        restrictTools(exec, ['web_search', 'web_fetch'])
      }
      if (!budget.summaryRequested) {
        budget.summaryRequested = true
        const additionalContexts = [
          ...decision.additionalContexts ?? [],
          createUserMessage({
            content: [{ type: 'text', text: FORCE_SUMMARY_INSTRUCTION }],
            source: { kind: 'web-agent-budget' },
          }),
        ]
        return decision.kind === 'block'
          ? { kind: 'block', feedback: decision.feedback, additionalContexts }
          : { ...decision, additionalContexts }
      }
    }

    return decision
  })
}

/** Hide web tools from an agent after its call budget is exhausted. */
function restrictTools(exec: Readonly<ToolExecution>, names: readonly string[]): void {
  exec.agent?.ctx.tools.restrict({ deny: names })
}

/** Build the dependencies and register the Tavily, DeepSeek, and fetch web tools. */
export async function createAgentContext(
  config: DshConfig, trace?: TraceSink, announcedToolCalls: Set<string> = new Set(),
): Promise<Context> {
  const ctx = new Context()
  createConfigCredentials(ctx, config)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, {
    personaPrefix: `You are a concise web research assistant. Use both search tools as described below, and use web_fetch to read a specific URL.\n\n${WEB_SEARCH_PARALLEL_PROMPT}\n\nHard tool budget: ${WEB_AGENT_TOOL_BUDGET_PROMPT}`,
  })
  await ctx.plugin(ToolRuntime)
  ctx.tools.register(createWebSearchTool(config.tavily.apiKey))
  ctx.tools.register(createDeepSeekSearchTool(config.deepseek.apiKey))
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(WebRuntime, { fetchProvider: WebFetchHttp.LOCAL_FETCH_PROVIDER_ID })
  await ctx.plugin(WebFetchHttp)
  registerWebFetchTool(ctx)
  await ctx.plugin(DeepSeekApiKey, {})
  installMaxStepsGuard(ctx, trace)
  installWebToolBudget(ctx, trace, announcedToolCalls)
  await ctx.plugin(AgentLoop, { agents: [] })
  return ctx
}

/** Extract all text blocks from the final assistant message. */
function finalAssistantText(ctx: Context, agentId: SessionId): string {
  const agent = ctx.agents.get(agentId)
  if (agent === undefined) return ''
  const event = agent.session.snapshotEvents().findLast(candidate => candidate.type === 'assistant/message')
  if (event?.type !== 'assistant/message') return ''
  return event.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
}

/** Extract the terminal turn reason for user-facing diagnostics. */
function finalTurnError(ctx: Context, agentId: SessionId): string | undefined {
  const agent = ctx.agents.get(agentId)
  if (agent === undefined) return undefined
  const event = agent.session.snapshotEvents().findLast(candidate => candidate.type === 'turn/end')
  if (event?.type !== 'turn/end') return undefined
  const reason = event.data.reason
  if (reason.kind === 'error') return reason.error.message
  if (reason.kind === 'blocked') return 'turn blocked before a model step'
  return undefined
}

/**
 * Create one reusable web-agent runtime from config.json.
 * @param options - Preloaded configuration and optional trace observer.
 * @returns Runtime that can execute one or more prompts before disposal.
 */
export async function createWebAgentRuntime(options: WebAgentRuntimeOptions = {}): Promise<WebAgentRuntime> {
  const config = options.config ?? await loadConfig()
  const announcedToolCalls = new Set<string>()
  const pendingToolCalls = new Map<string, PendingToolCall>()
  const ctx = await createAgentContext(config, options.trace, announcedToolCalls)
  const toolNames = ctx.tools.definitions().map(definition => definition.name)
  const disposeAssistantTrace = options.trace === undefined
    ? undefined
    : ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      if (frame.type === 'start') {
        pendingToolCalls.clear()
        options.trace?.({ type: 'assistant-start' })
        return
      }
      if (frame.type === 'end') {
        pendingToolCalls.clear()
        options.trace?.({ type: 'assistant-end' })
        return
      }
      const chunk = frame.chunk
      if (chunk.type === 'text-delta') {
        if (chunk.text.length > 0) options.trace?.({ type: 'assistant-delta', text: chunk.text })
        return
      }
      const key = `${agent.id}:${frame.attemptId}:${chunk.index}`
      if (chunk.type === 'tool-call-delta') {
        const pending = pendingToolCalls.get(key) ?? { id: String(chunk.id), argumentsText: '' }
        pending.id = String(chunk.id)
        if (chunk.name !== undefined && chunk.name.length > 0) pending.name = chunk.name
        pending.argumentsText += chunk.argumentsDelta
        pendingToolCalls.set(key, pending)
        if (pending.name !== undefined) {
          const input = tryParseToolArguments(pending.argumentsText)
          if (input !== undefined) announceToolCall(options.trace, announcedToolCalls, pending.id, pending.name, input)
        }
        return
      }
      if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
        pendingToolCalls.delete(key)
        announceToolCall(
          options.trace, announcedToolCalls, String(chunk.block.id), chunk.block.name, parseToolArguments(chunk.block.arguments),
        )
      }
    })
  let disposed = false

  return {
    toolNames,
    async run(prompt: string): Promise<WebAgentResult> {
      if (disposed) throw new Error('web agent runtime is disposed')
      const text = prompt.trim()
      if (text.length === 0) throw new Error('prompt is required')
      announcedToolCalls.clear()
      pendingToolCalls.clear()

      const handle = await ctx.agents.create({
        sessionId: SessionId(`web-agent-${randomUUID()}`),
        agentOptions: { provider: PROVIDER, model: config.deepseek.model },
      })
      try {
        handle.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
        await handle.agent.whenIdle()

        const answer = finalAssistantText(ctx, handle.agent.id)
        const error = finalTurnError(ctx, handle.agent.id)
        return error === undefined ? { answer } : { answer, error }
      } finally {
        // dispose() stops the loop, unregisters the agent, and removes its session.
        await handle.dispose()
      }
    },
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      disposeAssistantTrace?.()
      await ctx.fiber.dispose()
    },
  }
}

/**
 * Run one prompt through a fresh web-agent runtime.
 * @param prompt - User prompt to execute.
 * @param options - Preloaded configuration and optional trace observer.
 * @returns Final assistant text and any terminal turn error.
 */
export async function runWebAgent(prompt: string, options: WebAgentRuntimeOptions = {}): Promise<WebAgentResult> {
  const runtime = await createWebAgentRuntime(options)
  try {
    return await runtime.run(prompt)
  } finally {
    await runtime.dispose()
  }
}
