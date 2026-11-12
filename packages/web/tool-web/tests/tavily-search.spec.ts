import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { TavilySearchResponse } from '@tavily/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TavilyWebSearchTool, createTavilyWebSearchTool } from '../src/index.ts'

const tavilyMocks = vi.hoisted(() => ({
  search: vi.fn(),
  createClient: vi.fn(),
}))

vi.mock('@tavily/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tavily/core')>()
  return { ...actual, tavily: tavilyMocks.createClient }
})

const signal = new AbortController().signal

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function createContext(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  return ctx
}

function searchResponse(query: string): TavilySearchResponse {
  return {
    query,
    responseTime: 0.1,
    images: [],
    requestId: 'test-request',
    results: [
      {
        title: 'DeepSeek Harness',
        url: 'https://example.com/deepseek-harness',
        content: 'The harness documentation and architecture overview.',
        score: 0.99,
        publishedDate: '2026-01-01',
        id: 'result-1',
      },
      {
        title: 'Tool Development',
        url: 'https://example.com/tool-development',
        content: 'A guide to defining tools, schemas, and agent execution.',
        score: 0.91,
        publishedDate: '2026-01-02',
        id: 'result-2',
      },
    ],
  }
}

describe('Tavily web_search tool', () => {
  it('loads through Cordis with a single-query schema and returns Tavily results', async () => {
    vi.stubEnv('TAVILY_API_KEY', 'tavily-test-key')
    tavilyMocks.createClient.mockReturnValue({ search: tavilyMocks.search })
    tavilyMocks.search.mockResolvedValue(searchResponse('deepseek harness tools'))

    const ctx = await createContext()
    const fiber = await ctx.plugin(TavilyWebSearchTool)

    const schema = ctx.tools.schemas().find(candidate => candidate.name === 'web_search')
    expect(schema).toBeDefined()
    const parameters = schema!.parameters as {
      type: string
      properties: Record<string, unknown>
      required: string[]
    }
    expect(parameters.type).toBe('object')
    expect(Object.keys(parameters.properties)).toEqual(['query'])
    expect(parameters.properties.query).toMatchObject({ type: 'string' })
    expect(parameters.required).toEqual(['query'])

    const result = await executeToolFixture(ctx, {
      callId: ToolCallId('tavily-search'),
      name: 'web_search',
      arguments: { query: '  deepseek harness tools  ' },
      signal,
    })

    expect(result.isError).toBe(false)
    const text = result.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(text).toContain('Results for "deepseek harness tools"')
    expect(text).toContain('[DeepSeek Harness](https://example.com/deepseek-harness)')
    expect(text).toContain('The harness documentation and architecture overview.')
    expect(text).toContain('[Tool Development](https://example.com/tool-development)')
    expect(tavilyMocks.createClient).toHaveBeenCalledWith({ apiKey: 'tavily-test-key' })
    expect(tavilyMocks.search).toHaveBeenCalledWith('deepseek harness tools', { timeout: 30, searchDepth: 'basic' })

    await fiber.dispose()
    expect(ctx.tools.schemas().some(candidate => candidate.name === 'web_search')).toBe(false)
  })

  it('reports a clear error when TAVILY_API_KEY is missing', async () => {
    vi.stubEnv('TAVILY_API_KEY', '')

    const ctx = await createContext()
    const fiber = await ctx.plugin(TavilyWebSearchTool)

    const result = await executeToolFixture(ctx, {
      callId: ToolCallId('tavily-missing-key'),
      name: 'web_search',
      arguments: { query: 'deepseek harness' },
      signal,
    })

    expect(result.isError).toBe(true)
    expect(result.content.map(block => block.type === 'text' ? block.text : '').join('')).toContain('TAVILY_API_KEY is required')
    expect(tavilyMocks.createClient).not.toHaveBeenCalled()

    await fiber.dispose()
  })

  it('enforces the local hard timeout around a stalled provider call', async () => {
    const stalledSearch = vi.fn(() => new Promise<TavilySearchResponse>(() => {}))
    const ctx = await createContext()
    const fiber = await ctx.plugin({
      name: 'tavily-search-timeout-test',
      inject: ['tools'],
      apply(inner: Context) {
        inner.tools.register(createTavilyWebSearchTool({ client: { search: stalledSearch }, timeoutMs: 20 }))
      },
    })

    const result = await executeToolFixture(ctx, {
      callId: ToolCallId('tavily-timeout'),
      name: 'web_search',
      arguments: { query: 'timeout test' },
      signal,
    })

    expect(result.isError).toBe(true)
    expect(result.content.map(block => block.type === 'text' ? block.text : '').join('')).toContain('web_search timed out after 20ms')
    expect(stalledSearch).toHaveBeenCalledOnce()

    await fiber.dispose()
  })
})
