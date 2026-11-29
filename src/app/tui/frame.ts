import { stdout } from 'node:process'
import type { Theme } from './theme.ts'

const ANSI_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]/gu

function isZeroWidth(codePoint: number): boolean {
  return codePoint === 0x200d
    || (codePoint >= 0x0300 && codePoint <= 0x036f)
    || (codePoint >= 0xfe00 && codePoint <= 0xfe0f)
}

function isWide(codePoint: number): boolean {
  return codePoint >= 0x1100 && (
    codePoint <= 0x115f
    || codePoint === 0x2329
    || codePoint === 0x232a
    || (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f)
    || (codePoint >= 0xac00 && codePoint <= 0xd7a3)
    || (codePoint >= 0xf900 && codePoint <= 0xfaff)
    || (codePoint >= 0xfe10 && codePoint <= 0xfe19)
    || (codePoint >= 0xfe30 && codePoint <= 0xfe6f)
    || (codePoint >= 0xff00 && codePoint <= 0xff60)
    || (codePoint >= 0xffe0 && codePoint <= 0xffe6)
    || (codePoint >= 0x1f300 && codePoint <= 0x1faff)
  )
}

function codePointWidth(codePoint: number): number {
  if (isZeroWidth(codePoint)) return 0
  return isWide(codePoint) ? 2 : 1
}

/** Remove ANSI styling for width calculations. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '')
}

/** Measure terminal columns, accounting for common East Asian wide characters. */
export function displayWidth(text: string): number {
  let width = 0
  for (const character of stripAnsi(text)) {
    const codePoint = character.codePointAt(0)
    if (codePoint !== undefined) width += codePointWidth(codePoint)
  }
  return width
}

/** Read the usable terminal width with an 80-column fallback. */
export function terminalWidth(output: NodeJS.WriteStream = stdout): number {
  const columns = output.columns
  return columns !== undefined && Number.isInteger(columns) && columns > 0 ? columns : 80
}

function truncateByWidth(text: string, width: number): string {
  let result = ''
  let used = 0
  for (const character of stripAnsi(text)) {
    const codePoint = character.codePointAt(0)
    const characterWidth = codePoint === undefined ? 0 : codePointWidth(codePoint)
    if (used + characterWidth > width) break
    result += character
    used += characterWidth
  }
  return result
}

/** Wrap plain text into lines that fit a display-column width. */
export function wrapText(text: string, width: number): string[] {
  const limit = Math.max(1, Math.floor(width))
  const lines: string[] = []

  for (const paragraph of text.replace(/\r\n?/gu, '\n').split('\n')) {
    if (paragraph.length === 0) {
      lines.push('')
      continue
    }

    let line = ''
    let lineWidth = 0
    for (const character of stripAnsi(paragraph)) {
      const codePoint = character.codePointAt(0)
      const characterWidth = codePoint === undefined ? 0 : codePointWidth(codePoint)
      if (lineWidth > 0 && lineWidth + characterWidth > limit) {
        lines.push(line)
        line = ''
        lineWidth = 0
      }
      line += character
      lineWidth += characterWidth
      if (lineWidth >= limit) {
        lines.push(line)
        line = ''
        lineWidth = 0
      }
    }
    if (line.length > 0) lines.push(line)
  }

  return lines.length === 0 ? [''] : lines
}

/** Box rendering options. */
export interface BoxOptions {
  /** Total box width in terminal columns. */
  readonly width?: number
  /** Theme providing borders and accents. */
  readonly theme: Theme
  /** Optional border override, used for error panels. */
  readonly borderColor?: (text: string) => string
}

/** Render one labeled box with simple rounded borders. */
export function renderBox(title: string, content: string, options: BoxOptions): string {
  const available = Math.max(24, terminalWidth())
  const totalWidth = Math.max(24, Math.min(options.width ?? available, available))
  const innerWidth = Math.max(1, totalWidth - 4)
  const paintBorder = options.borderColor ?? options.theme.border
  const label = truncateByWidth(title, Math.max(1, innerWidth - 2))
  const top = label.length === 0
    ? `╭${'─'.repeat(totalWidth - 2)}╮`
    : `╭─ ${label} ${'─'.repeat(Math.max(0, innerWidth - displayWidth(label) - 1))}╮`
  const body = wrapText(content, innerWidth).map(line =>
    `│ ${line}${' '.repeat(Math.max(0, innerWidth - displayWidth(line)))} │`,
  )
  const bottom = `╰${'─'.repeat(totalWidth - 2)}╯`
  return [paintBorder(top), ...body.map(paintBorder), paintBorder(bottom)].join('\n')
}

/** Streaming box options. */
export interface LiveBoxOptions extends BoxOptions {
  /** Destination stream; defaults to stdout. */
  readonly output?: NodeJS.WriteStream
}

/** Incrementally render one bordered box as text arrives. */
export class LiveBox {
  private readonly output: NodeJS.WriteStream
  private readonly totalWidth: number
  private readonly innerWidth: number
  private readonly top: string
  private readonly bottom: string
  private readonly paintBorder: (text: string) => string
  private opened = false
  private closed = false
  private wroteLine = false
  private line = ''
  private lineWidth = 0

  constructor(title: string, options: LiveBoxOptions) {
    this.output = options.output ?? stdout
    this.paintBorder = options.borderColor ?? options.theme.border
    const available = Math.max(24, terminalWidth(this.output))
    this.totalWidth = Math.max(24, Math.min(options.width ?? available, available))
    this.innerWidth = Math.max(1, this.totalWidth - 4)
    const label = truncateByWidth(title, Math.max(1, this.innerWidth - 2))
    this.top = label.length === 0
      ? `╭${'─'.repeat(this.totalWidth - 2)}╮`
      : `╭─ ${label} ${'─'.repeat(Math.max(0, this.innerWidth - displayWidth(label) - 1))}╮`
    this.bottom = `╰${'─'.repeat(this.totalWidth - 2)}╯`
  }

  private open(): void {
    if (this.opened || this.closed) return
    this.opened = true
    this.output.write(`${this.paintBorder(this.top)}\n`)
  }

  private flushLine(): void {
    if (!this.opened) this.open()
    if (this.closed) return
    const side = this.paintBorder('│')
    this.output.write(`${side} ${this.line}${' '.repeat(Math.max(0, this.innerWidth - this.lineWidth))} ${side}\n`)
    this.line = ''
    this.lineWidth = 0
    this.wroteLine = true
  }

  /** Append streamed text, emitting completed terminal lines immediately. */
  write(text: string): void {
    if (this.closed || text.length === 0) return
    this.open()
    for (const character of stripAnsi(text)) {
      if (character === '\r') continue
      if (character === '\n') {
        this.flushLine()
        continue
      }
      const codePoint = character.codePointAt(0)
      const characterWidth = codePoint === undefined ? 0 : codePointWidth(codePoint)
      if (this.lineWidth > 0 && this.lineWidth + characterWidth > this.innerWidth) this.flushLine()
      this.line += character
      this.lineWidth += characterWidth
      if (this.lineWidth >= this.innerWidth) this.flushLine()
    }
  }

  /** Close the box, flushing any partial final line. */
  close(): void {
    if (this.closed || !this.opened) return
    if (this.line.length > 0 || !this.wroteLine) this.flushLine()
    this.output.write(`${this.paintBorder(this.bottom)}\n`)
    this.closed = true
  }
}
