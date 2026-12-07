import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'

export function assertUnchangedSource(inspected, current) {
  if (!current.isFile() || ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some((key) => current[key] !== inspected[key])) {
    throw new Error('本地源文件已变更，请核对后重新提交上传。')
  }
}

export async function inspectLocalUpload(localPath) {
  if (typeof localPath !== 'string' || localPath.length > 4096 || /[\u0000-\u001f\u007f]/.test(localPath) || !isAbsolute(localPath)) {
    throw new Error('请提供 DSH Host 上本地文件的绝对路径。')
  }
  const path = await realpath(localPath)
  const identity = await stat(path, { bigint: true })
  if (!identity.isFile()) throw new Error('本地上传源必须是普通文件。')
  if (identity.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('本地文件大小超出 SFTP 支持范围。')
  return { path, identity }
}

export async function openLocalUpload({ path, identity }) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    assertUnchangedSource(identity, await file.stat({ bigint: true }))
    return file
  } catch (error) {
    await file.close()
    throw error
  }
}
