import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { waitFor } from './ssh2-operation.js'

const MAX_OUTPUT = 512 * 1024
const MAX_STDERR = 4096
const DEFAULT_TIMEOUT_MS = 25_000

/** 把远端命令规整成一行：数组按空格拼接，字符串原样使用。 */
function commandLine(command) {
  if (Array.isArray(command)) return command.join(' ')
  return String(command ?? '')
}

function describeFailure(code, stderr) {
  const detail = String(stderr).trim().split('\n').slice(-3).join(' ').slice(0, 300)
  if (/permission denied/i.test(detail)) {
    return new Error(`SSH 登录失败（退出码 ${code}）：账号或口令被拒绝。${detail}`)
  }
  if (/command not found|No such file/i.test(detail)) {
    return new Error(`远端命令不存在（退出码 ${code}）：确认 Ascend 驱动与 npu-smi 已安装。${detail}`)
  }
  return new Error(`远端命令失败（退出码 ${code}）${detail ? `：${detail}` : ''}`)
}

function execOn(client, command, { timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    let settled = false
    let channel = null
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      fn(value)
    }
    const closeChannel = () => {
      try {
        channel?.close()
      } catch {
        // 通道可能已经关闭，忽略。
      }
    }
    const onAbort = () => {
      closeChannel()
      finish(reject, new Error('命令被取消'))
    }
    const timer = setTimeout(() => {
      closeChannel()
      finish(reject, new Error(`命令超时（${timeoutMs} 毫秒）：${command.slice(0, 120)}`))
    }, timeoutMs)
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })

    const onChannel = (error, stream) => {
      if (error) {
        finish(reject, new Error(`下达命令失败：${error.message}`))
        return
      }
      channel = stream
      const onError = (error) => { finish(reject, error); closeChannel() }
      stream.on('error', onError)
      stream.stderr.on('error', onError)
      if (settled) { closeChannel(); return }
      let stdout = ''
      let stderr = ''
      stream.on('data', (chunk) => {
        if (stdout.length < MAX_OUTPUT) stdout += chunk.toString('utf8')
      })
      stream.stderr.on('data', (chunk) => {
        if (stderr.length < MAX_STDERR) stderr += chunk.toString('utf8')
      })
      stream.once('close', (code) => {
        if (code === 0) finish(resolve, stdout)
        else finish(reject, describeFailure(code, stderr))
      })
      stream.end()
    }
    try { client.exec(command, onChannel) } catch (error) { finish(reject, error) }
  })
}

/**
 * 流式执行：日志跟读（tail -F / docker logs --follow）用。
 * 返回与 child_process 同形的句柄：stdout/stderr 可读流、on('error'|'close')、kill()。
 * 与 run() 共用同一条连接，所以跟读不额外建立会话、也不额外付认证成本。
 */
export function execStream(lease, command) {
  const handle = new EventEmitter()
  handle.stdout = new PassThrough()
  handle.stderr = new PassThrough()

  let channel = null
  let stopped = false
  let finished = false
  const closeChannel = () => {
    try {
      channel?.close()
    } catch {
      // 通道可能已关闭
    }
  }
  handle.kill = () => {
    stopped = true
    channel?.unpipe(handle.stdout)
    channel?.stderr.unpipe(handle.stderr)
    closeChannel()
    lease.release()
    handle.stdout.end()
    handle.stderr.end()
  }

  const fail = (error) => {
    lease.release()
    if (stopped || finished) return
    finished = true
    handle.stdout.end()
    handle.stderr.end()
    handle.emit('error', error)
    handle.emit('close', null, null)
  }
  lease.client.then((client) => {
    if (stopped) return
    client.exec(commandLine(command), (error, ch) => {
      if (error) {
        fail(error)
        return
      }
      channel = ch
      const onError = (error) => { fail(error); closeChannel() }
      ch.on('error', onError)
      ch.stderr.on('error', onError)
      if (stopped) {
        closeChannel()
        return
      }
      ch.pipe(handle.stdout)
      ch.stderr.pipe(handle.stderr)
      ch.once('close', (code, signal) => {
        lease.release()
        if (finished) return
        finished = true
        handle.stdout.end()
        handle.stderr.end()
        handle.emit('close', code, signal)
      })
      ch.end()
    })
  }).catch(fail)

  return handle
}

export async function execCommand(lease, command, { timeout = DEFAULT_TIMEOUT_MS, signal } = {}) {
  try {
    const client = await waitFor(lease.client, signal)
    return await execOn(client, commandLine(command), { timeoutMs: timeout, signal })
  } finally {
    lease.release()
  }
}
