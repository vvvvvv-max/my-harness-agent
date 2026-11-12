/** A Tavily-backed `web_search` implementation with a bounded, provider-neutral output. */

import type { Context } from '@deepseek-ai/cordis'
import { truncateWithoutSplittingSurrogatePair } from '@deepseek-ai/dsh-output-retention'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, ToolDefinition } from '@deepseek-ai/dsh-tools'
import { tavily } from '@tavily/core'
import type { TavilyClient, TavilySearchResponse } from '@tavily/core'
import { EXTERNAL_WEB_CONTENT_NOTICE } from './trust.ts'

/** Default hard timeout for one Tavily search request, in milliseconds. */
export const DEFAULT_TAVILY_SEARCH_TIMEOUT_MS = 30_000

/** Maximum characters retained from one Tavily result summary. */
export const TAVILY_SEARCH_SUMMARY_MAX_CHARS = 800

/** Arguments accepted by the Tavily search tool. */
export interface TavilyWebSearchArgs {
  /** The search query. */
  query: string
}

/** One normalized search result returned to the Agent Loop. */
export interface TavilyWebSearchResult {
  /** Source title, or the URL when Tavily omits a title. */
  title: string
  /** Canonical source URL. */
  url: string
  /** Bounded content summary supplied by Tavily. */
  content: string
}

/** Canonical result value of the Tavily search tool. */
export interface TavilyWebSearchOutput {
  /** The normalized query that produced the results. */
  query: string
  /** Normalized Tavily sources. */
  results: TavilyWebSearchResult[]
}

/** Construction options used by the plugin and by network-free tests. */
export interface TavilyWebSearchOptions {
  /** Explicit key; when omitted, `process.env.TAVILY_API_KEY` is read at execution time. */
  apiKey?: string
  /** Hard timeout for one search request in milliseconds. Defaults to 30000. */
  timeoutMs?: number
  /** Injectable Tavily client, primarily for tests. */
  client?: Pick<TavilyClient, 'search'>
}

/** Collapse provider whitespace so each source remains one markdown list item. */
function normalizeText(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

/** Bound a summary without splitting a UTF-16 surrogate pair. */
function truncateSummary(text: string): string {
  const normalized = normalizeText(text)
  if (normalized.length <= TAVILY_SEARCH_SUMMARY_MAX_CHARS) return normalized
  const capped = truncateWithoutSplittingSurrogatePair(normalized, TAVILY_SEARCH_SUMMARY_MAX_CHARS - 1)
  return `${capped.trimEnd()}…`
}

/** Keep a result title from breaking the surrounding markdown link. */
function escapeLinkText(text: string): string {
  return text.replace(/([\\[\]])/gu, '\\$1')
}

/** Render a Tavily result set as a compact markdown search response. */
export function formatTavilySearchOutput(value: TavilyWebSearchOutput): string {
  const sources = value.results.length === 0
    ? 'No results found.'
    : value.results
      .map(result => `- [${escapeLinkText(result.title)}](${result.url}) — ${result.content}`)
      .join('\n')
  return `${EXTERNAL_WEB_CONTENT_NOTICE}\n\nResults for "${value.query}":\n\n${sources}`
}

/** Create the configured Tavily client lazily so the environment is read at call time. */
function createClient(options: TavilyWebSearchOptions): Pick<TavilyClient, 'search'> {
  if (options.client !== undefined) return options.client
  const apiKey = (options.apiKey ?? process.env.TAVILY_API_KEY)?.trim()
  if (apiKey === undefined || apiKey.length === 0) {
    throw new Error('TAVILY_API_KEY is required for web_search')
  }
  return tavily({ apiKey })
}

/** Race a provider promise against a hard deadline and the caller's cancellation signal. */
async function withTimeout<T>(work: Promise<T>, timeoutMs: number, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`web_search timed out after ${timeoutMs}ms`)
      error.name = 'TimeoutError'
      reject(error)
    }, timeoutMs)
  })
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('web_search aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([work, timeout, aborted])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

/** Normalize one Tavily response into the tool's stable model-facing value. */
function normalizeResponse(response: TavilySearchResponse): TavilyWebSearchResult[] {
  return response.results
    .filter(result => result.url.length > 0)
    .map(result => ({
      title: normalizeText(result.title) || result.url,
      url: result.url,
      content: truncateSummary(result.content),
    }))
}

/** Build the Tavily-backed `web_search` definition without registering it. */
export function createTavilyWebSearchTool(options: TavilyWebSearchOptions = {}): ToolDefinition {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TAVILY_SEARCH_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Tavily web_search timeoutMs must be a positive finite number')
  }

  return defineTool({
    name: 'web_search',
    description: 'Search the web with Tavily and return source titles, URLs, and content summaries.',
    parameters: {
      query: {
        type: 'string',
        required: true,
        description: 'The search query.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string', required: true },
          results: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                title: { type: 'string', required: true },
                url: { type: 'string', required: true },
                content: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatTavilySearchOutput(value) }],
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const query = args.query.trim()
      if (query.length === 0) throw new Error('query must be a non-empty string')
      exec.signal.throwIfAborted()
      const client = createClient(options)
      const response = await withTimeout(
        client.search(query, { timeout: timeoutMs / 1000, searchDepth: 'basic' }),
        timeoutMs,
        exec.signal,
      )
      return { query, results: normalizeResponse(response) }
    },
    presentCall: (args): GenericCallView => ({ card: 'generic', title: args.query, kind: 'search', rawInput: args.query }),
  })
}

/** Cordis plugin name for the Tavily search tool. */
export const name = 'tool-web-tavily-search'

/** The search tool only needs the tool registry. */
export const inject = ['tools']

/** Register the Tavily-backed `web_search` tool. */
export function apply(ctx: Context): void {
  ctx.tools.register(createTavilyWebSearchTool())
}

/** Plugin object for loading the Tavily tool through Cordis or a composition. */
export const TavilyWebSearchTool = { name, inject, apply }
