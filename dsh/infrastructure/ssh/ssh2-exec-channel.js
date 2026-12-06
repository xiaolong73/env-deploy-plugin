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
    return new Error(`远端命令或文件不存在（退出码 ${code}）${detail ? `：${detail}` : '。'}`)
  }
  return new Error(`远端命令失败（退出码 ${code ?? '未知'}）${detail ? `：${detail}` : ''}`)
}

function collectOutput(handle, { timeout, signal, captureResult }) {
  return new Promise((resolve, reject) => {
    let settled = false
    let stdout = ''
    let stderr = ''
    let truncated = false
    const finish = (error, result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(result)
    }
    const stop = (error) => {
      finish(error)
      handle.kill()
    }
    const onAbort = () => stop(signal.reason)
    const timer = setTimeout(() => stop(new Error(`SSH 命令超时（${timeout} 毫秒）。`)), timeout)
    handle.stdout.setEncoding('utf8').on('data', (chunk) => {
      truncated ||= chunk.length > MAX_OUTPUT - stdout.length
      stdout += chunk.slice(0, MAX_OUTPUT - stdout.length)
    })
    handle.stderr.setEncoding('utf8').on('data', (chunk) => {
      truncated ||= chunk.length > MAX_STDERR - stderr.length
      stderr += chunk.slice(0, MAX_STDERR - stderr.length)
    })
    handle.once('error', finish)
    handle.once('close', (code) => {
      if (captureResult) finish(undefined, { stdout, stderr, exitCode: code ?? null, truncated })
      else finish(code === 0 ? undefined : describeFailure(code, stderr), stdout)
    })
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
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
        fail(new Error(`下达命令失败：${error.message}`, { cause: error }))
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

export async function execCommand(lease, command, { timeout = DEFAULT_TIMEOUT_MS, signal, captureResult = false } = {}) {
  try {
    await waitFor(lease.client, signal)
    signal?.throwIfAborted()
  } catch (error) {
    lease.release()
    throw error
  }
  return collectOutput(execStream(lease, command), { timeout, signal, captureResult })
}
