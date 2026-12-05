import type { Buffer } from 'node:buffer'
import type { SshErrorCode } from './ssh-errors.ts'

export type SshAuthentication =
  | { readonly type: 'password'; readonly password: string }
  | { readonly type: 'privateKey'; readonly privateKey: string | Buffer; readonly passphrase?: string }

export interface SshHostConfig {
  readonly hostId: string
  readonly host: string
  readonly port?: number
  readonly username: string
  readonly authentication: SshAuthentication
  /** Trusted OpenSSH SHA256 fingerprints, provisioned through a trusted channel. */
  readonly hostKeyFingerprints: readonly string[]
  readonly connectTimeoutMs?: number
  readonly keepaliveIntervalMs?: number
  readonly keepaliveCountMax?: number
}

export type SshConnectionStatus = 'disconnected' | 'connecting' | 'connected'

/** Strings are trusted shell source. Use the structured form for dynamic arguments. */
export type SshCommand = string | { executable: string; args?: readonly string[] }

export interface SshLogEvent {
  hostId: string
  executionId: string
  timestamp: string
  sequence: number
  stream: 'stdout' | 'stderr'
  content: string
}

export interface SshOperationOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

export interface SshExecOptions extends SshOperationOptions {
  /** Combined limit in raw bytes for both streams. Zero disables capture. */
  maxCaptureBytes?: number
  onStdout?: (event: SshLogEvent) => void | Promise<void>
  onStderr?: (event: SshLogEvent) => void | Promise<void>
}

export interface SshExecResult {
  executionId: string
  exitCode: number | null
  signal: string | null
  stdout: string
  stderr: string
  durationMs: number
  status: 'exited' | 'signaled' | 'unknown'
  truncated: boolean
  /** Local interruption or missing exit information. An observed remote exit takes precedence in status. */
  reason?: SshErrorCode
}

export interface SshTransferProgress {
  bytesTransferred: number
  totalBytes: number
}

export interface SshTransferOptions extends SshOperationOptions {
  onProgress?: (progress: SshTransferProgress) => void
}

export interface SshUploadOptions extends SshTransferOptions {
  /** Atomic replacement requires the OpenSSH posix-rename extension. */
  overwrite?: boolean
}

export interface SshFileStat {
  type: 'file' | 'directory' | 'symlink' | 'other'
  size: number
  mode: number
  uid: number
  gid: number
  atimeMs: number
  mtimeMs: number
}
