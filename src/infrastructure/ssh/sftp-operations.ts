import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, open, rename, rm, stat as localStat } from 'node:fs/promises'
import { dirname, join, posix, resolve } from 'node:path'
import type { SFTPWrapper, Stats } from 'ssh2'
import type { ConnectionLease } from './connection-manager.ts'
import { OperationScope, releaseChannel } from './operation-scope.ts'
import { SshError, type SshErrorCode } from './ssh-errors.ts'
import type { SshFileStat, SshOperationOptions, SshTransferOptions, SshUploadOptions } from './ssh-types.ts'

const blockBytes = 32 * 1024
const noSuchFile = 2
const permissionDenied = 3

type Callback<T> = (error: Error | undefined | null, value: T) => void

function sftpCall<T>(request: (callback: Callback<T>) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request((error, value) => {
      if (error) reject(error)
      else resolve(value)
    })
  })
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined
}

function checkedPath(path: string): string {
  if (typeof path !== 'string' || !path.length || path.includes('\0')) throw new SshError('INVALID_ARGUMENT')
  return path
}

function remotePath(path: string): string {
  checkedPath(path)
  if (/^[A-Za-z]:[\\/]|^\\\\/.test(path) || path.split('/').includes('..')) throw new SshError('INVALID_ARGUMENT')
  return posix.normalize(path)
}

function remoteFile(path: string): string {
  const file = remotePath(path)
  if (file === '.' || file.endsWith('/')) throw new SshError('INVALID_ARGUMENT')
  return file
}

class SftpSession {
  readonly sftp: SFTPWrapper
  readonly scope: OperationScope
  readonly lease: ConnectionLease

  constructor(sftp: SFTPWrapper, scope: OperationScope, lease: ConnectionLease) {
    this.sftp = sftp
    this.scope = scope
    this.lease = lease
  }

  request<T>(request: (callback: Callback<T>) => void): Promise<T> {
    this.scope.signal.throwIfAborted()
    return this.scope.wait(sftpCall(request))
  }

  async cleanup(work: (scope: OperationScope) => Promise<void>): Promise<void> {
    if (this.lease.signal.aborted) return
    const scope = new OperationScope({}, this.lease, 2_000, 'TRANSFER_TIMEOUT')
    try {
      await work(scope)
    } catch {
      // The original failure takes precedence. If the transport is down the
      // server may retain a staging file, but we never delete the target.
    } finally {
      scope.dispose()
    }
  }
}

async function withSftp<T>(
  lease: ConnectionLease, options: SshOperationOptions, fallback: SshErrorCode,
  work: (session: SftpSession) => Promise<T>,
): Promise<T> {
  const scope = new OperationScope(options, lease, 60_000, 'TRANSFER_TIMEOUT')
  let sftp: SFTPWrapper | undefined
  let opening = false
  let closed = false
  const onError = () => scope.fail('SFTP_FAILED')
  const onClose = () => {
    closed = true
    onError()
  }
  try {
    scope.signal.throwIfAborted()
    const established = sftpCall<SFTPWrapper>((callback) => {
      opening = true
      lease.client.sftp((error, channel) => {
        opening = false
        if (!error) {
          if (scope.signal.aborted) releaseChannel(lease, channel)
          else {
            sftp = channel
            channel.on('error', onError)
            channel.once('end', onError)
            channel.once('close', onClose)
          }
        }
        callback(error, channel)
      })
    })
    return await work(new SftpSession(await scope.wait(established), scope, lease))
  } catch (error) {
    scope.signal.throwIfAborted()
    if (error instanceof SshError) throw error
    const code = errorCode(error)
    if (code === noSuchFile) throw new SshError('REMOTE_NOT_FOUND')
    if (code === permissionDenied || code === 'EACCES' || code === 'EPERM') throw new SshError('PERMISSION_DENIED')
    throw new SshError(fallback)
  } finally {
    scope.dispose()
    if (sftp) {
      if (!closed) releaseChannel(lease, sftp)
      sftp.off('error', onError)
      sftp.off('end', onError)
      sftp.off('close', onClose)
    } else if (opening && scope.signal.aborted) {
      lease.invalidate()
    }
  }
}

function notify(options: SshTransferOptions, bytesTransferred: number, totalBytes: number): void {
  try {
    options.onProgress?.({ bytesTransferred, totalBytes })
  } catch {
    throw new SshError('TRANSFER_CALLBACK_FAILED')
  }
}

async function uploadToRemote(
  session: SftpSession, target: string, source: AsyncIterable<Buffer> | Iterable<Buffer>,
  size: number, options: SshUploadOptions,
): Promise<void> {
  const { sftp, scope } = session
  const temporary = posix.join(posix.dirname(target), '.dsh-ssh-' + randomUUID() + '.part')
  scope.signal.throwIfAborted()
  const opened = sftpCall<Buffer>((callback) => sftp.open(temporary, 'wx', 0o600, callback))
  let handleClosed = false
  let committed = false
  try {
    const handle = await scope.wait(opened)
    let position = 0
    for await (const chunk of source) {
      await session.request<void>((callback) => sftp.write(handle, chunk, 0, chunk.length, position, callback))
      position += chunk.length
      notify(options, position, size)
    }
    if (!position) notify(options, 0, size)
    await session.request<void>((callback) => sftp.close(handle, callback))
    handleClosed = true
    await session.request<void>((callback) => {
      if (options.overwrite) sftp.ext_openssh_rename(temporary, target, callback)
      else sftp.rename(temporary, target, callback)
    })
    committed = true
  } finally {
    if (!committed) {
      await session.cleanup(async (cleanup) => {
        // Only remove a file whose exclusive creation was acknowledged.
        const handle = await cleanup.wait(opened)
        if (!handleClosed) {
          await cleanup.wait(sftpCall<void>((callback) => sftp.close(handle, callback))).catch(() => {})
        }
        cleanup.signal.throwIfAborted()
        await cleanup.wait(sftpCall<void>((callback) => sftp.unlink(temporary, callback)))
      })
    }
  }
}

export function uploadFile(lease: ConnectionLease, local: string, remote: string, options: SshUploadOptions): Promise<void> {
  const target = remoteFile(remote)
  const source = resolve(checkedPath(local))
  return withSftp(lease, options, 'TRANSFER_FAILED', async (session) => {
    const stats = await session.scope.wait(localStat(source))
    if (!stats.isFile()) throw new SshError('TRANSFER_FAILED')
    // Open the local stream on demand so an early remote error has no local stream to drain.
    async function* readFile(): AsyncGenerator<Buffer> {
      yield* createReadStream(source, { highWaterMark: blockBytes, signal: session.scope.signal })
    }
    await uploadToRemote(session, target, readFile(), stats.size, options)
  })
}

function* contentBlocks(content: Buffer) {
  for (let start = 0; start < content.length; start += blockBytes) {
    yield content.subarray(start, start + blockBytes)
  }
}

export function uploadContent(
  lease: ConnectionLease, content: string | Buffer, remote: string, options: SshUploadOptions,
): Promise<void> {
  if (typeof content !== 'string' && !Buffer.isBuffer(content)) throw new SshError('INVALID_ARGUMENT')
  const target = remoteFile(remote)
  return withSftp(lease, options, 'TRANSFER_FAILED', (session) => {
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
    return uploadToRemote(session, target, contentBlocks(bytes), bytes.length, options)
  })
}

export function downloadFile(lease: ConnectionLease, remote: string, local: string, options: SshTransferOptions): Promise<void> {
  const source = remoteFile(remote)
  const target = resolve(checkedPath(local))
  return withSftp(lease, options, 'TRANSFER_FAILED', async (session) => {
    const { sftp, scope } = session
    const handle = await session.request<Buffer>((callback) => sftp.open(source, 'r', callback))
    const stats = await session.request<Stats>((callback) => sftp.fstat(handle, callback))
    if (!stats.isFile()) throw new SshError('TRANSFER_FAILED')
    const directory = await mkdtemp(join(dirname(target), '.dsh-ssh-'))
    try {
      const staging = join(directory, 'download.part')
      const file = await open(staging, 'wx', 0o600)
      try {
        const buffer = Buffer.allocUnsafe(blockBytes)
        let position = 0
        while (true) {
          const count = await session.request<number>((callback) => {
            sftp.read(handle, buffer, 0, buffer.length, position, callback)
          })
          if (!count) break
          scope.signal.throwIfAborted()
          await file.writeFile(buffer.subarray(0, count))
          position += count
          notify(options, position, stats.size)
        }
        if (!position) notify(options, 0, stats.size)
      } finally {
        await file.close()
      }

      await session.request<void>((callback) => sftp.close(handle, callback))
      scope.signal.throwIfAborted()
      await rename(staging, target)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
}

export function makeDirectory(lease: ConnectionLease, path: string, options: SshOperationOptions): Promise<void> {
  const target = remotePath(path)
  return withSftp(lease, options, 'SFTP_FAILED', async (session) => {
    const { sftp } = session
    let prefix = target.startsWith('/') ? '/' : '.'
    for (const component of target.split('/').filter((value) => value && value !== '.')) {
      prefix = posix.join(prefix, component)
      try {
        await session.request<void>((callback) => sftp.mkdir(prefix, callback))
      } catch (error) {
        // Another caller may have created the directory between requests.
        session.scope.signal.throwIfAborted()
        const found = await session.request<Stats>((callback) => sftp.stat(prefix, callback)).catch(() => undefined)
        if (!found?.isDirectory()) throw error
      }
    }
  })
}

export function fileExists(lease: ConnectionLease, path: string, options: SshOperationOptions): Promise<boolean> {
  const target = remotePath(path)
  return withSftp(lease, options, 'SFTP_FAILED', async (session) => {
    try {
      await session.request<Stats>((callback) => session.sftp.stat(target, callback))
      return true
    } catch (error) {
      if (errorCode(error) === noSuchFile) return false
      throw error
    }
  })
}

export function fileStat(lease: ConnectionLease, path: string, options: SshOperationOptions): Promise<SshFileStat> {
  const target = remotePath(path)
  return withSftp(lease, options, 'SFTP_FAILED', async (session) => {
    const stats = await session.request<Stats>((callback) => session.sftp.stat(target, callback))
    const type = stats.isFile() ? 'file' : stats.isDirectory() ? 'directory' : stats.isSymbolicLink() ? 'symlink' : 'other'
    return {
      type, size: stats.size, mode: stats.mode, uid: stats.uid, gid: stats.gid,
      atimeMs: stats.atime * 1_000, mtimeMs: stats.mtime * 1_000,
    }
  })
}
