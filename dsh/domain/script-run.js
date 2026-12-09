import { posix } from 'node:path'
import { scriptFileName, uploadDirectory } from './upload-path.js'

export const sources = { weights: '权重下载', image: '镜像拉取', script: '脚本执行' }

export function workspaceScriptPath(path) {
  if (typeof path !== 'string' || /[\\:\x00-\x1f]/.test(path) || path.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('请使用工作区相对路径，例如 deploy/start.sh。')
  }
  return path
}

export function scriptPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || !scriptFileName.test(posix.basename(path)) || path.endsWith('/')) {
    throw new Error('请提供已审阅的远端 Bash 脚本绝对路径。')
  }
  const base = uploadDirectory(posix.dirname(path))
  if (`${base}/${posix.basename(path)}` !== path) throw new Error('请提供无重复斜杠或相对路径段的脚本路径。')
  return path
}
