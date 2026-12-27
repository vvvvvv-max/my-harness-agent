import { stderr, stdout } from 'node:process'

/** ANSI escape codes used by the terminal presentation layer. */
export const ANSI = {
  reset: '\u001b[0m',
  cyan: '\u001b[36m',
  yellow: '\u001b[33m',
  dim: '\u001b[2m',
  magenta: '\u001b[35m',
  green: '\u001b[32m',
} as const

/** Supported semantic color names. */
export type ColorName = keyof typeof ANSI

/** One observable runtime trace event. */
export type TraceEvent =
  | { readonly type: 'tool-start'; readonly tool: string; readonly input?: unknown }
  | { readonly type: 'tool-end'; readonly tool: string; readonly outcome: 'completed' | 'denied'; readonly durationMs?: number }
  | { readonly type: 'budget'; readonly message: string }
  | { readonly type: 'step-limit'; readonly step: number; readonly maxSteps: number }
  | { readonly type: 'assistant-start' }
  | { readonly type: 'assistant-delta'; readonly text: string }
  | { readonly type: 'assistant-end' }

/** Consumer of runtime trace events. */
export type TraceSink = (event: TraceEvent) => void

/** Terminal trace rendering options. */
export interface TerminalTraceOptions {
  /** Destination stream; defaults to stdout. */
  readonly output?: NodeJS.WriteStream
  /** Override color detection, primarily for tests. */
  readonly color?: boolean
  /** Render streamed assistant text in addition to tool events. Defaults to true. */
  readonly assistant?: boolean
}

/** Detect whether a stream should receive ANSI styling. */
export function colorEnabled(output: NodeJS.WriteStream = stdout): boolean {
  return output.isTTY === true && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb'
}

/** Wrap text in one ANSI style when the destination supports it. */
export function color(name: ColorName, text: string, enabled: boolean = colorEnabled()): string {
  return enabled ? `${ANSI[name]}${text}${ANSI.reset}` : text
}

const LOGO = `  ██████╗  ███████╗ ██╗  ██╗
  ██╔══██╗ ██╔════╝ ██║  ██║
  ██║  ██║ ███████╗ ███████║
  ██║  ██║ ╚════██║ ██╔══██║
  ██████╔╝ ███████║ ██║  ██║
  ╚═════╝  ╚══════╝ ╚═╝  ╚═╝`

/** Print the compact startup mark without polluting piped output. */
export function printLogo(output: NodeJS.WriteStream = stdout): void {
  if (output.isTTY !== true) return
  const enabled = colorEnabled(output)
  output.write(`\n${color('cyan', LOGO, enabled)}\n${color('dim', '  DeepSeek Harness · web agent', enabled)}\n\n`)
}

/** Write a completed assistant answer. */
export function writeAnswer(text: string, output: NodeJS.WriteStream = stdout): void {
  output.write(`${color('green', text, colorEnabled(output))}\n`)
}

/** Write a user-facing runtime failure. */
export function writeError(message: string, output: NodeJS.WriteStream = stderr): void {
  output.write(`Error: ${message}\n`)
}

/**
 * Render the registered search tools and `web_fetch` for the startup status line.
 * @param toolNames - Names visible in the runtime's global tool registry.
 * @returns Tool names separated by ` + ` in registration order, or `none` when no web tools are registered.
 */
export function formatReadyTools(toolNames: readonly string[]): string {
  const ready = toolNames.filter(name => name.endsWith('_search') || name === 'web_fetch')
  return ready.length === 0 ? 'none' : ready.join(' + ')
}

/** Render complete tool arguments as one-line JSON without dropping fields. */
function toolInputJson(input: unknown): string {
  if (input === undefined) return ''
  try {
    return JSON.stringify(input)
  } catch (_unserializableInput) {
    return JSON.stringify(String(input))
  }
}

/**
 * Format the start of one tool call for the terminal trace.
 * @param toolName - Registered tool name such as `web_search` or `web_fetch`.
 * @param input - Model-supplied arguments for the call.
 * @returns One trace line naming the tool and its complete JSON arguments.
 */
export function formatToolStart(toolName: string, input?: unknown): string {
  const args = toolInputJson(input)
  return `  ● ${toolName}${args.length === 0 ? '' : ` ${args}`}`
}

/**
 * Format the terminal result line for one tool call.
 * @param toolName - Registered tool name.
 * @param outcome - Whether execution completed or was denied.
 * @param durationMs - Dispatch duration for a completed call, in milliseconds.
 * @returns One compact result line.
 */
export function formatToolEnd(toolName: string, outcome: 'completed' | 'denied', durationMs = 0): string {
  return outcome === 'completed'
    ? `  ▶ ${toolName} · ${Math.max(0, Math.round(durationMs))} ms`
    : `  × ${toolName}`
}

/** Render runtime trace events into a terminal-friendly status stream. */
export function createTerminalTrace(options: TerminalTraceOptions = {}): TraceSink {
  const output = options.output ?? stdout
  const enabled = options.color ?? colorEnabled(output)

  return event => {
    switch (event.type) {
      case 'tool-start':
        output.write(`${color('cyan', formatToolStart(event.tool, event.input), enabled)}\n`)
        break
      case 'tool-end':
        output.write(`${color(event.outcome === 'completed' ? 'green' : 'magenta', formatToolEnd(event.tool, event.outcome, event.durationMs), enabled)}\n`)
        break
      case 'budget':
        output.write(`${color('magenta', `  ! ${event.message}`, enabled)}\n`)
        break
      case 'step-limit':
        output.write(`${color('magenta', `  ! step ${event.step}/${event.maxSteps} exceeded`, enabled)}\n`)
        break
      case 'assistant-delta':
        if (options.assistant !== false) output.write(event.text)
        break
      case 'assistant-start':
      case 'assistant-end':
        break
    }
  }
}
