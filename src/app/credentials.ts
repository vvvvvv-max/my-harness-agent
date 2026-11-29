import type { Context } from '@deepseek-ai/cordis'
import { CredentialProvider, credentialRef } from '@deepseek-ai/dsh-credentials'
import type {
  CredentialInfo,
  CredentialKey,
  CredentialRecord,
  CredentialRecordEntry,
  CredentialRecordInfo,
  CredentialRef,
  ResolvedCredential,
} from '@deepseek-ai/dsh-credentials'
import type { DshConfig } from './config.ts'

/** Credential reference consumed by the DeepSeek API-key provider. */
export const DEEPSEEK_API_KEY_REF = credentialRef('DEEPSEEK_API_KEY')

const SOURCE = 'config.json'

/**
 * Read-only credential provider backed by config.json.
 *
 * The DeepSeek provider resolves a credential reference per request; this
 * provider answers that reference without consulting process environment.
 */
export class ConfigCredentials extends CredentialProvider {
  private readonly values: ReadonlyMap<string, string>

  constructor(ctx: Context, values: Readonly<Record<string, string>>) {
    super(ctx)
    this.values = new Map(
      Object.entries(values)
        .filter(([, value]) => value.trim().length > 0)
        .map(([ref, value]) => [ref, value.trim()]),
    )
  }

  override resolve(ref: CredentialRef): Promise<ResolvedCredential | undefined> {
    const value = this.values.get(ref)
    return Promise.resolve(value === undefined ? undefined : { value, source: SOURCE })
  }

  override describe(ref: CredentialRef): Promise<CredentialInfo> {
    const configured = this.values.has(ref)
    return Promise.resolve({
      configured,
      ...configured ? { source: SOURCE } : {},
      writable: false,
    })
  }

  override set(_ref: CredentialRef, _value: string): Promise<void> {
    return Promise.reject(new Error(`${SOURCE}: credentials are read-only; edit config.json instead`))
  }

  override unset(_ref: CredentialRef): Promise<void> {
    return Promise.reject(new Error(`${SOURCE}: credentials are read-only; edit config.json instead`))
  }

  override readRecord(_key: CredentialKey): Promise<CredentialRecord | undefined> {
    return Promise.resolve(undefined)
  }

  override describeRecord(_key: CredentialKey): Promise<CredentialRecordInfo> {
    return Promise.resolve({ configured: false, writable: false })
  }

  override listRecords(): Promise<readonly CredentialRecordEntry[]> {
    return Promise.resolve([])
  }

  override modifyRecord(
    _key: CredentialKey,
    _mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
  ): Promise<CredentialRecord | undefined> {
    return Promise.reject(new Error(`${SOURCE}: credential records are read-only`))
  }

  override deleteRecord(_key: CredentialKey): Promise<void> {
    return Promise.reject(new Error(`${SOURCE}: credential records are read-only`))
  }
}

/** Map application configuration to credential-reference values. */
export function credentialsForConfig(config: DshConfig): Readonly<Record<string, string>> {
  return { [DEEPSEEK_API_KEY_REF]: config.deepseek.apiKey }
}

/** Create the read-only credentials service backed by config.json. */
export function createConfigCredentials(ctx: Context, config: DshConfig): ConfigCredentials {
  return new ConfigCredentials(ctx, credentialsForConfig(config))
}
