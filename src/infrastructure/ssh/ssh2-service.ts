import type { Client } from 'ssh2'
import { ConnectionManager } from './connection-manager.ts'
import { execute, shellCommand } from './exec-channel.ts'
import { downloadFile, fileExists, fileStat, makeDirectory, uploadContent, uploadFile } from './sftp-operations.ts'
import type { SshService } from './ssh-service.ts'
import type {
  SshCommand, SshExecOptions, SshHostConfig, SshOperationOptions, SshTransferOptions, SshUploadOptions,
} from './ssh-types.ts'

export class Ssh2Service implements SshService {
  readonly #connections: ConnectionManager

  constructor(createClient?: () => Client) {
    this.#connections = new ConnectionManager(createClient)
  }

  connect(config: SshHostConfig) {
    return this.#connections.connect(config)
  }

  disconnect(hostId: string) {
    this.#connections.disconnect(hostId)
  }

  disconnectAll() {
    this.#connections.disconnectAll()
  }

  testConnection(config: SshHostConfig) {
    return this.#connections.testConnection(config)
  }

  getConnectionStatus(hostId: string) {
    return this.#connections.getConnectionStatus(hostId)
  }

  dispose() {
    this.#connections.dispose()
  }

  async upload(hostId: string, localPath: string, remotePath: string, options: SshUploadOptions = {}) {
    return uploadFile(this.#connections.lease(hostId), localPath, remotePath, options)
  }

  async download(hostId: string, remotePath: string, localPath: string, options: SshTransferOptions = {}) {
    return downloadFile(this.#connections.lease(hostId), remotePath, localPath, options)
  }

  async uploadContent(hostId: string, content: string | Buffer, remotePath: string, options: SshUploadOptions = {}) {
    return uploadContent(this.#connections.lease(hostId), content, remotePath, options)
  }

  async mkdir(hostId: string, remotePath: string, options: SshOperationOptions = {}) {
    return makeDirectory(this.#connections.lease(hostId), remotePath, options)
  }

  async exists(hostId: string, remotePath: string, options: SshOperationOptions = {}) {
    return fileExists(this.#connections.lease(hostId), remotePath, options)
  }

  async stat(hostId: string, remotePath: string, options: SshOperationOptions = {}) {
    return fileStat(this.#connections.lease(hostId), remotePath, options)
  }

  async exec(hostId: string, command: SshCommand, options: SshExecOptions = {}) {
    return execute(this.#connections.lease(hostId), hostId, shellCommand(command), options)
  }

  execStream(hostId: string, command: SshCommand, options?: SshExecOptions) {
    return this.exec(hostId, command, options)
  }
}
