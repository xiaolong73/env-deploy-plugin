import { randomBytes } from 'node:crypto'
import { waitFor } from './ssh2-operation.js'

const bash = 'BASH_ENV= /bin/bash --noprofile --norc -s'
const stdoutLimit = 32 * 1024
const stderrLimit = 8 * 1024
const unknownState = '远端命令状态未知。'

function capture(marker, limit) {
  const stream = { text: '', exitCode: undefined, truncated: false }
  let tail = ''
  function append(text) {
    const available = limit - stream.text.length
    stream.truncated ||= text.length > available
    stream.text += text.slice(0, available)
  }
  return Object.assign(stream, {
    write(chunk) {
      if (stream.exitCode !== undefined) return
      const text = tail + chunk
      const index = text.indexOf(marker)
      if (index !== -1) {
        const end = index + marker.length + 4
        append(text.slice(0, index))
        if (text.length < end) {
          tail = text.slice(index)
          return
        }
        const trailer = text.slice(end - 4, end)
        if (!/^\d{3}\x1f$/.test(trailer)) throw new Error('SSH 命令结束标记无效。')
        stream.exitCode = Number(trailer.slice(0, 3))
        tail = ''
        return
      }
      const safeLength = Math.max(0, text.length - marker.length + 1)
      append(text.slice(0, safeLength))
      tail = text.slice(safeLength)
    },
  })
}

function bindShell(channel, release) {
  let pending
  let ended = false
  let markClosed
  const closed = new Promise((resolve) => { markClosed = resolve })

  function shutdown(reason, closeChannel = true) {
    if (ended) return
    ended = true
    pending?.finish(new Error(`${reason}${unknownState}`))
    if (closeChannel) {
      try { channel.close() } catch { /* The transport can close the channel first. */ }
    }
    release()
    markClosed()
  }

  function receive(source, text) {
    if (!pending) return
    const { stdout, stderr, finish } = pending
    try {
      pending[source].write(text)
    } catch {
      shutdown('SSH 输出协议中断，会话已关闭。')
      return
    }
    if (stdout.exitCode !== undefined && stderr.exitCode !== undefined) {
      finish(undefined, { stdout: stdout.text, stderr: stderr.text, exitCode: stdout.exitCode,
        truncated: stdout.truncated || stderr.truncated })
    }
  }

  channel.setEncoding('utf8').on('data', (text) => receive('stdout', text))
  channel.stderr.setEncoding('utf8').on('data', (text) => receive('stderr', text))
  channel.on('error', () => shutdown('SSH 通道出错，会话已关闭。'))
  channel.stderr.on('error', () => shutdown('SSH 输出流中断，会话已关闭。'))
  channel.once('close', () => shutdown('SSH 远端 Shell 已结束或连接已断开。', false))

  return {
    closed,
    close() { shutdown('SSH 会话已关闭。') },
    async run(command, { signal } = {}) {
      signal?.throwIfAborted()
      if (ended) throw new Error('SSH 会话已关闭。')
      if (pending) throw new Error('该 SSH 会话正在执行命令，请等待结果后继续。')
      const token = `DSH_${randomBytes(16).toString('hex')}`
      const marker = `\x1e${token}:`
      // Run in the same Bash process. A foreground command must not consume the channel's control input.
      const quoted = `'${command.replaceAll("'", "'\\''")}'`
      const input = `builtin eval -- ${quoted} </dev/null\nbuiltin printf '\\036${token}:%03d\\037' "$?"\nbuiltin printf '\\036${token}:000\\037' >&2\n`
      return new Promise((resolve, reject) => {
        const abort = () => shutdown(signal?.reason?.name === 'TimeoutError'
          ? 'SSH 命令超时，会话已关闭。' : 'SSH 命令跟踪已取消，会话已关闭。')
        const finish = (error, result) => {
          pending = undefined
          signal?.removeEventListener('abort', abort)
          if (error) reject(error)
          else resolve(result)
        }
        pending = { stdout: capture(marker, stdoutLimit), stderr: capture(marker, stderrLimit), finish }
        signal?.addEventListener('abort', abort, { once: true })
        try {
          channel.write(input, (error) => { if (error) shutdown('SSH 命令提交中断，会话已关闭。') })
        } catch {
          shutdown('SSH 命令提交中断，会话已关闭。')
        }
      })
    },
  }
}

export async function openShellChannel(lease, { signal } = {}) {
  const opening = lease.client.then((client) => new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    client.exec(bash, (error, channel) => {
      if (error) {
        reject(new Error('无法打开远端 Bash 会话。'))
        return
      }
      const shell = bindShell(channel, lease.release)
      if (signal?.aborted) shell.close()
      resolve(shell)
    })
  }))
  try {
    return await waitFor(opening, signal)
  } catch (error) {
    lease.release()
    throw error
  }
}
