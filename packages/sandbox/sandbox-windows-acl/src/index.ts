/**
 * Windows ACL sandbox compatibility surface. Token creation, DACL mutation,
 * and confined spawning are not included; attempts to use them fail closed.
 * @module @deepseek-ai/dsh-sandbox-windows-acl
 */

import { createHash } from 'node:crypto'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'

/** Bundled diagnosis skill name retained for profile composition. */
export const ACL_DIAGNOSIS_SKILL = 'diagnose-windows-sandbox-acl'

/** No-op skill registration retained for compatibility. */
export function registerAclDiagnosisSkill(_ctx: Context): void {}

/** Construction options for the disabled ACL sandbox. */
export interface AclSandboxOptions {
  writableDirs: readonly string[]
  tempDir?: string | null
  writeSid?: string
  tempWriteSid?: string
  mode: 'read-only' | 'workspace-write'
  manageDacls?: boolean
}

/** Per-spawn options retained for compatibility. */
export interface AclSandboxSpawnOptions {
  command: string
  args?: readonly string[]
  cwd?: string
  stdio?: 'pipe' | 'inherit'
  controlFileDescriptor?: 7
}

/** Settled confined child result. */
export interface AclSandboxChildResult {
  stdout: Buffer
  stderr: Buffer
  exitCode: number
}

/** Running confined child handle. */
export interface AclSandboxChild {
  pid: number
  wait(): Promise<AclSandboxChildResult>
}

/** Write-grant placeholder with no DACL side effects. */
export class AclWriteGrant {
  private readonly grantedPaths: string[] = []

  private constructor(readonly writeSid: string) {}

  /**
   * Construct a placeholder grant.
   * @param writeSid - capability SID string.
   * @param _api - ignored native bindings.
   * @returns the placeholder grant.
   */
  static create(writeSid: string, _api?: unknown): AclWriteGrant {
    return new AclWriteGrant(writeSid)
  }

  get paths(): readonly string[] {
    return [...this.grantedPaths]
  }

  /**
   * Record a desired grant without modifying the filesystem.
   * @param path - directory path.
   * @param _standing - whether the grant is intended to outlive the instance.
   */
  add(path: string, _standing = false): void {
    this.grantedPaths.push(path)
  }

  /** Release the placeholder grant. */
  dispose(): void {
    this.grantedPaths.length = 0
  }
}

/** Disabled restricted-token sandbox instance. */
export class AclSandbox {
  readonly writableDirs: string[]
  readonly writeSid: string | undefined
  readonly tempWriteSid: string | undefined
  readonly mode: 'read-only' | 'workspace-write'
  private readonly tempDirOption: string | null | undefined

  constructor(options: AclSandboxOptions) {
    this.mode = options.mode
    this.writableDirs = options.writableDirs.map(directory => resolve(directory))
    this.tempDirOption = options.tempDir
    this.writeSid = options.writeSid
    this.tempWriteSid = options.tempWriteSid
  }

  get tempDir(): string | null | undefined {
    return this.tempDirOption
  }

  /**
   * Fail closed because restricted-token setup is not included.
   * @returns never.
   */
  async init(): Promise<void> {
    throw new Error('sandbox-windows-acl: ACL confinement is disabled in the crawler-focused harness')
  }

  /**
   * Fail closed because confined spawning is not included.
   * @param _options - child process options.
   * @returns never.
   */
  spawn(_options: AclSandboxSpawnOptions): AclSandboxChild {
    throw new Error('sandbox-windows-acl: ACL confinement is disabled in the crawler-focused harness')
  }

  /** Release no native resources. */
  dispose(): void {}
}

/** Return whether `root` contains `candidate`. */
function containsDirectory(root: string, candidate: string): boolean {
  const relation = relative(resolve(root), resolve(candidate))
  return relation === '' || (!isAbsolute(relation) && relation !== '..' && !relation.startsWith(`..${sep}`))
}

/**
 * Reject a temp root inside the workspace.
 * @param workspaceRoot - workspace root.
 * @param tempRoot - candidate temp root.
 */
export function assertTempRootOutsideWorkspace(workspaceRoot: string, tempRoot: string): void {
  if (containsDirectory(workspaceRoot, tempRoot)) {
    throw new Error(`Windows ACL temp root must be outside the workspace: workspace=${workspaceRoot}; temp=${tempRoot}`)
  }
}

/**
 * Reject overlap between writable roots and a private temp directory.
 * @param writableDirs - workspace writable roots.
 * @param tempDir - private temp directory.
 */
export function assertPrivateTempDisjoint(writableDirs: readonly string[], tempDir: string): void {
  for (const writableDir of writableDirs) {
    if (containsDirectory(writableDir, tempDir) || containsDirectory(tempDir, writableDir)) {
      throw new Error(`AclSandbox private temp directory must be disjoint from writable directories: writable=${writableDir}; temp=${tempDir}`)
    }
  }
}

/**
 * Derive a deterministic capability SID for a workspace.
 * @param workspaceRoot - canonical workspace path.
 * @returns SID string.
 */
export function workspaceWriteSid(workspaceRoot: string): string {
  const digest = createHash('sha256').update(workspaceRoot, 'utf8').digest()
  const first = (digest.readUInt32LE(0) % (2 ** 30 - 1)) + 1
  const second = (digest.readUInt32LE(4) % (2 ** 30 - 1)) + 1
  return `S-1-4-${first}-${second}`
}

/**
 * Derive a deterministic capability SID for a private temp directory.
 * @param tempDir - private temp directory path.
 * @returns SID string.
 */
export function tempWriteSid(tempDir: string): string {
  const digest = createHash('sha256').update('temp\0', 'utf8').update(tempDir, 'utf8').digest()
  const first = (digest.readUInt32LE(0) % (2 ** 30 - 1)) + 1
  const second = (digest.readUInt32LE(4) % (2 ** 30 - 1)) + 1
  return `S-1-4-${first}-${second}-1`
}
