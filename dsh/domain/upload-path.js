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

/** 上传文件名只限制为安全的单段文件名，不限制扩展名。 */
export const uploadFileName = /^[a-z\d][a-z\d_.-]{0,127}$/i

/** 需要通过 bash 执行的脚本仍然只接受 .sh 后缀。 */
export const scriptFileName = /^[a-z\d][a-z\d_.-]*\.sh$/i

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
  for (const { name, body, path } of files) {
    if (typeof name !== 'string' || !uploadFileName.test(name) || names.has(name)) {
      throw new Error('上传文件需要唯一且有效的文件名（不含路径分隔符）。')
    }
    if (path === undefined) {
      if (typeof body !== 'string' && !(body instanceof Uint8Array)) throw new Error('上传内容需要为文本、字节数据或本地文件路径。')
    } else if (typeof path !== 'string' || !path || body !== undefined) {
      throw new Error('每个文件的 path 与 body 只能二选一。')
    }
    names.add(name)
  }
}

/** 从本地绝对路径推导远端文件名（Windows 与 POSIX 分隔符都接受）。 */
export function localUploadName(path) {
  const base = typeof path === 'string' ? path.split(/[\\/]/).pop() : ''
  if (typeof base !== 'string' || !uploadFileName.test(base)) {
    throw new Error('无法从本地路径推导合法的远端文件名，请显式提供 name。')
  }
  return base
}
