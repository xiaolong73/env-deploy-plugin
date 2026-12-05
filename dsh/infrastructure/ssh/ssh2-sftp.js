import { createHash } from 'node:crypto'
import { uploadDirectory, validateUploadFiles } from '../../domain/upload-path.js'
import { ensureSftpUploadDirectory } from './sftp-upload-directory.js'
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
