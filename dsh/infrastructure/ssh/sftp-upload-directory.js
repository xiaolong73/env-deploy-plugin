import { uploadDirectory } from '../../domain/upload-path.js'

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
