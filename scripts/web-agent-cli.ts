/**
 * Minimal web-research agent CLI.
 *
 * Reads configuration from config.json and runs one prompt through the
 * production Agent Loop. Run from the repository root:
 *   pnpm web-agent -- "Find and read the DeepSeek docs"
 */

import { stdin, stdout } from 'node:process'
import { createInterface } from 'node:readline/promises'
import { pathToFileURL } from 'node:url'
import { MAX_AGENT_STEPS, runWebAgent } from '../src/app/runtime.ts'
import { ANSI, color, colorEnabled, createTerminalTrace, printLogo, writeAnswer, writeError } from '../src/app/trace.ts'

export { MAX_AGENT_STEPS, installMaxStepsGuard, installWebToolBudget, runWebAgent } from '../src/app/runtime.ts'
export type { WebAgentResult, WebAgentRuntime, WebAgentRuntimeOptions } from '../src/app/runtime.ts'

const USAGE = `Usage: pnpm web-agent -- "<prompt>"
       pnpm web-agent

Without a prompt argument, the CLI reads one line from stdin.
Config: config.json (deepseek.apiKey, deepseek.model, tavily.apiKey).
Hard limit: ${MAX_AGENT_STEPS} agent steps per turn.
`

/** Read one prompt from command-line arguments or an interactive terminal line. */
async function readPrompt(args: string[]): Promise<string> {
  const argument = args.join(' ').trim()
  if (argument.length > 0) return argument
  if (!stdin.isTTY) {
    const piped = await new Promise<string>((resolve) => {
      let text = ''
      stdin.setEncoding('utf8')
      stdin.on('data', (chunk: string) => { text += chunk })
      stdin.once('end', () => { resolve(text) })
    })
    const prompt = piped.trim()
    if (prompt.length === 0) throw new Error('prompt is required')
    return prompt
  }
  const terminal = createInterface({ input: stdin, output: stdout })
  try {
    const prompt = (await terminal.question(`${color('cyan', 'You ›')} ${colorEnabled() ? ANSI.magenta : ''}`)).trim()
    if (prompt.length === 0) throw new Error('prompt is required')
    return prompt
  } finally {
    if (colorEnabled()) stdout.write(ANSI.reset)
    terminal.close()
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter(argument => argument !== '--')
  if (args.includes('--help') || args.includes('-h')) {
    stdout.write(USAGE)
    return
  }
  printLogo()
  const prompt = await readPrompt(args)
  const { answer, error } = await runWebAgent(prompt, { trace: createTerminalTrace({ assistant: false }) })
  if (answer.length > 0) writeAnswer(answer)
  if (error !== undefined) {
    writeError(error)
    process.exitCode = 1
  }
  if (answer.length === 0 && error === undefined) {
    process.stderr.write('No assistant response.\n')
    process.exitCode = 1
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
