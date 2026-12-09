import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open as openFile, rename, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { remoteUploadFile, uploadDirectory, uploadFileName, validateUploadFiles } from '../../domain/upload-path.js'
import { assertUnchangedSource, inspectLocalUpload, openLocalUpload } from './local-upload-source.js'
import { openSshChannel, waitFor } from './ssh2-operation.js'

function openSftp(acquire, options) {
  return openSshChannel(acquire, (client, cb) => client.sftp(cb), (sftp) => sftp.end(), options)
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

/** 通过 SFTP 准备绝对目录并上传，不使用 SFTP 起始目录。overwrite 为真时原子替换同名文件。 */
export async function uploadFiles(acquire, { directory, files, verify = false, overwrite = true }, options = {}) {
  const { signal } = options
  const base = uploadDirectory(directory)
  validateUploadFiles(files)
  const { channel: sftp, close } = await openSftp(acquire, options)
  try {
    const actual = await waitFor(ensureSftpUploadDirectory(sftp, base, signal), signal)
    const uploaded = []
    for (const { name, body, path } of files) {
      const remote = `${base}/${name}`
      if (path !== undefined) {
        const source = await inspectLocalUpload(path)
        const file = await openLocalUpload(source)
        try {
          await transferLocalFile(sftp, file, source.identity, remote, base, signal)
        } finally {
          await file.close()
        }
      } else {
        const data = typeof body === 'string' ? body : Buffer.from(body)
        if (overwrite) {
          const temporary = `${base === '/' ? '' : base}/.dsh-upload-${randomUUID()}`
          try {
            await sftpRequest(sftp, signal, 'writeFile', temporary, data, { flag: 'wx' })
            await publishLocalFile(sftp, temporary, remote, signal)
          } catch (error) {
            const cleanup = AbortSignal.timeout(2000)
            if (!cleanup.aborted) await sftpRequest(sftp, cleanup, 'unlink', temporary).catch(() => {})
            throw error
          }
        } else {
          await sftpRequest(sftp, signal, 'writeFile', remote, data, { flag: 'wx' })
        }
      }
      let digest
      if (verify) {
        const readBack = await sftpRequest(sftp, signal, 'readFile', remote)
        digest = createHash('sha256').update(readBack).digest('hex')
      }
      uploaded.push({ name, ...(verify && { sha256: digest }) })
    }
    return { destination: actual, files: uploaded }
  } finally {
    close()
  }
}

function sftpRequest(sftp, signal, method, ...args) {
  signal?.throwIfAborted()
  const pending = new Promise((resolve, reject) => {
    sftp[method](...args, (error, value) => error ? reject(error) : resolve(value))
  })
  return waitFor(pending, signal)
}

const maxVerificationBytes = 256 * 1024 * 1024

/** Read and hash only the requested regular files; never write on either host. */
export async function inspectRemoteFiles(acquire, { directory, files }, options = {}) {
  const { signal } = options
  const base = uploadDirectory(directory)
  const paths = files.map(({ name }) => {
    if (!uploadFileName.test(name)) throw new Error('远端文件名无效。')
    return `${base}/${name}`
  })
  const { channel: sftp, close } = await openSftp(acquire, options)
  const outcomes = []
  try {
    let path = ''
    for (const segment of base.slice(1).split('/')) {
      path += `/${segment}`
      const attrs = await sftpRequest(sftp, signal, 'lstat', path)
      if (!attrs.isDirectory() || await sftpRequest(sftp, signal, 'realpath', path) !== path) {
        throw new Error('远端分发目录不是普通目录或解析到了其他路径。')
      }
    }
    for (const [index, file] of files.entries()) {
      if (signal?.aborted) break
      try {
        const digest = await digestRemoteFile(sftp, paths[index], signal)
        outcomes.push({ name: file.name, sha256: digest })
      } catch (error) {
        if (signal?.aborted) break
        outcomes.push({ name: file.name, status: missingSftpFile(error) ? 'missing' : 'unreadable' })
      }
    }
    return outcomes
  } catch (error) {
    if (signal?.aborted) return outcomes
    return files.map(({ name }) => ({ name, status: missingSftpFile(error) ? 'missing' : 'unreadable' }))
  } finally {
    close()
  }
}

const missingSftpFile = (error) => error?.code === 2 || error?.code === 'ENOENT' // SSH_FX_NO_SUCH_FILE
const stableRemoteFile = (initial, current) => current.isFile() && current.size === initial.size && current.mtime === initial.mtime

async function digestRemoteFile(sftp, path, signal) {
  const attrs = await sftpRequest(sftp, signal, 'lstat', path)
  if (!attrs.isFile() || !Number.isSafeInteger(attrs.size) || attrs.size < 0 || attrs.size > maxVerificationBytes
    || await sftpRequest(sftp, signal, 'realpath', path) !== path) throw new Error('远端文件不可核验。')
  let handle
  try {
    handle = await sftpRequest(sftp, signal, 'open', path, 'r')
    const before = await sftpRequest(sftp, signal, 'fstat', handle)
    if (!stableRemoteFile(attrs, before)) throw new Error('远端文件在核验期间改变。')
    const hash = createHash('sha256')
    const buffer = Buffer.alloc(64 * 1024)
    let bytes = 0
    for (;;) {
      const length = Math.min(buffer.length, attrs.size - bytes + 1)
      const read = await sftpRequest(sftp, signal, 'read', handle, buffer, 0, length, bytes)
      if (!Number.isSafeInteger(read) || read < 0 || read > length) throw new Error('无法确认远端读取长度。')
      if (read === 0) break
      bytes += read
      if (bytes > attrs.size) throw new Error('远端文件在核验期间改变。')
      hash.update(buffer.subarray(0, read))
    }
    const after = await sftpRequest(sftp, signal, 'fstat', handle)
    const current = await sftpRequest(sftp, signal, 'lstat', path)
    if (bytes !== attrs.size || !stableRemoteFile(attrs, after) || !stableRemoteFile(attrs, current)
      || await sftpRequest(sftp, signal, 'realpath', path) !== path) throw new Error('远端文件在核验期间改变。')
    return hash.digest('hex')
  } finally {
    if (handle) await sftpRequest(sftp, AbortSignal.timeout(2000), 'close', handle).catch(() => {})
  }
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

/** 从远端拉取文件到 DSH Host 本地；先写本地临时文件，成功后替换目标路径。 */
export async function downloadFiles(acquire, { files, overwrite = true }, options = {}) {
  const { signal } = options
  if (!Array.isArray(files) || !files.length) throw new Error('请提供待下载的文件。')
  const { channel: sftp, close } = await openSftp(acquire, options)
  const downloaded = []
  try {
    for (const { from, to } of files) {
      remoteUploadFile(from)
      if (typeof to !== 'string' || !to) throw new Error('本地目标路径不能为空。')
      const attributes = await sftpRequest(sftp, signal, 'stat', from)
      if (!attributes.isFile()) throw new Error(`${from} 不是普通文件。`)
      await mkdir(dirname(to), { recursive: true })
      const temporary = `${to}.dsh-download-${randomUUID()}.tmp`
      const hash = createHash('sha256')
      let bytes = 0
      let handle
      try {
        handle = await sftpRequest(sftp, signal, 'open', from, 'r')
        const output = await openFile(temporary, 'w')
        try {
          const buffer = Buffer.alloc(64 * 1024)
          for (;;) {
            signal?.throwIfAborted()
            const { bytesRead } = await sftpRequest(sftp, signal, 'read', handle, buffer, 0, buffer.length, bytes)
            if (!bytesRead) break
            const chunk = buffer.subarray(0, bytesRead)
            hash.update(chunk)
            await output.write(chunk)
            bytes += bytesRead
          }
        } finally {
          await output.close()
        }
        await publishLocalPath(temporary, to, overwrite)
      } catch (error) {
        const cleanup = AbortSignal.timeout(2000)
        if (!cleanup.aborted) await rm(temporary, { force: true }).catch(() => {})
        throw error
      } finally {
        if (handle) await sftpRequest(sftp, AbortSignal.timeout(2000), 'close', handle).catch(() => {})
      }
      downloaded.push({ from, to, bytes, sha256: hash.digest('hex') })
    }
    return { files: downloaded }
  } finally {
    close()
  }
}

async function publishLocalPath(temporary, target, overwrite) {
  if (!overwrite) {
    // 独占模式：目标已存在就失败，且不留下临时文件。
    const existing = await stat(target).catch(() => null)
    if (existing) throw new Error('本地目标已存在；传 overwrite: true 覆盖，或先删除本地文件。')
  }
  try {
    await rename(temporary, target)
  } catch (error) {
    // Windows 上 rename 不能覆盖已存在的文件，先删除再重命名。
    if (error?.code !== 'EEXIST' && error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error
    await rm(target, { force: true })
    await rename(temporary, target)
  }
}

export async function uploadLocalFile(acquire, { source, remotePath }, options = {}) {
  const { signal } = options
  const { directory } = remoteUploadFile(remotePath)
  signal?.throwIfAborted()
  const file = await openLocalUpload(source)
  try {
    const { channel: sftp, close } = await openSftp(acquire, options)
    try {
      return await transferLocalFile(sftp, file, source.identity, remotePath, directory, signal)
    } finally {
      close()
    }
  } finally {
    await file.close()
  }
}
