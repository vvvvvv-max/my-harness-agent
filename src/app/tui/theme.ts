import { stdout } from 'node:process'
import { color, colorEnabled } from '../trace.ts'

/** Semantic color surface used by the terminal UI. */
export interface Theme {
  /** Whether ANSI styling is active. */
  readonly enabled: boolean
  /** Frame borders. */
  border(text: string): string
  /** Box titles and product headings. */
  title(text: string): string
  /** User-authored content and prompt marker. */
  user(text: string): string
  /** Assistant-authored content. */
  assistant(text: string): string
  /** Errors and budget warnings. */
  error(text: string): string
  /** Secondary status text. */
  muted(text: string): string
}

/** Create the TUI color palette for one output stream. */
export function createTheme(output: NodeJS.WriteStream = stdout): Theme {
  const enabled = colorEnabled(output)
  return {
    enabled,
    border: text => color('cyan', text, enabled),
    title: text => color('cyan', text, enabled),
    user: text => color('magenta', text, enabled),
    assistant: text => color('green', text, enabled),
    error: text => color('magenta', text, enabled),
    muted: text => color('dim', text, enabled),
  }
}
