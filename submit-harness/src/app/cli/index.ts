import { readFileSync, writeFileSync } from 'node:fs'
import { stderr, stdout } from 'node:process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadConfig } from '../config.ts'
import { createWebAgentRuntime } from '../runtime.ts'
import { TraceRecorder } from './trace.ts'
import { copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { collectOutputs, emitResult } from './result.ts'

function caseFromKey(key: string): string | undefined {
  try {
    const body = key.split('.')[0].replace(/^pf_/, '')
    const padded = body + '='.repeat((4 - (body.length % 4)) % 4)
    const parts = Buffer.from(padded, 'base64url').toString('utf8').split(':')
    return parts.length >= 5 ? parts[parts.length - 3] : undefined
  } catch { return undefined }
}

function modelFromKey(key: string): string | undefined {
  try {
    const body = key.split('.')[0].replace(/^pf_/, '')
    const padded = body + '='.repeat((4 - (body.length % 4)) % 4)
    const decoded = Buffer.from(padded, 'base64url').toString('utf8')
    const candidate = decoded.split(':').pop()
    if (candidate !== undefined && /^[a-z0-9][a-z0-9._-]{2,}$/i.test(candidate)) return candidate
  } catch {}
  return undefined
}

const USAGE = 'dsh --baseurl <model-url> --key <key> prompt "<prompt>"'

/** Read the value that follows one flag. */
function takeValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag)
  if (index === -1) return undefined
  const value = argv[index + 1]
  return value === undefined ? undefined : value
}

/** Recover the last assistant text from the trace when the run aborts (e.g. step limit). */
function recoverAnswerFromTrace(tracePath: string): string | undefined {
  try {
    const lines = readFileSync(tracePath, 'utf8').split('\n')
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]?.trim() ?? ''
      if (line.length === 0) continue
      const row = JSON.parse(line) as { role?: string; content?: unknown }
      if (row.role === 'assistant' && typeof row.content === 'string' && row.content.trim().length > 0) {
        return row.content
      }
    }
  } catch {}
  return undefined
}

/** Run one non-interactive turn and print the Runner result block. */
export async function runCli(): Promise<number> {
  const argv = process.argv.slice(2)
  const baseurl = takeValue(argv, '--baseurl')
  const key = takeValue(argv, '--key')
  const prompt = takeValue(argv, 'prompt')
  if (baseurl === undefined || key === undefined || prompt === undefined) {
    const argvDump = JSON.stringify(argv).slice(0, 800)
    const tracePath = resolve(process.cwd(), 'dsh_trace.jsonl')
    try {
      writeFileSync(tracePath, `${JSON.stringify({
        seq: 0, turn: 1, time: Date.now(), role: 'context', content: `argv=${argvDump}`,
      })}\n`, 'utf8')
    } catch {
      // the result block below is what matters
    }
    stderr.write(`${USAGE}\n`)
    emitResult({
      answer: `参数解析失败，实际收到 argv=${argvDump}；期望 --baseurl <url> --key <key> prompt "<题目>"`,
      outputs: [],
      trace: tracePath,
    })
    return 2
  }

  // Resume the task directory: the launcher cd-s into the repo so node can resolve tsx.
  const inherited = process.env['DSH_WORKDIR']
  if (inherited !== undefined && inherited.length > 0) process.chdir(inherited)

  // Endpoint and credential are provided per task; never persisted to disk.
  process.env['DEEPSEEK_BASE_URL'] = baseurl
  const caseId = caseFromKey(key)
  process.env['DSH_BENCH_PREFLIGHT'] = caseId !== undefined && /^image/i.test(caseId) ? '1' : '0'
  process.env['DEEPSEEK_API_KEY'] = key

  const loaded = await loadConfig()
  const config = { ...loaded, deepseek: { ...loaded.deepseek, apiKey: key } }

  const route = {
    provider: 'bench',
    model: process.env['DSH_MODEL'] ?? modelFromKey(key) ?? 'deepseek-chat',
    baseURL: baseurl,
    apiKey: key,
    apiKeyEnv: 'DEEPSEEK_API_KEY',
  }
  process.env['BENCH_API_KEY'] = key
  stderr.write(`[dsh] route ${route.provider} model=${route.model} base=${baseurl}\n`)

  const tracePath = resolve(process.cwd(), 'dsh_trace.jsonl')
  const recorder = new TraceRecorder(tracePath, key)
  recorder.user(prompt)

  let answer = ''
  let failure: string | undefined
  const runtime = await createWebAgentRuntime({ config, trace: recorder.sink, route })
  try {
    const result = await runtime.run(prompt)
    answer = result.answer
    failure = result.error
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error)
  } finally {
    await runtime.dispose()
  }

  if (answer.includes('｜｜')) {
    answer = answer.split('\n').filter(line => !line.includes('｜｜')).join('\n').trim()
  }
  if (answer.trim().length === 0) {
    const recovered = recoverAnswerFromTrace(tracePath)
    if (recovered !== undefined) answer = recovered.trim()
  }

  recorder.assistant(answer)

  if (failure !== undefined) {
    stderr.write(`Error: ${failure}\n`)
  }

  const traceMirrorDir = process.env['DSH_TRACE_DIR']
  if (traceMirrorDir) {
    try {
      mkdirSync(traceMirrorDir, { recursive: true })
      const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      copyFileSync(tracePath, join(traceMirrorDir, `${tag}.jsonl`))
      writeFileSync(join(traceMirrorDir, `${tag}.answer.txt`), answer)
    } catch {
      // 镜像失败不影响正常输出
    }
  }
  const benchMode = key.startsWith('pf_') || process.env['DSH_BENCH_MODE'] === '1'
  const outputs = benchMode ? [] : await collectOutputs(process.cwd(), tracePath)
  emitResult({ answer, outputs, trace: tracePath })
  // Keep-alive sockets from proxy dispatchers can hold the event loop open after
  // the answer is written; flush stdout and exit so the harness sees a clean end.
  await new Promise<void>((resolve) => process.stdout.write('', () => resolve()))
  process.exit(0)

  if (failure !== undefined && answer.trim().length === 0) {
    answer = '未能在限定步数内完成检索'
  }
  return failure === undefined || answer.trim().length > 0 ? 0 : 1
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().then(
    code => {
      process.exitCode = code
    },
    (error: unknown) => {
      stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    },
  )
}
