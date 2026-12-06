import { attachmentSshCredentials } from '../domain/ssh-conversation.js'

export async function readSshAttachment(messages, name, { readAttachment, readSpreadsheet }, signal) {
  const format = typeof name === 'string' && name.match(/\.(txt|csv|xlsx|xls)$/i)?.[1].toLowerCase()
  if (!format || /[/\\]/.test(name)) {
    throw new Error('请传入当前会话中用户上传的 TXT、CSV 或 Excel 附件原文件名。')
  }
  const maxBytes = format === 'txt' ? 64 * 1024 : 1024 * 1024
  const sizeError = `SSH 机器信息附件不能超过 ${format === 'txt' ? '64 KiB' : '1 MiB'}。`
  for (let i = messages.length - 1; i >= 0; i--) {
    const { role, source, content } = messages[i]
    if (role !== 'user' || source?.kind !== 'user') continue
    const files = content.filter((part) => part.type === 'file' && part.attachment?.name === name)
    if (!files.length) continue
    if (files.length !== 1) throw new Error('同一条消息中有多个同名附件。')
    const ref = files[0].attachment
    if (ref.bytes > maxBytes) throw new Error(sizeError)
    const stream = readAttachment?.(ref, signal)
    if (!stream) throw new Error('当前 DSH 环境无法读取会话附件。')

    const chunks = []
    let bytes = 0
    try {
      for await (const chunk of stream) {
        signal?.throwIfAborted()
        bytes += chunk.byteLength
        if (bytes > maxBytes) break
        chunks.push(chunk)
      }
    } catch {
      signal?.throwIfAborted()
      throw new Error('无法读取当前会话中的 SSH 机器信息附件。')
    }
    if (bytes > maxBytes) throw new Error(sizeError)
    const contents = Buffer.concat(chunks)
    if (format !== 'txt') return readSpreadsheet(contents, format)
    let text
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(contents)
    } catch {
      throw new Error('SSH 机器信息附件须使用 UTF-8 编码。')
    }
    return attachmentSshCredentials(text)
  }
  throw new Error('当前会话中找不到用户上传的同名附件。')
}

export async function connectSshTargets(credentials, registerConnection, signal) {
  signal?.throwIfAborted()
  const deadline = AbortSignal.timeout(25000)
  const attempt = signal ? AbortSignal.any([signal, deadline]) : deadline
  const results = await Promise.allSettled(credentials.map(async (endpoint) =>
    registerConnection(endpoint, { signal: attempt })))
  const machines = []
  const failed = []
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      const { id, target, address, port, username } = result.value
      machines.push({ id, target, address, port, username })
    } else {
      const { hostname, port, password } = credentials[index]
      const error = String(result.reason?.message ?? 'SSH 登录失败。').replaceAll(password, '•••')
      failed.push({ hostname, port, error })
    }
  })
  return { machines, failed }
}
