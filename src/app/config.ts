import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Default model used when config.json omits `deepseek.model`. */
export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-flash'

/** Absolute path to the project-root config.json. */
export const DEFAULT_CONFIG_PATH = resolve(fileURLToPath(new URL('../..', import.meta.url)), 'config.json')

/** DeepSeek runtime settings loaded from config.json. */
export interface DeepSeekConfig {
  readonly apiKey: string
  readonly model: string
}

/** Tavily search settings loaded from config.json. */
export interface TavilyConfig {
  readonly apiKey: string
}

/** Application configuration loaded from config.json. */
export interface DshConfig {
  readonly deepseek: DeepSeekConfig
  readonly tavily: TavilyConfig
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function objectField(record: Record<string, unknown>, field: string, source: string): Record<string, unknown> {
  const value = record[field]
  if (!isRecord(value)) throw new Error(`${source}: "${field}" must be an object`)
  return value
}

function requiredString(record: Record<string, unknown>, field: string, label: string, source: string): string {
  const value = record[field]
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${source}: "${label}" must be a non-empty string`)
  }
  return value.trim()
}

function optionalString(record: Record<string, unknown>, field: string, label: string, source: string): string | undefined {
  const value = record[field]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${source}: "${label}" must be a non-empty string when present`)
  }
  return value.trim()
}

/**
 * Validate one parsed config document without reading the filesystem.
 * @param value - Parsed JSON value.
 * @param source - Diagnostic name for the source document.
 * @returns Validated configuration.
 */
export function parseConfig(value: unknown, source = 'config.json'): DshConfig {
  if (!isRecord(value)) throw new Error(`${source}: top-level value must be an object`)

  const deepseek = objectField(value, 'deepseek', source)
  const tavily = objectField(value, 'tavily', source)

  return {
    deepseek: {
      apiKey: requiredString(deepseek, 'apiKey', 'deepseek.apiKey', source),
      model: optionalString(deepseek, 'model', 'deepseek.model', source) ?? DEFAULT_DEEPSEEK_MODEL,
    },
    tavily: {
      apiKey: requiredString(tavily, 'apiKey', 'tavily.apiKey', source),
    },
  }
}

/**
 * Load and validate the application configuration.
 * @param configPath - Config file path; defaults to the project-root config.json.
 * @returns Validated configuration.
 */
export async function loadConfig(configPath: string = DEFAULT_CONFIG_PATH): Promise<DshConfig> {
  let text: string
  try {
    text = await readFile(configPath, 'utf8')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new Error(`Missing ${configPath}. Copy config.example.json to config.json and fill in the API keys.`)
    }
    throw error
  }

  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`${configPath}: invalid JSON (${detail})`)
  }
  return parseConfig(value, configPath)
}
