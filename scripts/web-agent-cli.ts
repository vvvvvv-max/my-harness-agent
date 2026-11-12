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
import { TavilyWebSearchTool } from '@deepseek-ai/dsh-tool-web'
import * as ToolWeb from '@deepseek-ai/dsh-tool-web'
import WebRuntime from '@deepseek-ai/dsh-web'
import * as WebFetchHttp from '@deepseek-ai/dsh-web-fetch-http'

/** Hard upper bound on model/tool steps in one turn. */
export const MAX_AGENT_STEPS = 5

const PROVIDER = 'deepseek-official'
const DEFAULT_MODEL = 'deepseek-flash'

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
    const prompt = (await terminal.question('Prompt> ')).trim()
    if (prompt.length === 0) throw new Error('prompt is required')
    return prompt
  } finally {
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
    personaPrefix: 'You are a concise web research assistant. Use web_search to discover sources and web_fetch to read a specific URL.',
  })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(WebRuntime, { fetchProvider: WebFetchHttp.LOCAL_FETCH_PROVIDER_ID })
  await ctx.plugin(WebFetchHttp)
  await ctx.plugin(ToolWeb, { search: false, fetch: true })
  await ctx.plugin(TavilyWebSearchTool)
  await ctx.plugin(DeepSeekApiKey, {})
  installMaxStepsGuard(ctx)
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

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter(argument => argument !== '--')
  if (args.includes('--help') || args.includes('-h')) {
    stdout.write(USAGE)
    return
  }
  if (process.env.DEEPSEEK_API_KEY === undefined || process.env.DEEPSEEK_API_KEY.length === 0) {
    throw new Error('DEEPSEEK_API_KEY is required')
  }
  if (process.env.TAVILY_API_KEY === undefined || process.env.TAVILY_API_KEY.length === 0) {
    throw new Error('TAVILY_API_KEY is required')
  }

  const prompt = await readPrompt(args)
  const ctx = await createAgentContext()
  try {
    const agent = await ctx.agentLoop.create(SessionId(`web-agent-${randomUUID()}`), {
      provider: PROVIDER,
      model: process.env.WEB_AGENT_MODEL ?? DEFAULT_MODEL,
    })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }))
    await agent.whenIdle()

    const answer = finalAssistantText(ctx, agent.id)
    if (answer.length > 0) stdout.write(`${answer}\n`)
    const failure = finalTurnError(ctx, agent.id)
    if (failure !== undefined) {
      process.stderr.write(`Error: ${failure}\n`)
      process.exitCode = 1
    }
    if (answer.length === 0 && failure === undefined) {
      process.stderr.write('No assistant response.\n')
      process.exitCode = 1
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
