import { defineTool } from '@deepseek-ai/dsh-tools'

export type SearchResult = { title: string; url: string; content: string }

export async function searchWeb(query: string): Promise<SearchResult[]> {
  const apiKey = process.env.TAVILY_API_KEY?.trim()
  if (apiKey === undefined || apiKey.length === 0) throw new Error('TAVILY_API_KEY is required')

  const response = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
  })
  if (!response.ok) throw new Error(`Tavily search failed: ${response.status}`)

  const data = await response.json() as { results?: Array<{ title?: string; url?: string; content?: string; snippet?: string }> }
  return (data.results ?? []).map(result => ({
    title: result.title ?? result.url ?? '',
    url: result.url ?? '',
    content: result.content ?? result.snippet ?? '',
  }))
}

export const webSearchTool = defineTool({
  name: 'web_search',
  description: 'Search the web with Tavily.',
  parameters: { query: { type: 'string', required: true, description: 'The search query.' } },
  output: {
    schema: { type: 'string' },
    render: (_args, text) => [{ type: 'text', text }],
  },
  async execute({ query }) {
    const results = await searchWeb(query)
    return results.map(result => `- [${result.title}](${result.url})\n${result.content}`).join('\n') || 'No results found.'
  },
})
