/**
 * Minimal web-research agent CLI.
 *
 * Registers the real `web_fetch` and Tavily-backed `web_search` tools, then runs
 * one prompt through the production Agent Loop. The loop is hard-capped at five
 * proposed steps before any sixth model request can be made.
 *
 * Run from the repository root:
 *   DEEPSEEK_API_KEY=... TAVILY_API_KEY=... pnpm web-agent -- "Find and read the DeepSeek docs"
 */

import { randomUUID } from 'node:crypto'
import { stdin, stdout } from 'node:process'
import { createInterface } from 'node:readline/promises'
import { pathToFileURL } from 'node:url'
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
import { applyWebFetchTool } from '../packages/web/tool-web/src/fetch.ts'
import { webSearchTool } from '../src/plugins/web-search/index.ts'
import WebRuntime from '@deepseek-ai/dsh-web'
import * as WebFetchHttp from '@deepseek-ai/dsh-web-fetch-http'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Enforcement notices for the web research agent's tool-call budget. */
    'web-agent-budget': { kind: 'web-agent-budget' }
  }
}

/** Hard upper bound on model/tool steps in one turn. */
export const MAX_AGENT_STEPS = 10

const MAX_WEB_SEARCHES = 1
const MAX_WEB_FETCHES = 2
const WEB_AGENT_TOOL_BUDGET_PROMPT = '你最多只能调用 `web_search` 1 次。最多只能调用 `web_fetch` 抓取 2 个网页。一旦获得了 2 个网页的内容，你必须立刻停止调用任何工具，直接输出最终的中文总结。严禁反复搜索和抓取！'
const FORCE_SUMMARY_INSTRUCTION = '工具预算已耗尽：你已经调用 web_fetch 抓取 2 个网页，当前网页内容已经返回。现在禁止调用任何工具（包括 web_search 和 web_fetch）。立即停止检索，只基于已经获得的网页内容，直接用中文输出最终总结。不要再搜索、抓取、重试或补充资料。'

const PROVIDER = 'deepseek-official'
const DEFAULT_MODEL = 'deepseek-flash'

const ANSI = {
  reset: '\u001b[0m',
  cyan: '\u001b[36m',
  dim: '\u001b[2m',
  magenta: '\u001b[35m',
  green: '\u001b[32m',
} as const

const COLOR_ENABLED = stdout.isTTY === true && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb'
const LOGO = `  ██████╗  ███████╗ ██╗  ██╗
  ██╔══██╗ ██╔════╝ ██║  ██║
  ██║  ██║ ███████╗ ███████║
  ██║  ██║ ╚════██║ ██╔══██║
  ██████╔╝ ███████║ ██║  ██║
  ╚═════╝  ╚══════╝ ╚═╝  ╚═╝`

/** Wrap text in one ANSI color when the terminal supports it. */
function color(code: keyof typeof ANSI, text: string): string {
  return COLOR_ENABLED ? `${ANSI[code]}${text}${ANSI.reset}` : text
}

/** Print the compact startup mark without polluting piped output. */
function printLogo(): void {
  if (stdout.isTTY !== true) return
  stdout.write(`\n${color('cyan', LOGO)}\n${color('dim', '  DeepSeek Harness · web agent')}\n\n`)
}

/** Final text and terminal failure produced by one web-agent turn. */
export interface WebAgentResult {
  /** Text content of the final assistant message. */
  answer: string
  /** Terminal turn failure suitable for user-facing diagnostics. */
  error?: string
}

const USAGE = `Usage: pnpm web-agent -- "<prompt>"
       pnpm web-agent

Without a prompt argument, the CLI reads one line from stdin.
Environment: DEEPSEEK_API_KEY and TAVILY_API_KEY (required), WEB_AGENT_MODEL (optional).
Hard limit: ${MAX_AGENT_STEPS} agent steps per turn.
`

/** Install the pre-step guard that refuses any step above the hard limit. */
export function installMaxStepsGuard(ctx: Context): void {
  ctx.on('agent/pre-step', async ({ step }, next) => {
    if (step > MAX_AGENT_STEPS) {
      throw new Error(`max steps exceeded: the agent attempted step ${step}, but the hard limit is ${MAX_AGENT_STEPS}`)
    }
    return await next()
  })
}

/** Enforce hard web-search and web-fetch budgets for one agent context. */
export function installWebToolBudget(ctx: Context): void {
  const budget = {
    searches: 0,
    fetches: 0,
    exhausted: false,
    searchRestricted: false,
    fetchRestricted: false,
    summaryRequested: false,
  }

  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    if (budget.exhausted) return { kind: 'deny', reason: FORCE_SUMMARY_INSTRUCTION }

    if (exec.name === 'web_search') {
      if (budget.searches >= MAX_WEB_SEARCHES) {
        return { kind: 'deny', reason: 'web_search 调用预算已耗尽（最多 1 次）。禁止再次搜索；如果已有网页内容，立即输出最终中文总结；否则只允许使用 web_fetch 读取具体 URL。' }
      }
      budget.searches += 1
    } else if (exec.name === 'web_fetch') {
      if (budget.fetches >= MAX_WEB_FETCHES) {
        budget.exhausted = true
        return { kind: 'deny', reason: FORCE_SUMMARY_INSTRUCTION }
      }
      budget.fetches += 1
      if (budget.fetches >= MAX_WEB_FETCHES) budget.exhausted = true
    }

    return next()
  })

  ctx.on('tools/post-execute', async (exec, _result, next): Promise<PostToolDecision> => {
    const decision = await next()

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

/** Validate the credentials required by the web-research agent. */
export function assertWebAgentEnvironment(): void {
  if (process.env.DEEPSEEK_API_KEY === undefined || process.env.DEEPSEEK_API_KEY.length === 0) {
    throw new Error('DEEPSEEK_API_KEY is required')
  }
  if (process.env.TAVILY_API_KEY === undefined || process.env.TAVILY_API_KEY.length === 0) {
    throw new Error('TAVILY_API_KEY is required')
  }
}

/** Read one prompt from command-line arguments or an interactive terminal line. */
async function readPrompt(args: string[]): Promise<string> {
  const argument = args.join(' ').trim()
  if (argument.length > 0) return argument
  if (!stdin.isTTY) {
    const piped = await new Promise<string>((resolve) => {
      let text = ''
      stdin.setEncoding('utf8')
      stdin.on('data', (chunk: string) => { text += chunk })
      stdin.once('end', () => { resolve(text) })
    })
    const prompt = piped.trim()
    if (prompt.length === 0) throw new Error('prompt is required')
    return prompt
  }
  const terminal = createInterface({ input: stdin, output: stdout })
  try {
    const prompt = (await terminal.question(`${color('cyan', 'You ›')} ${COLOR_ENABLED ? ANSI.magenta : ''}`)).trim()
    if (prompt.length === 0) throw new Error('prompt is required')
    return prompt
  } finally {
    if (COLOR_ENABLED) stdout.write(ANSI.reset)
    terminal.close()
  }
}

/** Build the dependencies and register only the fetch and Tavily-search web tools. */
async function createAgentContext(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, {
    personaPrefix: `You are a concise web research assistant. Use web_search to discover sources and web_fetch to read a specific URL. Hard tool budget: ${WEB_AGENT_TOOL_BUDGET_PROMPT}`,
  })
  await ctx.plugin(ToolRuntime)
  ctx.tools.register(webSearchTool)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(WebRuntime, { fetchProvider: WebFetchHttp.LOCAL_FETCH_PROVIDER_ID })
  await ctx.plugin(WebFetchHttp)
  applyWebFetchTool(ctx, 30_000, 200_000)
  await ctx.plugin(DeepSeekApiKey, {})
  installMaxStepsGuard(ctx)
  installWebToolBudget(ctx)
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
 * Run one prompt through the web-research agent.
 * @param prompt - User prompt to execute.
 * @returns Final assistant text and any terminal turn error.
 */
export async function runWebAgent(prompt: string): Promise<WebAgentResult> {
  assertWebAgentEnvironment()
  const ctx = await createAgentContext()
  try {
    const agent = await ctx.agentLoop.create(SessionId(`web-agent-${randomUUID()}`), {
      provider: PROVIDER,
      model: process.env.WEB_AGENT_MODEL ?? DEFAULT_MODEL,
    })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }))
    await agent.whenIdle()

    const answer = finalAssistantText(ctx, agent.id)
    const error = finalTurnError(ctx, agent.id)
    return error === undefined ? { answer } : { answer, error }
  } finally {
    await ctx.fiber.dispose()
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter(argument => argument !== '--')
  if (args.includes('--help') || args.includes('-h')) {
    stdout.write(USAGE)
    return
  }
  printLogo()
  const prompt = await readPrompt(args)
  const { answer, error } = await runWebAgent(prompt)
  if (answer.length > 0) stdout.write(`${color('green', answer)}\n`)
  if (error !== undefined) {
    process.stderr.write(`Error: ${error}\n`)
    process.exitCode = 1
  }
  if (answer.length === 0 && error === undefined) {
    process.stderr.write('No assistant response.\n')
    process.exitCode = 1
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
