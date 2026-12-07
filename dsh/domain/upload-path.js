// Validate the same destination at the tool boundary and in both upload backends.
export function uploadDirectory(destination) {
  if (typeof destination !== 'string' || destination.length > 1024 || !destination.startsWith('/')
    || /[\u0000-\u001f\u007f\\]/.test(destination)) {
    throw new Error('请指定远端 Linux 绝对目录，例如 /opt/deploy/scripts。')
  }
  const directory = destination.replace(/\/+$/, '')
  if (!directory || directory.slice(1).split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('目标目录不能是根目录，也不能包含空路径段、. 或 ..。')
  }
  return directory
}

export const uploadFileName = /^[a-z\d][a-z\d_.-]*\.sh$/i

export function remoteUploadFile(path) {
  if (typeof path !== 'string' || path.length > 1024 || !path.startsWith('/')
    || /[\u0000-\u001f\u007f\\]/.test(path)
    || path.slice(1).split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('请提供远端 Linux 文件的绝对路径，例如 /opt/deploy/config.json。')
  }
  return { directory: path.slice(0, path.lastIndexOf('/')) || '/' }
}

/** Files sent over SSH are named relative to the verified destination directory. */
export function validateUploadFiles(files) {
  if (!Array.isArray(files) || !files.length) throw new Error('请提供待上传的文件。')
  const names = new Set()
  for (const { name, body } of files) {
    if (typeof name !== 'string' || !/^[a-z\d][a-z\d_.-]*$/i.test(name) || names.has(name)) {
      throw new Error('上传文件需要唯一且有效的文件名。')
    }
    if (typeof body !== 'string' && !(body instanceof Uint8Array)) throw new Error('上传内容需要为文本或字节数据。')
    names.add(name)
  }
}
