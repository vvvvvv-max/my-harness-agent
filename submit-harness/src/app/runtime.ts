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
import { registerFirecrawlSearchTool } from '../plugins/firecrawl-search/index.ts'
import { registerAnalyzeImageTool, registerOcrImageTool } from '../plugins/analyze-image/index.ts'
import { registerWriteFileTool } from '../plugins/write-file/index.ts'
import { registerReportWriterTool } from '../plugins/report-writer/index.ts'
import * as LlmRetry from '../../packages/llm/llm-retry/src/index.ts'
import * as TimeoutPolicy from '../../packages/guard/timeout-policy/src/index.ts'
import { loadConfig } from './config.ts'
import type { DshConfig } from './config.ts'
import { createConfigCredentials } from './credentials.ts'
import type { TraceSink } from './trace.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Enforcement notices for the web research agent's tool-call budget. */
    'web-agent-budget': { kind: 'web-agent-budget' }
    'citation-guard': { kind: 'citation-guard' },
  }
}

/** Hard upper bound on model/tool steps in one turn. */
export const MAX_AGENT_STEPS = Number(process.env['DSH_MAX_STEPS'] ?? '120')

/** Tool-call arguments accumulated from one streamed content block. */
interface PendingToolCall {
  id: string
  name?: string
  argumentsText: string
}

/** Agent that owns a scoped web-tool restriction. */
type WebToolAgent = NonNullable<ToolExecution['agent']>
/** Exhausted web-tool category. */
type WebToolKind = 'search' | 'fetch'

/** Combined search-call budget for the runtime's lifetime. */
// DSH_RESTRICT_FALLBACK
const MAX_SEARCHES = Number(process.env['DSH_MAX_SEARCHES'] ?? 100)
/** Fetch-call budget for the runtime's lifetime. */
const MAX_FETCHES = Number(process.env['DSH_MAX_FETCHES'] ?? 70)
/** Tools sharing one search slot per call. */
const SEARCH_TOOL_NAMES = ['web_search', 'deepseek_search', 'firecrawl_search'] as const
/** Tools consuming one fetch slot per call. */
const FETCH_TOOL_NAMES = ['web_fetch'] as const
const WEB_AGENT_TOOL_BUDGET_PROMPT = `你最多可以合计调用搜索工具 \`web_search\` 与 \`deepseek_search\` ${MAX_SEARCHES} 次，最多可以调用 \`web_fetch\` 抓取 ${MAX_FETCHES} 个网页。预算按整个运行时累计，不会因追问重置。达到上限后，对应类别的工具会被禁止使用，其他工具不受影响。`
const WEB_SEARCH_PARALLEL_PROMPT = '你拥有两个搜索工具：`web_search`（Tavily）和 `deepseek_search`（DeepSeek 自研）。同一查询词只选用其中一个搜索引擎；只有在首个结果明显不足、缺少中文内容，或需要交叉验证时，才补充调用另一个。不要对同一个查询同时调用两个工具。'
const WEB_TIME_RECENCY_PROMPT = '当前日期：{today}。先判断问题类型：时事、现状类优先采用最近、尤其是今年的信息；溯源、词源、历史类只需讲清这个说法的含义、最早出自哪里、如何流传到当前语境，给出可考证的年份即可，不要逐年罗列，不要输出时间线表格。结论中标注关键信息的时间。'
const BENCH_TIME_BUDGET_PROMPT = '时间纪律（最高优先级）：本次任务整体限时约 60 秒。搜索与抓取合计最多调用 2 次；第 2 次工具结果返回后，必须立即直接给出最终答案，禁止再调用任何工具，禁止反复补搜，禁止抓取搜索结果页。'
const BENCH_FULL_TIME_PROMPT = `时间约束：本题有明确时限，时间充裕但不要浪费在重复检索上。优先直接抓取权威原文（官方发布、政府公告、交易所与公司财报、原始稿件、原始帖文），不要只依赖搜索摘要作答。拿到关键数字或日期后立即给出最终答案，答案必须是唯一精确值；若有多个候选，取最可能是原始页面显示的那个并只保留它。引用纪律：本轮没有真正用 web_fetch 读过的 URL 一律不许写进答案，先抓再引用。收敛纪律：同一站点不要重复抓取；连续两轮没有获得新信息，或同一结论已在两个来源对上，必须立刻作答，不得再检索。`
const WEB_RESEARCH_DISCIPLINE_PROMPT = `检索纪律：先想清楚再动手，每一步都很贵。结论必须基于实际抓取到的原文；搜索摘要只作线索，未读原文的内容不得写成事实或参考链接。不要抓取搜索引擎结果页，它们对自动化访问只返回验证页或空白页。同一轮内禁止对同一意图发两个查询（不要用两个搜索工具问同一件事）；同一地址不重复抓取；同一站点连续两次失败即止损换来源。整题工具调用控制在 8 次以内，达到 8 次必须停止检索开始作答，达到 12 次由系统强制收尾。题目要求的每一项都必须给出具体内容：若要求表格或清单，逐项填满；确实无法核实的格位给出最可能取值并标注置信度，禁止留空、禁止写 NA、禁止以「未能完成/预算耗尽」作为答案正文。计数类问题逐条列完再给精确整数，不用约数。来源矛盾时把矛盾写明并择一作答。先给结论再补理由，避免长篇推演。`

const SEARCH_BUDGET_EXHAUSTED_REASON = `搜索调用预算已耗尽（\`web_search\` 与 \`deepseek_search\` 合计最多 ${MAX_SEARCHES} 次）。禁止再次调用搜索工具，也不要用 \`web_fetch\` 抓取搜索引擎结果页补检索；请基于已有结果直接输出中文总结。`
const FETCH_BUDGET_EXHAUSTED_REASON = '网页抓取预算已耗尽（最多 ' + MAX_FETCHES + ' 次）。禁止再次调用 `web_fetch`；可继续使用搜索工具或其他工具，或基于已获得的网页内容输出中文总结。'
const FORCE_SUMMARY_INSTRUCTION = '抓取预算已耗尽：你已经调用 `web_fetch` 达到 ' + MAX_FETCHES + ' 次上限。禁止再次调用 `web_fetch`；可继续使用搜索工具或其他工具，或只基于已经获得的网页内容，直接用中文输出最终总结。不要再重试抓取。'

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
export interface ModelRoute {
  /** Provider name registered for this route, also used in agent options. */
  readonly provider: string
  /** Model id sent to the endpoint. */
  readonly model: string
  /** OpenAI-compatible base URL; requests go to `<baseURL>/chat/completions`. */
  readonly baseURL: string
  /** Raw API key for this route. */
  readonly apiKey: string
  /** Environment variable the credential is read from. */
  readonly apiKeyEnv?: string
  readonly contextWindow?: number
  readonly maxTokens?: number
}

export interface WebAgentRuntimeOptions {
  /** Preloaded configuration; loaded from config.json when omitted. */
  readonly config?: DshConfig
  /** Optional observer for tool and budget trace events. */
  readonly trace?: TraceSink
  /** Optional OpenAI-compatible route that replaces the built-in DeepSeek provider. */
  readonly route?: ModelRoute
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

/** Enforce the lifetime search and fetch budgets for the runtime's agents. */
export function installWebToolBudget(ctx: Context, trace?: TraceSink, announcedToolCalls: Set<string> = new Set()): void {
  const timeBudgetMs = Number(process.env['DSH_TIME_BUDGET_MS'] ?? '120000')
  if (Number.isFinite(timeBudgetMs) && timeBudgetMs > 0) installTimeBudgetGuard(ctx, timeBudgetMs)
  const budget = {
    searches: 0,
    fetches: 0,
    summaryRequested: false,
  }
  const toolStarts = new Map<string, number>()
  const searchToolNames = new Set<string>(SEARCH_TOOL_NAMES)
  const fetchToolNames = new Set<string>(FETCH_TOOL_NAMES)
  const restrictions = new WeakMap<WebToolAgent, Map<WebToolKind, () => void>>()

  /** Hide one exhausted web-tool category for exactly this agent, keeping its disposer. */
  const restrictWebTools = (agent: WebToolAgent | undefined, kind: WebToolKind): void => {
    if (agent === undefined) return
    let entry = restrictions.get(agent)
    if (entry?.has(kind) === true) return
    const wanted: readonly string[] = kind === 'search' ? SEARCH_TOOL_NAMES : FETCH_TOOL_NAMES
    const callRestrict = (names: readonly string[]) => agent.ctx.tools.restrict({ deny: names as never })
    let dispose: ReturnType<typeof callRestrict>
    try {
      dispose = callRestrict(wanted)
    } catch {
      // Bench mode does not register deepseek_search; drop unknown names and retry once.
      dispose = callRestrict(wanted.filter((name) => name !== 'deepseek_search'))
    }
    if (entry === undefined) {
      entry = new Map()
      restrictions.set(agent, entry)
    }
    entry.set(kind, dispose)
  }

  // Release a leaving agent's restrictions; the keys are the exact agents that own them.
  ctx.on('agent/disposed', ({ agent }) => {
    const entry = restrictions.get(agent)
    if (entry === undefined) return
    for (const dispose of entry.values()) dispose()
    restrictions.delete(agent)
  })

  // A later turn on any live agent starts with already-exhausted categories hidden.
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    if (budget.searches >= MAX_SEARCHES) restrictWebTools(agent, 'search')
    if (budget.fetches >= MAX_FETCHES) restrictWebTools(agent, 'fetch')
    return await next()
  })

  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    announceToolCall(trace, announcedToolCalls, String(exec.callId), exec.name, exec.arguments)

    if (searchToolNames.has(exec.name)) {
      if (budget.searches >= MAX_SEARCHES) {
        trace?.({ type: 'budget', message: `搜索调用预算已耗尽（${MAX_SEARCHES} 次）` })
        restrictWebTools(exec.agent, 'search')
        trace?.({ type: 'tool-end', tool: exec.name, outcome: 'denied' })
        return { kind: 'deny', reason: SEARCH_BUDGET_EXHAUSTED_REASON }
      }
      budget.searches += 1
      if (budget.searches >= MAX_SEARCHES) restrictWebTools(exec.agent, 'search')
    } else if (fetchToolNames.has(exec.name)) {
      if (budget.fetches >= MAX_FETCHES) {
        trace?.({ type: 'budget', message: '网页抓取预算已耗尽（' + MAX_FETCHES + ' 次）' })
        restrictWebTools(exec.agent, 'fetch')
        trace?.({ type: 'tool-end', tool: exec.name, outcome: 'denied' })
        return { kind: 'deny', reason: FETCH_BUDGET_EXHAUSTED_REASON }
      }
      budget.fetches += 1
      if (budget.fetches >= MAX_FETCHES) restrictWebTools(exec.agent, 'fetch')
    }

    toolStarts.set(String(exec.callId), performance.now())
    return next()
  })

  ctx.on('tools/post-execute', async (exec, _result, next): Promise<PostToolDecision> => {
    const callId = String(exec.callId)
    const startedAt = toolStarts.get(callId)
    toolStarts.delete(callId)
    const decision = await next()
    // Denied calls never recorded a start time; pre-execute already emitted their only tool-end.
    if (startedAt !== undefined) {
      trace?.({ type: 'tool-end', tool: exec.name, outcome: 'completed', durationMs: performance.now() - startedAt })
    }

    if (fetchToolNames.has(exec.name) && budget.fetches >= MAX_FETCHES && !budget.summaryRequested) {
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

    return decision
  })
}

/** Hard wall-clock cutoff: once the budget is spent, deny every web tool so the turn must answer. */
export function installTimeBudgetGuard(ctx: Context, budgetMs: number): void {
  const startedAt = new WeakMap<object, number>()

  const begin = (key: object): number => {
    const t0 = startedAt.get(key)
    if (t0 !== undefined) return t0
    const now = Date.now()
    startedAt.set(key, now)
    return now
  }

  ctx.on('agent/pre-step', async ({ agent }, next) => {
    begin(agent.session as object)
    return await next()
  })

  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    const session: object | undefined = exec.agent?.session
    if (session === undefined) return next()
    const used = Date.now() - begin(session)
    if (used < budgetMs) return next()
    return {
      kind: 'deny',
      reason: `时间预算已用完（已用 ${Math.round(used / 1000)} 秒），不要再调用任何工具，立刻用已经获得的信息给出最终答案。`,
    }
  })
}

/** Build the dependencies and register the Tavily, DeepSeek, and fetch web tools. */
export async function createAgentContext(
  config: DshConfig, trace?: TraceSink, announcedToolCalls: Set<string> = new Set(),
  route?: ModelRoute,
): Promise<Context> {
  const ctx = new Context()
  createConfigCredentials(ctx, config)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  const now = new Date()
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  await ctx.plugin(SystemPrompt, {
    personaPrefix: `You are a concise web research assistant. Use the search tools and web_fetch as described below.\n\n${WEB_TIME_RECENCY_PROMPT.replace('{today}', today)}\n\n${route === undefined ? WEB_SEARCH_PARALLEL_PROMPT : ''}\n\n${WEB_RESEARCH_DISCIPLINE_PROMPT}\n\n${process.env['DSH_BENCH_PREFLIGHT'] === '1' ? BENCH_TIME_BUDGET_PROMPT : BENCH_FULL_TIME_PROMPT}\n\nHard tool budget: ${WEB_AGENT_TOOL_BUDGET_PROMPT}`,
  })
  await ctx.plugin(ToolRuntime)
  ctx.tools.register(createWebSearchTool(config.tavily.apiKey))
  const firecrawlKey = process.env['FIRECRAWL_API_KEY']
  if (firecrawlKey !== undefined && firecrawlKey.trim().length > 0) registerFirecrawlSearchTool(ctx, { apiKey: firecrawlKey.trim() })
  if (route === undefined) ctx.tools.register(createDeepSeekSearchTool(config.deepseek.apiKey))
  // 平台会拦截第三方大模型请求，bench 模式默认不注册外部视觉端点；本地自查用 DSH_ALLOW_VISION=1 放行。
  const benchMode = process.env['DSH_BENCH_MODE'] === '1' || route !== undefined
  const visionAllowed = !benchMode || process.env['DSH_ALLOW_VISION'] === '1'
  const benchVisionKey = process.env['DSH_VISION_KEY']
  const visionConfig = !visionAllowed
    ? undefined
    : config.vision
      ?? (benchVisionKey !== undefined && benchVisionKey.trim().length > 0 ? { apiKey: benchVisionKey.trim() } : undefined)
  if (visionConfig !== undefined && !benchMode) registerAnalyzeImageTool(ctx, visionConfig)
  // 平台模型本身是多模态，图片会直接随消息送达，无需额外的读图工具。
  else if (benchMode && process.env['DSH_ALLOW_OCR'] === '1') registerOcrImageTool(ctx, route === undefined ? undefined : { baseURL: route.baseURL, apiKey: route.apiKey ?? process.env[route.apiKeyEnv ?? 'DEEPSEEK_API_KEY'] ?? '', model: route.model })
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LlmRetry)
  await ctx.plugin(TimeoutPolicy)
  await ctx.plugin(WebRuntime, { fetchProvider: WebFetchHttp.LOCAL_FETCH_PROVIDER_ID })
  await ctx.plugin(WebFetchHttp)
  registerWebFetchTool(ctx)
  if (route === undefined) registerReportWriterTool(ctx)
  registerWriteFileTool(ctx)
  if (route !== undefined) {
    const { BenchOpenAiAdapter } = await import('./bench-provider.ts')
    const adapter = new BenchOpenAiAdapter({
      baseURL: route.baseURL,
      apiKey: route.apiKey ?? process.env[route.apiKeyEnv ?? 'DEEPSEEK_API_KEY'] ?? '',
      model: route.model,
      contextWindow: route.contextWindow,
      maxTokens: route.maxTokens,
    })
    ctx.llm.registerAdapter([route.provider], adapter)
  }
  await ctx.plugin(DeepSeekApiKey, {})
  installMaxStepsGuard(ctx, trace)
  installWebToolBudget(ctx, trace, announcedToolCalls)
  installCitationGuard(ctx)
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
/** Markdown link target, capturing the URL inside `](...)`. */
const CITATION_LINK_PATTERN = /\]\((https?:\/\/[^)\s]+)\)/g

/** Strip trailing punctuation and normalise so a rendered URL equals a cited URL. */
function normalizeCitationUrl(raw: string): string {
  const trimmed = raw.replace(/[.,;:!?]+$/u, '')
  try {
    return new URL(trimmed).toString()
  } catch {
    return trimmed
  }
}

/** Join the text parts of a tool result or assistant message content array. */
function joinTextParts(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    if (typeof part === 'object' && part !== null) {
      const record = part as { type?: unknown; text?: unknown }
      if (record.type === 'text' && typeof record.text === 'string') parts.push(record.text)
    }
  }
  return parts.join('\n')
}

/** Read the final URL out of a rendered `web_fetch` result, falling back to the request URL. */
function fetchedUrlFromResult(result: unknown, requestUrl: string | undefined): string | undefined {
  const text = typeof result === 'object' && result !== null
    ? joinTextParts((result as { content?: unknown }).content)
    : ''
  const match = /Fetched\s+(https?:\/\/[^\s]+)\s+\(HTTP/u.exec(text)
  if (match !== null) return normalizeCitationUrl(match[1]!)
  return requestUrl === undefined || requestUrl.length === 0 ? undefined : normalizeCitationUrl(requestUrl)
}

/**
 * Reject citations the model never actually fetched.
 * Records the URLs each session really read, then on turn stop compares every markdown
 * link in the final assistant message against that set. Unverified links trigger one
 * corrective steer so the model rewrites the references itself.
 */

export function installCitationGuard(ctx: Context): void {
  const fetched = new WeakMap<object, Set<string>>()
  const steers = new WeakMap<object, number>()
  const MAX_STEERS = 2

  const allowSet = (session: object): Set<string> => {
    const existing = fetched.get(session)
    if (existing !== undefined) return existing
    const created = new Set<string>()
    fetched.set(session, created)
    return created
  }

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (exec.name === 'web_fetch') {
      const requestUrl = typeof (exec.arguments as { url?: unknown }).url === 'string'
        ? (exec.arguments as { url: string }).url
        : undefined
      const url = fetchedUrlFromResult(result, requestUrl)
      const session: object | undefined = exec.agent?.session
      if (url !== undefined && session !== undefined) allowSet(session).add(url)
    }
    return decision
  })

  ctx.on('agent/turn-stopping', ({ agent }) => {
    const events = agent.session.snapshotEvents()
    let latest: (typeof events)[number] | undefined
    for (const event of events) if (event.type === 'assistant/message') latest = event
    if (latest === undefined) return

    const message = (latest.data as unknown as { message?: { content?: unknown } }).message
    const body = joinTextParts(message?.content)
    const links = [...body.matchAll(CITATION_LINK_PATTERN)].map(match => normalizeCitationUrl(match[1]!))
    if (links.length === 0) return

    const allowed = fetched.get(agent.session) ?? new Set<string>()
    const unverified = links.filter(link => !allowed.has(link))
    if (unverified.length === 0) return

    const steered = steers.get(agent.session) ?? 0
    if (steered >= MAX_STEERS) return
    steers.set(agent.session, steered + 1)

    const allowList = allowed.size === 0 ? '本轮没有成功抓取任何页面，因此不要给出任何链接' : [...allowed].join('、')
    agent.steer(createUserMessage({
      content: [{
        type: 'text',
        text: `你引用了 ${unverified.length} 条本轮未实际抓取过的链接：${unverified.join('、')}。请删除这些链接，或改用本轮实际抓取过的 URL（${allowList}）。不要新增未抓取的来源。`,
      }],
      source: { kind: 'citation-guard' },
    }))
  })
}
export async function createWebAgentRuntime(options: WebAgentRuntimeOptions = {}): Promise<WebAgentRuntime> {
  const config = options.config ?? await loadConfig()
  const announcedToolCalls = new Set<string>()
  const pendingToolCalls = new Map<string, PendingToolCall>()
  const ctx = await createAgentContext(config, options.trace, announcedToolCalls, options.route)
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
      const startedAt = Date.now()
      announcedToolCalls.clear()
      pendingToolCalls.clear()

      const handle = await ctx.agents.create({
        sessionId: SessionId(`web-agent-${randomUUID()}`),
        agentOptions: {
          provider: options.route?.provider ?? PROVIDER,
          model: options.route?.model ?? config.deepseek.model,
        },
      })
      try {
        handle.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
        await handle.agent.whenIdle()

        if (Date.now() - startedAt > 120_000) {
          handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: '时间即将耗尽，立即停止检索，用一句话输出最终答案。' }], source: { kind: 'user' } }))
          await handle.agent.whenIdle()
        }
        let answer = finalAssistantText(ctx, handle.agent.id)
        // 模型把预算全花在 reasoning 上被截断时正文为空：追问两次要求直接给结论。
        for (let attempt = 0; attempt < 2 && answer.trim().length === 0; attempt += 1) {
          handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: '请直接用一句话给出最终答案，不要再展开推理。' }], source: { kind: 'user' } }))
          await handle.agent.whenIdle()
          answer = finalAssistantText(ctx, handle.agent.id)
        }
        // 兜底：交空答案会被平台按格式错误拒收，宁可给低置信度值也要交。
        const safeAnswer = answer.trim().length > 0 ? answer : '未能确定（依据有限，置信度低）'
        return { answer: safeAnswer }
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
