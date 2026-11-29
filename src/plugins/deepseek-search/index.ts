/**
 * DeepSeek native Search API-backed `deepseek_search` tool.
 * @module
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, ToolDefinition } from '@deepseek-ai/dsh-tools'

/** Default DeepSeek Search API endpoint. */
export const DEEPSEEK_SEARCH_ENDPOINT = 'https://api.deepseek.com/v1/tools/search'

/** Default hard timeout for one DeepSeek search request, in milliseconds. */
export const DEFAULT_DEEPSEEK_SEARCH_TIMEOUT_MS = 30_000

/** Number of sources requested from the DeepSeek Search API. */
export const DEEPSEEK_SEARCH_RESULT_COUNT = 10

/** Arguments accepted by the DeepSeek search tool. */
export interface DeepSeekSearchArgs {
  /** The search query. */
  query: string
}

/** One normalized DeepSeek search result returned to the Agent Loop. */
export interface DeepSeekSearchResult {
  /** Source title, or the URL when DeepSeek omits a title. */
  title: string
  /** Canonical source URL. */
  url: string
  /** Short excerpt supplied by DeepSeek. */
  snippet?: string
  /** Longer source summary supplied by DeepSeek. */
  summary?: string
  /** Publication date supplied by DeepSeek, when available. */
  publishedAt?: string
}

/** Canonical result value of the DeepSeek search tool. */
export interface DeepSeekSearchOutput {
  /** The normalized query that produced the results. */
  query: string
  /** Normalized DeepSeek sources. */
  results: DeepSeekSearchResult[]
}

/** True for JSON objects. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Collapse provider whitespace so each result remains one markdown list item. */
function normalizeText(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

/** Return a trimmed non-empty string, or undefined for absent or empty values. */
function optionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = normalizeText(value)
  return normalized.length === 0 ? undefined : normalized
}

/** Keep a result title from breaking the surrounding markdown link. */
function escapeLinkText(text: string): string {
  return text.replace(/([\\[\]])/gu, '\\$1')
}

/** Render a DeepSeek result set as a compact markdown search response. */
export function formatDeepSeekSearchOutput(value: DeepSeekSearchOutput): string {
  const sources = value.results.length === 0
    ? 'No results found.'
    : value.results.map((result) => {
      const detail = result.summary ?? result.snippet
      const line = `- [${escapeLinkText(result.title)}](${result.url})`
      return detail === undefined ? line : `${line} — ${detail}`
    }).join('\n')
  return `Results for "${value.query}":\n\n${sources}`
}

/** Normalize one Search API response into the tool's stable model-facing value. */
function normalizeResponse(value: unknown): DeepSeekSearchResult[] {
  if (!isRecord(value) || !Array.isArray(value.results)) {
    throw new Error('DeepSeek search returned an invalid response: expected a results array')
  }

  return value.results.map((item: unknown) => {
    if (!isRecord(item)) throw new Error('DeepSeek search returned an invalid result entry')
    if (typeof item.url !== 'string' || item.url.trim().length === 0) {
      throw new Error('DeepSeek search returned a result without a URL')
    }

    const url = item.url.trim()
    const title = optionalText(item.title) ?? url
    const snippet = optionalText(item.snippet)
    const summary = optionalText(item.summary)
    const publishedAt = optionalText(item.date)
    return {
      title,
      url,
      ...snippet === undefined ? {} : { snippet },
      ...summary === undefined ? {} : { summary },
      ...publishedAt === undefined ? {} : { publishedAt },
    }
  })
}

/** Read a JSON error body without hiding the original HTTP failure. */
async function readErrorDetail(response: Response): Promise<string> {
  try {
    const body: unknown = await response.json()
    if (isRecord(body)) {
      const error = body.error
      if (isRecord(error) && typeof error.message === 'string') return normalizeText(error.message)
      if (typeof body.message === 'string') return normalizeText(body.message)
    }
  } catch (_invalidErrorBody) {
    // The HTTP status remains the useful diagnostic when the body is not JSON.
  }
  return ''
}

/** Race a request promise against a hard deadline and the caller's cancellation signal. */
async function withTimeout<T>(
  work: Promise<T>, timeoutMs: number, signal: AbortSignal, onTimeout?: (error: Error) => void,
): Promise<T> {
  signal.throwIfAborted()
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`deepseek_search timed out after ${timeoutMs}ms`)
      error.name = 'TimeoutError'
      onTimeout?.(error)
      reject(error)
    }, timeoutMs)
  })
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('deepseek_search aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([work, timeout, aborted])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

/** Ensure a DeepSeek key is present before constructing the tool. */
function requireApiKey(apiKey: string): string {
  const value = apiKey.trim()
  if (value.length === 0) throw new Error('DeepSeek apiKey is required for deepseek_search')
  return value
}

/** Send one native DeepSeek Search API request. */
async function searchDeepSeek(query: string, apiKey: string, timeoutMs: number, signal: AbortSignal): Promise<DeepSeekSearchResult[]> {
  const requestController = new AbortController()
  const abortRequest = () => requestController.abort(signal.reason)
  signal.addEventListener('abort', abortRequest, { once: true })
  let response: Response
  try {
    response = await withTimeout(fetch(DEEPSEEK_SEARCH_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query,
        count: DEEPSEEK_SEARCH_RESULT_COUNT,
        need_content: false,
      }),
      signal: requestController.signal,
    }), timeoutMs, signal, error => requestController.abort(error))
  } finally {
    signal.removeEventListener('abort', abortRequest)
  }

  if (!response.ok) {
    const detail = await readErrorDetail(response)
    throw new Error(`DeepSeek search request failed (HTTP ${response.status})${detail.length === 0 ? '' : `: ${detail}`}`)
  }

  let body: unknown
  try {
    body = await response.json()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`DeepSeek search returned an invalid JSON response: ${detail}`)
  }
  return normalizeResponse(body)
}

/**
 * Build the DeepSeek native Search API-backed `deepseek_search` tool.
 * @param apiKey - DeepSeek API key from config.json.
 * @returns Registry-ready DeepSeek search tool.
 */
export function createDeepSeekSearchTool(apiKey: string): ToolDefinition {
  const key = requireApiKey(apiKey)

  return defineTool({
    name: 'deepseek_search',
    description: 'Search the web with the DeepSeek Search API and return source titles, URLs, snippets, and summaries.',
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
                snippet: { type: 'string' },
                summary: { type: 'string' },
                publishedAt: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatDeepSeekSearchOutput(value) }],
    },
    timeoutMs: DEFAULT_DEEPSEEK_SEARCH_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const query = args.query.trim()
      if (query.length === 0) throw new Error('query must be a non-empty string')
      exec.signal.throwIfAborted()
      const results = await searchDeepSeek(query, key, DEFAULT_DEEPSEEK_SEARCH_TIMEOUT_MS, exec.signal)
      return { query, results }
    },
    presentCall: (args): GenericCallView => ({ card: 'generic', title: args.query, kind: 'search', rawInput: args.query }),
  })
}
