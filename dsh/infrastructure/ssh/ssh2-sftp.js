import { createHash } from 'node:crypto'
import { uploadDirectory, uploadFileName } from '../../domain/upload-path.js'
import { ensureSftpUploadDirectory } from './sftp-upload-directory.js'
import { waitFor } from './ssh2-operation.js'

/** 通过 SFTP 准备绝对目录并上传，不使用 SFTP 起始目录。 */
export async function uploadScripts(acquire, { directory, files, verify = false }, { signal } = {}) {
  const base = uploadDirectory(directory)
  if (files.some(({ name }) => !uploadFileName.test(name))) throw new Error('无效的脚本名。')
  signal?.throwIfAborted()
  const lease = acquire()
  try {
    const client = await waitFor(lease.client, signal)
    signal?.throwIfAborted()
    const sftp = await new Promise((resolve, reject) => {
      client.sftp((error, session) => (error ? reject(error) : resolve(session)))
    })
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
          sftp.writeFile(remote, body, { flag: 'wx' }, (error) => (error ? reject(error) : resolve()))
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
