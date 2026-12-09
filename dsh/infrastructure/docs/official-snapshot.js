import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'

const digestPattern = /^[a-f0-9]{64}$/
const htmlLimit = 20 * 1024 * 1024

function within(root, path) {
  const rel = relative(root, path)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

async function readBounded(directory, name, max, signal) {
  const path = join(directory, name)
  if (await realpath(path) !== path || !(await lstat(path)).isFile()) throw new Error('快照必须使用普通本地文件。')
  const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0))
  try {
    const { size } = await handle.stat()
    if (!size || size > max) throw new Error('快照文件为空或超出大小限制。')
    const bytes = Buffer.alloc(size + 1)
    let offset = 0
    while (offset < bytes.length) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== size) throw new Error('读取期间快照文件发生变化。')
    return bytes.subarray(0, offset)
  } finally {
    await handle.close()
  }
}

export function createOfficialSnapshotLookup(parseTutorialHtml) {
  return async (model, { version, section, workspace, snapshot, signal }) => {
    const { directory, htmlSha256 } = snapshot ?? {}
    if (!workspace || !isAbsolute(workspace) || typeof directory !== 'string' || directory.length > 240 ||
        directory.split('/').some((part) => !/^[A-Za-z0-9_.-]+$/.test(part) || part === '.' || part.endsWith('.')) ||
        typeof htmlSha256 !== 'string' || !digestPattern.test(htmlSha256)) {
      throw new Error('请提供当前工作区内的快照目录和有效 HTML SHA-256。')
    }
    try {
      signal?.throwIfAborted()
      const root = await realpath(workspace)
      const expected = join(root, directory)
      if (!within(root, expected) || await realpath(expected) !== expected) throw new Error('快照路径不可重定向到其他位置。')
      const actual = expected
      const decode = new TextDecoder('utf-8', { fatal: true })
      const manifest = JSON.parse(decode.decode(await readBounded(actual, 'snapshot.json', 8192, signal)))
      if (manifest?.schema !== 1 || manifest.model !== model || manifest.version !== version || manifest.htmlSha256 !== htmlSha256 || typeof manifest.url !== 'string') {
        throw new Error('快照的模型、版本或 SHA-256 与请求不一致。')
      }
      const bytes = await readBounded(actual, 'tutorial.html', htmlLimit, signal)
      if (createHash('sha256').update(bytes).digest('hex') !== htmlSha256) throw new Error('快照 HTML 的 SHA-256 不匹配。')
      signal?.throwIfAborted()
      const guide = parseTutorialHtml(model, { version, section, url: manifest.url, html: decode.decode(bytes) })
      return { status: guide.status, selected: guide.selected, htmlSha256 }
    } catch (error) {
      signal?.throwIfAborted()
      if (error.code || error instanceof SyntaxError) throw new Error('无法读取本地官方快照；请核对工作区目录或重新生成快照。')
      throw error
    }
  }
}
