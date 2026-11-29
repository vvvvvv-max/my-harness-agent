/**
 * Minimal web_fetch smoke test. It starts a local HTML fixture, invokes the
 * registered `web_fetch` tool end to end, and checks that the page body was
 * fetched and rendered as Markdown.
 *
 * Run from the repository root:
 *   pnpm exec tsx packages/web/tool-web/scripts/fetch-smoke.ts [url]
 */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import WebRuntime from '@deepseek-ai/dsh-web'
import * as WebFetchHttp from '@deepseek-ai/dsh-web-fetch-http'
import * as ToolWeb from '@deepseek-ai/dsh-tool-web'

const FIXTURE_HTML = `<!doctype html>
<html>
  <head><title>WebFetch smoke test</title></head>
  <body>
    <main>
      <h1>WebFetch smoke test</h1>
      <p>Fetched and converted to <strong>Markdown</strong>.</p>
      <ul><li>first</li><li>second</li></ul>
      <script>throw new Error('must not run or appear')</script>
    </main>
  </body>
</html>`

interface Fixture {
  url: string
  close: () => Promise<void>
}

/** Serve the deterministic HTML fixture on a loopback-only port. */
async function startFixture(): Promise<Fixture> {
  const server: Server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(FIXTURE_HTML)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error === undefined ? resolve() : reject(error))
    }),
  }
}

/** Run one `web_fetch` call through the real registry and HTTP provider. */
async function fetchPage(url: string): Promise<string> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(WebRuntime, { fetchProvider: WebFetchHttp.LOCAL_FETCH_PROVIDER_ID })
  await ctx.plugin(WebFetchHttp)
  const fiber = await ctx.plugin(ToolWeb, { search: false })

  const agent = { id: SessionId('web-fetch-smoke') } as Agent
  await ctx.plugin(Object.assign((inner: Context) => { createScope(inner, agent) }, { inject: ['tools'] }))
  const signal = AbortSignal.timeout(15_000)
  const toolSet = await ctx.tools.resolve({ agent, modelSelection: { provider: 'smoke', model: 'smoke' }, signal })

  try {
    const result = await executeToolFixture(ctx, {
      agent,
      toolSet,
      signal,
      callId: ToolCallId('web-fetch-smoke'),
      name: 'web_fetch',
      arguments: { url },
    })
    const text = result.content.map(block => block.type === 'text' ? block.text : '').join('')
    if (result.isError) throw new Error(text)
    return text
  } finally {
    toolSet.dispose()
    await fiber.dispose()
  }
}

async function main(): Promise<void> {
  const target = process.argv[2]
  const fixture = target === undefined ? await startFixture() : undefined
  try {
    const url = target ?? fixture?.url
    if (url === undefined) throw new Error('smoke fixture did not start')
    const output = await fetchPage(url)
    process.stdout.write(`${output}\n`)

    if (fixture !== undefined) {
      if (!output.includes('Fetched ' + url)) throw new Error('missing fetch status header')
      if (!output.includes('# WebFetch smoke test')) throw new Error('HTML heading was not converted to Markdown')
      if (!output.includes('-   first') || !output.includes('-   second')) throw new Error('HTML list was not converted to Markdown')
      if (output.includes('must not run or appear')) throw new Error('script content leaked into the result')
    }
  } finally {
    await fixture?.close()
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
