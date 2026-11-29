import { stderr, stdin, stdout } from 'node:process'
import { createInterface } from 'node:readline/promises'
import { pathToFileURL } from 'node:url'
import { loadConfig } from '../config.ts'
import { createWebAgentRuntime } from '../runtime.ts'
import { color, formatReadyTools, formatToolEnd, formatToolStart, printLogo, writeError } from '../trace.ts'
import type { TraceSink } from '../trace.ts'
import { LiveBox, renderBox, terminalWidth } from './frame.ts'
import { createTheme } from './theme.ts'
import type { Theme } from './theme.ts'

const USAGE = `Usage: ./dsh

Starts the interactive web-research TUI using config.json.
Commands: /help /status /clear /exit
`

const HELP = `输入自然语言问题开始检索。

/help    显示命令说明
/status  显示当前模型与配置来源
/clear   清空屏幕并重绘状态
/exit    退出 TUI`

function boxWidth(): number {
  return Math.min(terminalWidth(stdout), 100)
}

function printHeader(theme: Theme, model: string, toolNames: readonly string[]): void {
  const content = [
    `model    ${model}`,
    'config   config.json',
    `ready    ${formatReadyTools(toolNames)}`,
    'commands /help · /status · /clear · /exit',
  ].join('\n')
  stdout.write(`${renderBox('WEB RESEARCH', content, { width: boxWidth(), theme })}\n\n`)
}

function printPanel(theme: Theme, title: string, content: string, error = false): void {
  stdout.write(`${renderBox(title, content, {
    width: boxWidth(),
    theme,
    ...error ? { borderColor: theme.error } : {},
  })}\n\n`)
}

interface TuiTrace {
  readonly sink: TraceSink
  beginRun(): void
  endRun(): boolean
}

function createTuiTrace(theme: Theme): TuiTrace {
  let assistantBox: LiveBox | undefined
  let streamed = false

  const sink: TraceSink = event => {
    switch (event.type) {
      case 'assistant-start':
        return
      case 'assistant-delta':
        if (event.text.length === 0) return
        streamed = true
        assistantBox ??= new LiveBox('ASSISTANT', { width: boxWidth(), theme, output: stdout })
        assistantBox.write(event.text)
        return
      case 'assistant-end':
        assistantBox?.close()
        assistantBox = undefined
        return
      case 'tool-start':
        stdout.write(`${color('cyan', formatToolStart(event.tool, event.input), theme.enabled)}\n`)
        return
      case 'tool-end':
        stdout.write(`${color(event.outcome === 'completed' ? 'green' : 'magenta', formatToolEnd(event.tool, event.outcome, event.durationMs), theme.enabled)}\n`)
        return
      case 'budget':
        stdout.write(`${theme.error(`  ! ${event.message}`)}\n`)
        return
      case 'step-limit':
        stdout.write(`${theme.error(`  ! step ${event.step}/${event.maxSteps} exceeded`)}\n`)
        return
    }
  }

  return {
    sink,
    beginRun(): void {
      assistantBox?.close()
      assistantBox = undefined
      streamed = false
    },
    endRun(): boolean {
      assistantBox?.close()
      assistantBox = undefined
      const didStream = streamed
      streamed = false
      return didStream
    },
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Run the interactive web-research TUI until the user exits. */
export async function runTui(): Promise<void> {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    stdout.write(USAGE)
    return
  }
  if (stdin.isTTY !== true || stdout.isTTY !== true) {
    throw new Error('TUI requires an interactive terminal (stdin and stdout must be TTYs)')
  }

  const config = await loadConfig()
  const theme = createTheme(stdout)
  const tuiTrace = createTuiTrace(theme)
  const runtime = await createWebAgentRuntime({ config, trace: tuiTrace.sink })
  printLogo(stdout)
  printHeader(theme, config.deepseek.model, runtime.toolNames)
  const terminal = createInterface({ input: stdin, output: stdout, terminal: true })
  let closing = false

  terminal.on('SIGINT', () => {
    if (closing) return
    closing = true
    stdout.write('\n')
    terminal.close()
  })

  try {
    while (!closing) {
      let input: string
      try {
        input = (await terminal.question(theme.user('You › '))).trim()
      } catch {
        break
      }
      if (input.length === 0) continue

      switch (input.toLowerCase()) {
        case '/exit':
        case '/quit':
          closing = true
          continue
        case '/help':
          printPanel(theme, 'COMMANDS', HELP)
          continue
        case '/status':
          printPanel(theme, 'STATUS', `model    ${config.deepseek.model}\nconfig   config.json\nsession  active`)
          continue
        case '/clear':
          stdout.write('\u001b[2J\u001b[H')
          printHeader(theme, config.deepseek.model, runtime.toolNames)
          continue
      }

      if (input.startsWith('/')) {
        printPanel(theme, 'COMMANDS', `未知命令：${input}\n输入 /help 查看可用命令。`, true)
        continue
      }

      printPanel(theme, 'YOU', input)
      stdout.write(`${theme.muted('Thinking…')}\n`)
      tuiTrace.beginRun()
      try {
        const result = await runtime.run(input)
        const streamed = tuiTrace.endRun()
        if (result.answer.length > 0 && !streamed) printPanel(theme, 'ASSISTANT', result.answer)
        if (result.error !== undefined) printPanel(theme, 'ERROR', result.error, true)
      } catch (error) {
        tuiTrace.endRun()
        printPanel(theme, 'ERROR', errorMessage(error), true)
      }
    }
  } finally {
    closing = true
    terminal.close()
    await runtime.dispose()
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runTui().catch((error: unknown) => {
    writeError(errorMessage(error), stderr)
    process.exitCode = 1
  })
}
