/**
 * Minimal web chat UI for the web-research agent.
 *
 * Reads API keys from config.json. Run from the repository root:
 *   pnpm exec tsx web-server.ts
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { runWebAgent } from './scripts/web-agent-cli.ts'
import { loadConfig } from './src/app/config.ts'

const PORT = 3000
const MAX_BODY_BYTES = 1024 * 1024

const PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Web Agent</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; }
    main { width: min(760px, calc(100vw - 32px)); }
    h1 { margin: 0 0 16px; font-size: 1.4rem; }
    #messages { height: min(60vh, 520px); overflow-y: auto; display: flex; flex-direction: column; gap: 10px; padding: 16px; border: 1px solid color-mix(in srgb, CanvasText 18%, transparent); border-radius: 12px; }
    .message { max-width: 85%; padding: 10px 12px; border-radius: 10px; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.5; }
    .user { align-self: flex-end; background: #2563eb; color: white; }
    .assistant { align-self: flex-start; background: color-mix(in srgb, CanvasText 8%, Canvas); }
    .error { align-self: stretch; background: #fee2e2; color: #991b1b; }
    form { display: flex; gap: 8px; margin-top: 12px; }
    input { flex: 1; min-width: 0; padding: 12px; border: 1px solid color-mix(in srgb, CanvasText 24%, transparent); border-radius: 10px; background: Canvas; color: CanvasText; font: inherit; }
    button { padding: 12px 20px; border: 0; border-radius: 10px; background: #2563eb; color: white; font: inherit; cursor: pointer; }
    button:disabled { cursor: wait; opacity: 0.6; }
  </style>
</head>
<body>
  <main>
    <h1>Web Agent</h1>
    <div id="messages" aria-live="polite"></div>
    <form id="chat-form">
      <input id="prompt" autocomplete="off" placeholder="输入问题，例如：查一下 DeepSeek 最新文档" autofocus>
      <button id="send" type="submit">发送</button>
    </form>
  </main>
  <script>
    const form = document.getElementById('chat-form')
    const input = document.getElementById('prompt')
    const send = document.getElementById('send')
    const messages = document.getElementById('messages')

    function appendMessage(role, text) {
      const item = document.createElement('div')
      item.className = 'message ' + role
      item.textContent = text
      messages.appendChild(item)
      messages.scrollTop = messages.scrollHeight
      return item
    }

    form.addEventListener('submit', async (event) => {
      event.preventDefault()
      const prompt = input.value.trim()
      if (prompt.length === 0) return

      appendMessage('user', prompt)
      input.value = ''
      send.disabled = true
      const pending = appendMessage('assistant', '处理中...')

      try {
        const response = await fetch('/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt }),
        })
        const data = await response.json()
        pending.remove()
        if (!response.ok) throw new Error(data.error || '请求失败')
        appendMessage('assistant', data.answer || 'Agent 没有返回内容。')
      } catch (error) {
        pending.remove()
        appendMessage('error', error instanceof Error ? error.message : String(error))
      } finally {
        send.disabled = false
        input.focus()
      }
    })
  </script>
</body>
</html>`

class RequestError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message)
    this.name = 'RequestError'
  }
}

/** Send a JSON response with no browser caching. */
function sendJson(response: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  })
  response.end(body)
}

/** Read and parse a JSON request body without external dependencies. */
async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let totalBytes = 0
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk)
    totalBytes += buffer.length
    if (totalBytes > MAX_BODY_BYTES) throw new RequestError(413, 'request body is too large')
    chunks.push(buffer)
  }

  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text.length === 0) throw new RequestError(400, 'request body is required')
  try {
    return JSON.parse(text)
  } catch {
    throw new RequestError(400, 'request body must be valid JSON')
  }
}

/** Narrow a parsed JSON value before reading the prompt field. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Extract and validate the prompt from the request payload. */
function parsePrompt(body: unknown): string {
  if (!isRecord(body)) throw new RequestError(400, 'request body must be a JSON object')
  if (typeof body.prompt !== 'string' || body.prompt.trim().length === 0) {
    throw new RequestError(400, 'prompt must be a non-empty string')
  }
  return body.prompt.trim()
}

/** Route one HTTP request to the page or chat endpoint. */
async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://localhost')

  if (request.method === 'GET' && url.pathname === '/') {
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(PAGE),
    })
    response.end(PAGE)
    return
  }

  if (request.method === 'POST' && url.pathname === '/chat') {
    try {
      const prompt = parsePrompt(await readJsonBody(request))
      const result = await runWebAgent(prompt)
      if (result.error !== undefined) {
        sendJson(response, 502, { error: result.error })
      } else if (result.answer.length === 0) {
        sendJson(response, 502, { error: 'Agent returned no response.' })
      } else {
        sendJson(response, 200, { answer: result.answer })
      }
    } catch (error: unknown) {
      if (error instanceof RequestError) {
        sendJson(response, error.statusCode, { error: error.message })
      } else {
        console.error('web-agent request failed:', error)
        sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
      }
    }
    return
  }

  sendJson(response, 404, { error: 'not found' })
}

await loadConfig()

const server = createServer((request, response) => {
  void handleRequest(request, response).catch((error: unknown) => {
    console.error('web-server request failed:', error)
    if (!response.headersSent) sendJson(response, 500, { error: 'internal server error' })
    else response.destroy()
  })
})

server.listen(PORT, () => {
  console.log(`Web Agent listening on http://localhost:${PORT}`)
})
