import type { Buffer } from 'node:buffer'
import type {
  SshCommand, SshConnectionStatus, SshExecOptions, SshExecResult, SshFileStat,
  SshHostConfig, SshOperationOptions, SshTransferOptions, SshUploadOptions,
} from './ssh-types.ts'

export const sshServiceKey = 'modelDeploymentSsh'

/** Host-only SSH operations on explicitly connected hosts. */
export interface SshService {
  connect(config: SshHostConfig): Promise<void>
  disconnect(hostId: string): void
  disconnectAll(): void
  /** Probe with a fresh session and release it without changing the shared connection. */
  testConnection(config: SshHostConfig): Promise<void>
  getConnectionStatus(hostId: string): SshConnectionStatus

  upload(hostId: string, localPath: string, remotePath: string, options?: SshUploadOptions): Promise<void>
  download(hostId: string, remotePath: string, localPath: string, options?: SshTransferOptions): Promise<void>
  uploadContent(hostId: string, content: string | Buffer, remotePath: string, options?: SshUploadOptions): Promise<void>
  mkdir(hostId: string, remotePath: string, options?: SshOperationOptions): Promise<void>
  exists(hostId: string, remotePath: string, options?: SshOperationOptions): Promise<boolean>
  /** Like POSIX stat, follows the final symbolic link. */
  stat(hostId: string, remotePath: string, options?: SshOperationOptions): Promise<SshFileStat>

  exec(hostId: string, command: SshCommand, options?: SshExecOptions): Promise<SshExecResult>
  execStream(hostId: string, command: SshCommand, options?: SshExecOptions): Promise<SshExecResult>
}
