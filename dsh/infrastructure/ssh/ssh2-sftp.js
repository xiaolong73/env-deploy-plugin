import { createHash, randomUUID } from 'node:crypto'
import { remoteUploadFile, uploadDirectory, validateUploadFiles } from '../../domain/upload-path.js'
import { assertUnchangedSource, openLocalUpload } from './local-upload-source.js'
import { waitFor } from './ssh2-operation.js'

function openSftp(client, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    const ready = (error, session) => {
      signal?.removeEventListener('abort', abort)
      if (error) return reject(error)
      if (signal?.aborted) {
        try { session.end() } catch { /* 会话可能已关闭 */ }
        return reject(signal.reason)
      }
      resolve(session)
    }
    signal?.throwIfAborted()
    signal?.addEventListener('abort', abort, { once: true })
    try { client.sftp(ready) } catch (error) { ready(error) }
  })
}

export async function ensureSftpUploadDirectory(sftp, directory, signal) {
  const base = uploadDirectory(directory)
  const call = (method, path) => new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    sftp[method](path, (error, value) => error ? reject(error) : resolve(value))
  })
  let path = ''
  for (const segment of base.slice(1).split('/')) {
    path += `/${segment}`
    try {
      let attrs
      try {
        attrs = await call('lstat', path)
      } catch (error) {
        if (Number(error.code) !== 2) throw error // SSH_FX_NO_SUCH_FILE
        try {
          await call('mkdir', path)
        } catch (creationError) {
          // Another uploader may have created it; accept only a verified directory.
          try { attrs = await call('lstat', path) } catch { throw creationError }
        }
        attrs ??= await call('lstat', path)
      }
      if (!attrs.isDirectory()) throw new Error('不是普通目录（可能是文件或符号链接）')
      if (await call('realpath', path) !== path) throw new Error('目录解析到其他路径')
    } catch (error) {
      signal?.throwIfAborted()
      throw new Error(`无法准备上传目录 ${path}：${error.message}`, { cause: error })
    }
  }
  return base
}

/** 通过 SFTP 准备绝对目录并上传，不使用 SFTP 起始目录。 */
export async function uploadFiles(acquire, { directory, files, verify = false }, { signal } = {}) {
  const base = uploadDirectory(directory)
  validateUploadFiles(files)
  signal?.throwIfAborted()
  const lease = acquire()
  try {
    const client = await waitFor(lease.client, signal)
    signal?.throwIfAborted()
    const sftp = await openSftp(client, signal)
    const abort = () => { try { sftp.end() } catch { /* 会话可能已关闭 */ } }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      signal?.throwIfAborted()
      const actual = await ensureSftpUploadDirectory(sftp, base, signal)
      const uploaded = []
      for (const { name, body } of files) {
        signal?.throwIfAborted()
        const remote = `${base}/${name}`
        await new Promise((resolve, reject) => {
          const data = typeof body === 'string' ? body : Buffer.from(body)
          sftp.writeFile(remote, data, { flag: 'wx' }, (error) => (error ? reject(error) : resolve()))
        })
        let digest
        if (verify) {
          signal?.throwIfAborted()
          const readBack = await new Promise((resolve, reject) => {
            sftp.readFile(remote, (error, data) => (error ? reject(error) : resolve(data)))
          })
          digest = createHash('sha256').update(readBack).digest('hex')
        }
        uploaded.push({ name, ...(verify && { sha256: digest }) })
      }
      return { destination: actual, files: uploaded }
    } finally {
      signal?.removeEventListener('abort', abort)
      try { sftp.end() } catch { /* 会话可能已关闭 */ }
    }
  } finally {
    lease.release()
  }
}

function sftpRequest(sftp, signal, method, ...args) {
  signal?.throwIfAborted()
  const pending = new Promise((resolve, reject) => {
    sftp[method](...args, (error, value) => error ? reject(error) : resolve(value))
  })
  return waitFor(pending, signal)
}

async function publishLocalFile(sftp, temporary, remotePath, signal) {
  if (typeof sftp.ext_openssh_rename === 'function') {
    try {
      await sftpRequest(sftp, signal, 'ext_openssh_rename', temporary, remotePath)
      return
    } catch (error) {
      if (Number(error.code) !== 8 && error.message !== 'Server does not support this extended request') throw error
    }
  }
  // SFTP v3 rename can publish to a new path without removing an existing destination.
  try {
    await sftpRequest(sftp, signal, 'rename', temporary, remotePath)
  } catch (error) {
    signal?.throwIfAborted()
    throw new Error(`远端 SFTP 不支持原子覆盖，文件发布失败：${error.message}`, { cause: error })
  }
}

async function transferLocalFile(sftp, file, identity, remotePath, directory, signal) {
  const temporary = `${directory === '/' ? '' : directory}/.dsh-upload-${randomUUID()}`
  let opened = false
  let handle
  let bytesTransferred = 0
  try {
    if (directory !== '/') await waitFor(ensureSftpUploadDirectory(sftp, directory, signal), signal)
    handle = await sftpRequest(sftp, signal, 'open', temporary, 'wx', 0o600)
    opened = true
    const buffer = Buffer.alloc(64 * 1024)
    const size = Number(identity.size)
    while (bytesTransferred < size) {
      signal?.throwIfAborted()
      const length = Math.min(buffer.length, size - bytesTransferred)
      const { bytesRead } = await file.read(buffer, 0, length, bytesTransferred)
      if (!bytesRead) throw new Error('本地源文件在传输期间缩短。')
      await sftpRequest(sftp, signal, 'write', handle, buffer, 0, bytesRead, bytesTransferred)
      bytesTransferred += bytesRead
    }
    await sftpRequest(sftp, signal, 'close', handle)
    handle = undefined
    assertUnchangedSource(identity, await file.stat({ bigint: true }))
    await publishLocalFile(sftp, temporary, remotePath, signal)
    return bytesTransferred
  } catch (error) {
    if (opened) {
      const cleanup = AbortSignal.timeout(2000)
      if (handle) await sftpRequest(sftp, cleanup, 'close', handle).catch(() => {})
      if (!cleanup.aborted) await sftpRequest(sftp, cleanup, 'unlink', temporary).catch(() => {})
    }
    throw Object.assign(new Error(error?.message ?? String(error), { cause: error }), {
      name: error?.name ?? 'Error', bytesTransferred,
    })
  }
}

export async function uploadLocalFile(acquire, { source, remotePath }, { signal } = {}) {
  const { directory } = remoteUploadFile(remotePath)
  signal?.throwIfAborted()
  const file = await openLocalUpload(source)
  try {
    signal?.throwIfAborted()
    const lease = acquire()
    try {
      const client = await waitFor(lease.client, signal)
      const sftp = await openSftp(client, signal)
      try {
        return await transferLocalFile(sftp, file, source.identity, remotePath, directory, signal)
      } finally {
        try { sftp.end() } catch { /* 会话可能已关闭 */ }
      }
    } finally {
      lease.release()
    }
  } finally {
    await file.close()
  }
}
