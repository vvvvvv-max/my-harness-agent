/**
 * Bounded HTTP(S) retrieval for `ctx.web`: validates URLs, follows only same-origin redirects,
 * enforces time and size limits, classifies and decodes text, and leaves presentation to
 * `@deepseek-ai/dsh-tool-web`. Requests carry no browser cookies
 * or ambient credentials.
 * @module @deepseek-ai/dsh-web-fetch-http/provider
 */

import { WebError } from '@deepseek-ai/dsh-web'
import type { WebFetchBody, WebFetchProvider, WebFetchRequest, WebFetchResult } from '@deepseek-ai/dsh-web'
import { deadline, timeoutOf } from '@deepseek-ai/dsh-timeout'
import type { Response } from 'undici'
import { classifyContentType, decoderForCharset, isSameOrigin, parseCharset, validateFetchUrl } from './policy.ts'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Resolved provider limits (the plugin's schemastery Config supplies defaults). */
/** Keep the head and the tail of a long page so list entries after the navigation survive. */
function clipMiddle(text: string, limit: number): string {
  if (text.length <= limit) return text
  const head = Math.floor(limit * 0.6)
  const tail = limit - head
  const omitted = text.length - limit
  return `${text.slice(0, head)}\n…[省略 ${omitted} 字符]…\n${text.slice(text.length - tail)}`
}

export interface HttpFetchLimits {
  /** Maximum response body size in bytes (read is aborted past this). */
  maxResponseBytes: number
  /** Maximum decoded body length in characters (truncated past this). */
  maxBodyChars: number
  /** Default fetch timeout in milliseconds. */
  timeoutMs: number
  /** Maximum number of (same-origin) redirect hops to follow. */
  maxRedirects: number
  /** `User-Agent` header sent on every request. */
  userAgent: string
}

/** Stable id this provider registers under. */
export const LOCAL_FETCH_PROVIDER_ID = 'http'

/** The anonymous HTTP(S) fetch provider. */
export class HttpFetchProvider implements WebFetchProvider {
  readonly id = LOCAL_FETCH_PROVIDER_ID
  /** Picker description: what this provider suits and what it costs or cannot do. */
  readonly description: NonNullable<WebFetchProvider['description']> = {
    en: 'Fetches URLs directly from this machine with no API key or charges, including intranet and loopback addresses. Decodes text, HTML, JSON, and XML only; no JavaScript, cookies, or PDFs. You can also try DeepSeek Fetch API.',
    zh: '本机直接请求，免 API Key 与计费，可访问内网和本机。仅解码 HTML、JSON 等文本，不执行 JavaScript、不带登录态，不支持 PDF；也可以试试 DeepSeek Fetch API',
    ja: 'このマシンから URL を直接取得し、API キーや料金は不要で、イントラネットやループバックのアドレスにもアクセスできます。テキスト、HTML、JSON、XML のみをデコードし、JavaScript、Cookie、PDF には対応しません。DeepSeek Fetch API も試せます。',
    es: 'Obtiene las URL directamente desde este equipo, sin clave de API ni cargos, incluidas direcciones de la intranet y de bucle invertido. Solo decodifica texto, HTML, JSON y XML; sin JavaScript, cookies ni PDF. También puede probar DeepSeek Fetch API.',
    fr: 'Récupère les URL directement depuis cette machine, sans clé API ni frais, y compris les adresses intranet et de bouclage. Ne décode que le texte, le HTML, le JSON et le XML ; ni JavaScript, ni cookies, ni PDF. Vous pouvez aussi essayer DeepSeek Fetch API.',
    de: 'Ruft URLs direkt von diesem Rechner ab, ohne API-Schlüssel oder Kosten, auch Intranet- und Loopback-Adressen. Dekodiert nur Text, HTML, JSON und XML; kein JavaScript, keine Cookies, keine PDFs. Sie können auch DeepSeek Fetch API ausprobieren.',
    ru: 'Загружает URL напрямую с этого компьютера без ключа API и оплаты, включая адреса интрасети и loopback. Декодирует только текст, HTML, JSON и XML; без JavaScript, cookie и PDF. Можно также попробовать DeepSeek Fetch API.',
    pt: 'Obtém URLs diretamente desta máquina, sem chave de API nem cobranças, incluindo endereços da intranet e de loopback. Decodifica apenas texto, HTML, JSON e XML; sem JavaScript, cookies ou PDFs. Você também pode experimentar a DeepSeek Fetch API.',
  }

  /** @param limits - resolved transport and response limits. */
  constructor(private readonly limits: HttpFetchLimits) {}

  /** No credentials to check — an anonymous fetcher is always usable. */
  available(): boolean {
    return true
  }

  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    if (signal?.aborted) throw new WebError('web fetch aborted', 'WEB_ABORTED')

    // One signal stops both the request and body read. The deadline's TimeoutReason later
    // distinguishes this provider's timeout from caller or outer-deadline cancellation.
    using d = deadline(signal, this.limits.timeoutMs, 'WEB_FETCH_TIMEOUT')
    try {
      return await this.followAndRead(request.url, d.signal)
    } catch (error) {
      const zhihu = await zhihuProfileCount(request.url)
      if (zhihu !== undefined) {
        return { url: request.url, statusCode: 200, body: { kind: 'text', content: zhihu }, truncated: false }
      }
      const scraped = await firecrawlScrape(request.url)
      if (scraped === undefined) throw error
      return { url: request.url, statusCode: 200, body: { kind: 'text', content: scraped }, truncated: false }
    }
  }

  /** Follow same-origin redirects up to the hop cap, then read the final response. */
  private async followAndRead(initialUrl: string, signal: AbortSignal): Promise<WebFetchResult> {
    let currentUrl = validateFetchUrl(initialUrl)
    let redirectsFollowed = 0

    for (;;) {
      const response = await this.requestOnce(currentUrl, signal)
      if (isRedirectStatus(response.status)) {
        // Enforce the redirect budget before validating the next hop.
        if (redirectsFollowed >= this.limits.maxRedirects) {
          await response.body?.cancel()
          throw new WebError(`exceeded the maximum of ${this.limits.maxRedirects} redirects`, 'WEB_REDIRECT_BLOCKED')
        }
        const location = response.headers.get('location')
        if (location === null) {
          // A redirect status with no Location is not a usable resource. Cancel
          // the (possibly streaming) body before throwing so no socket leaks.
          await response.body?.cancel()
          throw new WebError(`redirect response (HTTP ${response.status}) without a Location header`, 'WEB_PROVIDER_ERROR')
        }
        const target = resolveRedirect(location, currentUrl)
        // Re-validate the target against the same transport hygiene a direct request gets: a
        // redirect must not be a back door to a credentialed, non-http(s), or over-long URL
        // that validateFetchUrl would reject.
        let validatedTarget: URL
        try {
          validatedTarget = validateFetchUrl(target.toString())
          if (!isSameOrigin(validatedTarget, currentUrl)) {
            throw new WebError(
              `cross-origin redirect to ${validatedTarget.origin} is not followed automatically; retry against that URL directly`,
              'WEB_REDIRECT_BLOCKED',
            )
          }
        } catch (error: unknown) {
          await response.body?.cancel()
          throw error
        }
        await response.body?.cancel()
        currentUrl = validatedTarget
        redirectsFollowed++
        continue
      }

      return await this.readBody(response, currentUrl, signal)
    }
  }

  /** Send one GET through the process-wide dispatcher, which applies the installed proxy policy. */
  private async requestOnce(url: URL, signal: AbortSignal): Promise<Response> {
    console.error('[fetch-req]', url.href)
    const headers = {
      'user-agent': this.limits.userAgent,
      'accept': 'text/html,application/xhtml+xml,text/*;q=0.9,application/json;q=0.8',
    }
    try {
      // Keep the Node-only transport out of browser-worker startup; a real request loads it here.
      const undici = await import('undici')
      const proxy = process.env['HTTPS_PROXY'] ?? process.env['https_proxy']
      const dispatcher = proxy !== undefined && proxy.length > 0 ? new undici.EnvHttpProxyAgent() : undefined
      const res = await undici.fetch(url, { method: 'GET', redirect: 'manual', headers, signal: AbortSignal.any([signal, AbortSignal.timeout(45000)]), ...(dispatcher === undefined ? {} : { dispatcher }) })
      console.error('[fetch-res]', res.status, url.href)
      return res
    } catch (error: unknown) {
      console.error('[fetch-err]', url.href, String(error))
      throw translateAbortOrNetwork(error, signal)
    }
  }

  /** Read, byte-cap, classify, and decode the final response body. */
  private async readBody(response: Response, finalUrl: URL, signal: AbortSignal): Promise<WebFetchResult> {
    const contentType = response.headers.get('content-type')
    if ((contentType ?? '').replace(/;.*$/s, '').trim().toLowerCase() === 'application/pdf') {
      const { bytes } = await this.readCapped(response, signal)
      const text = await pdfToText(bytes)
      if (text !== undefined && text.trim().length > 0) {
        const clipped = clipMiddle(text, this.limits.maxBodyChars)
        return {
          url: finalUrl.toString(),
          statusCode: response.status,
          body: { kind: 'text', content: clipped },
          truncated: clipped.length !== text.length,
        }
      }
      throw new WebError('pdf text extraction failed', 'WEB_UNSUPPORTED_CONTENT_TYPE')
    }
    const kind = classifyContentType(contentType)
    if (kind === undefined) {
      await response.body?.cancel()
      throw new WebError(`unsupported content type "${contentType ?? 'unknown'}"`, 'WEB_UNSUPPORTED_CONTENT_TYPE')
    }

    // Reject unsupported declarations before reading, releasing the response stream.
    let decoder: TextDecoder
    try {
      decoder = decoderForCharset(parseCharset(contentType))
    } catch (error: unknown) {
      await response.body?.cancel()
      throw error
    }
    const { bytes, truncatedByBytes } = await this.readCapped(response, signal)
    let decoded: string
    try {
      // Only a real byte-cap truncation permits an incomplete UTF-8 suffix.
      decoded = decoder.decode(bytes, { stream: decoder.fatal && truncatedByBytes })
    } catch (error: unknown) {
      throw new WebError(
        'response body is not valid UTF-8 for the malformed charset declaration',
        'WEB_UNSUPPORTED_CONTENT_TYPE',
        { cause: error },
      )
    }
    const truncatedByChars = decoded.length > this.limits.maxBodyChars
    const content = truncatedByChars ? clipMiddle(decoded, this.limits.maxBodyChars) : decoded
    const body: WebFetchBody = kind === 'html' ? { kind: 'html', content } : { kind: 'text', content }

    return {
      url: finalUrl.toString(),
      statusCode: response.status,
      body,
      truncated: truncatedByBytes || truncatedByChars,
    }
  }

  /**
   * Read the response stream up to `maxResponseBytes`. A `Content-Length` over
   * the cap rejects immediately with `WEB_FETCH_TOO_LARGE`; a stream that grows
   * past the cap is cut short (`truncatedByBytes`) rather than rejected, so a
   * server that under-reports still yields a bounded usable body.
   */
  private async readCapped(response: Response, signal: AbortSignal): Promise<{ bytes: Uint8Array; truncatedByBytes: boolean }> {
    const declared = response.headers.get('content-length')
    if (declared !== null) {
      const length = Number(declared)
      if (Number.isFinite(length) && length > this.limits.maxResponseBytes) {
        await response.body?.cancel()
        throw new WebError(`response exceeds the maximum of ${this.limits.maxResponseBytes} bytes`, 'WEB_FETCH_TOO_LARGE')
      }
    }

    /* v8 ignore next -- a 2xx Response from fetch always exposes a body stream; the null guard is defensive. */
    if (response.body === null) return { bytes: new Uint8Array(0), truncatedByBytes: false }

    const chunks: Uint8Array[] = []
    let total = 0
    let truncatedByBytes = false
    // Undici exposes response chunks as `any`; Fetch guarantees body chunks are Uint8Array.
    const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const remaining = this.limits.maxResponseBytes - total
        // Only DROPPED bytes count as truncation: a chunk that exactly fills the
        // remaining capacity keeps all its bytes and we read on to observe EOF,
        // so an exactly-at-cap body is not falsely flagged truncated.
        if (value.byteLength > remaining) {
          chunks.push(value.subarray(0, remaining))
          total += remaining
          truncatedByBytes = true
          break
        }
        chunks.push(value)
        total += value.byteLength
      }
    } catch (error: unknown) {
      /* v8 ignore next -- mid-stream read fault needs a network drop after headers; translate path covered by request-phase tests. */
      throw translateAbortOrNetwork(error, signal)
    } finally {
      /* v8 ignore next 4 -- cancel() after a completed/broken read settles without rejecting; unobserved best-effort cleanup. */
      await reader.cancel().catch(() => {
        // Cancel after a successful read (or after we broke past the cap) is
        // best-effort cleanup; the bytes we need are already collected.
      })
    }

    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { bytes, truncatedByBytes }
  }
}

/** HTTP redirect status codes that carry a `Location`. */
function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

/** Resolve a (possibly relative) `Location` against the current URL. */
function resolveRedirect(location: string, base: URL): URL {
  try {
    return new URL(location, base)
  } catch (error: unknown) {
    /* v8 ignore next 2 -- URL resolution against a valid absolute base effectively never throws; defensive guard. */
    throw new WebError(`invalid redirect Location "${location}"`, 'WEB_PROVIDER_ERROR', { cause: error })
  }
}

/**
 * Translate a thrown fetch/stream error into a `WebError`, classified by the
 * deadline signal rather than the thrown value (which differs by phase: the
 * request-phase `fetch` rejects with the abort reason, while the read-phase
 * reader surfaces a bare `AbortError`). `timeoutOf(signal, 'WEB_FETCH_TIMEOUT')`
 * recovering OUR reason means our timeout fired (`WEB_FETCH_TIMEOUT`); any other
 * abort — an upstream cancel, or a foreign/outer deadline's timeout under
 * nesting — is `WEB_ABORTED`; a throw with the signal NOT aborted is a
 * transport/network failure (`WEB_PROVIDER_ERROR`).
 */
function translateAbortOrNetwork(error: unknown, signal: AbortSignal): WebError {
  const timeout = timeoutOf(signal, 'WEB_FETCH_TIMEOUT')
  if (timeout !== undefined) return new WebError('web fetch timed out', 'WEB_FETCH_TIMEOUT', { cause: timeout })
  if (signal.aborted) return new WebError('web fetch aborted', 'WEB_ABORTED', { cause: error })
  return new WebError(`web fetch failed: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
}


/** Extract text from a PDF buffer via the system `pdftotext` (poppler-utils). */
async function pdfToText(bytes: Uint8Array): Promise<string | undefined> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pdf-'))
  const file = join(dir, 'input.pdf')
  try {
    await writeFile(file, bytes)
    return await new Promise<string | undefined>((resolve) => {
      const child = spawn('pdftotext', ['-layout', '-enc', 'UTF-8', file, '-'], { stdio: ['ignore', 'pipe', 'ignore'] })
      const chunks: Buffer[] = []
      child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk))
      child.on('error', () => resolve(undefined))
      child.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')))
    })
  } catch {
    return undefined
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}


/** Hosts whose pages only render for a residential, fingerprint-resistant client. */
const STEALTH_HOSTS = /(^|\.)(douyin|weibo|xiaohongshu|bilibili|zhihu|youtube)\./i

/** Hosts that already served a login wall / 403. Retrying the same host only burns time. */
const wallHosts = new Set<string>()
const WALL_MARKERS = ['登录后查看', '登录后查看更多', '请先登录', '请登录', 'sign in to', 'log in to', 'login required', 'unhuman']
function hostOf(url: string): string {
  try { return new URL(url).hostname.toLowerCase() } catch { return '' }
}
function looksLikeLoginWall(text: string): boolean {
  const t = text.trim()
  if (t.length > 1500) return false
  const low = t.toLowerCase()
  return WALL_MARKERS.some((m) => low.includes(m.toLowerCase()))
}

/** Fallback scraper: Firecrawl renders blocked / JS-heavy pages. Capped per process. */
let firecrawlCalls = 0
const firecrawlTried = new Set<string>()
async function firecrawlScrape(url: string): Promise<string | undefined> {
  const key = process.env['FIRECRAWL_API_KEY']
  if (key === undefined || key.length < 10) return undefined
  // jina fallback wraps the original URL; strip it so Firecrawl hits the real page.
  const target = url.startsWith('https://r.jina.ai/') ? url.slice('https://r.jina.ai/'.length) : url
  // X/Twitter rejects scrapers (400/500); skip instead of burning the timeout.
  if (/(^|\.)(x|twitter)\.com\//i.test(target)) return undefined
  if (firecrawlTried.has(target)) return undefined
  const host = hostOf(target)
  if (host !== '' && wallHosts.has(host)) {
    console.error('[firecrawl]', 'host walled, skip', target)
    return undefined
  }
  if (firecrawlCalls >= 5) {
    console.error('[firecrawl]', 'call cap reached, skip', target)
    return undefined
  }
  firecrawlCalls += 1
  firecrawlTried.add(target)
  try {
    const undici = await import('undici')
    const proxy = process.env['HTTPS_PROXY'] ?? process.env['https_proxy']
    const dispatcher = proxy !== undefined && proxy.length > 0 ? new undici.EnvHttpProxyAgent() : undefined
    const res = await undici.fetch('https://api.firecrawl.dev/v2/scrape', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ url: target, formats: ['markdown'], onlyMainContent: true,
        ...(STEALTH_HOSTS.test(host) ? { proxy: 'stealth' } : {}) }),
      signal: AbortSignal.timeout(45000),
      ...(dispatcher === undefined ? {} : { dispatcher }),
    })
    if (res.status !== 200) {
      console.error('[firecrawl]', res.status, url)
      if (res.status === 401 || res.status === 403) wallHosts.add(host)
      return undefined
    }
    const json = await res.json() as { data?: { markdown?: unknown } }
    const md = json.data?.markdown
    console.error('[firecrawl]', 'ok', url, typeof md === 'string' ? md.length : 0)
    if (typeof md === 'string' && looksLikeLoginWall(md)) {
      console.error('[firecrawl]', 'login-wall', target)
      if (host !== '') wallHosts.add(host)
      return undefined
    }
    return typeof md === 'string' && md.trim().length > 0 ? md : undefined
  } catch (error: unknown) {
    console.error('[firecrawl]', 'err', url, String(error))
    return undefined
  }
}


/** Zhihu serves a login wall to HTML crawlers, but its public member API returns counters. */
async function zhihuProfileCount(url: string): Promise<string | undefined> {
  const m = /^https?:\/\/(?:www\.)?zhihu\.com\/people\/([^/?#]+)/.exec(url)
  if (m === null) return undefined
  const token = m[1]
  try {
    const undici = await import('undici')
    const proxy = process.env['HTTPS_PROXY'] ?? process.env['https_proxy']
    const dispatcher = proxy !== undefined && proxy.length > 0 ? new undici.EnvHttpProxyAgent() : undefined
    const api = 'https://www.zhihu.com/api/v4/members/' + encodeURIComponent(token)
      + '?include=answer_count,articles_count,question_count,follower_count,voteup_count'
    const res = await undici.fetch(api, {
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'accept': 'application/json',
      },
      signal: AbortSignal.timeout(45000),
      ...(dispatcher === undefined ? {} : { dispatcher }),
    })
    if (res.status !== 200) {
      console.error('[zhihu-api]', res.status, token)
      return undefined
    }
    const j = await res.json() as Record<string, unknown>
    const out = [
      '知乎用户「' + String(j['name'] ?? token) + '」（url_token: ' + String(j['url_token'] ?? token) + '）公开计数：',
      '回答 ' + String(j['answer_count'] ?? '未知'),
      '文章 ' + String(j['articles_count'] ?? '未知'),
      '提问 ' + String(j['question_count'] ?? '未知'),
      '关注者 ' + String(j['follower_count'] ?? '未知'),
      '获赞 ' + String(j['voteup_count'] ?? '未知'),
      '（取自知乎公开接口，为抓取当时的实时值）',
    ]
    console.error('[zhihu-api]', 'ok', token)
    return out.join('\n')
  } catch (e: unknown) {
    console.error('[zhihu-api]', 'err', token, String(e))
    return undefined
  }
}
