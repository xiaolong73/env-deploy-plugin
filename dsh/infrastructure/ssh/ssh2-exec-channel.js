import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { openSshChannel } from './ssh2-operation.js'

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

/** Child-process-style stream, with cancellation that never releases the wire slot early. */
export function execStream(acquire, command, { signal, openTimeout, closeTimeout } = {}) {
  const handle = new EventEmitter()
  handle.stdout = new PassThrough()
  handle.stderr = new PassThrough()
  const stopped = new AbortController()
  const openingSignal = signal ? AbortSignal.any([signal, stopped.signal]) : stopped.signal
  let closeChannel
  let finished = false

  function finish(code, exitSignal, error) {
    if (finished) return
    finished = true
    signal?.removeEventListener('abort', abort)
    handle.stdout.end()
    handle.stderr.end()
    if (error) handle.emit('error', error)
    handle.emit('close', code, exitSignal)
  }

  handle.kill = () => {
    if (finished) return
    stopped.abort()
    closeChannel?.()
    // Notify queued (not yet opened) consumers asynchronously, like child_process.
    queueMicrotask(() => finish(null, null))
  }
  const abort = () => handle.kill()
  signal?.addEventListener('abort', abort, { once: true })

  const line = commandLine(command)
  void openSshChannel(acquire, (client, cb) => client.exec(line, cb), (ch) => {
    ch.unpipe(handle.stdout)
    ch.stderr.unpipe(handle.stderr)
    // ssh2 close can wait for readable 'end'; drain buffered output locally.
    ch.resume()
    ch.stderr.resume()
    ch.close()
  }, {
    signal: openingSignal, openTimeout, closeTimeout,
    describeError: (error) => `下达命令失败：${error.message}`,
    onChannel(ch, close) {
      closeChannel = close
      const onError = (error) => {
        finish(null, null, error)
        close()
      }
      ch.on('error', onError)
      ch.stderr.on('error', onError)
      ch.once('close', (code, exitSignal) => finish(code, exitSignal))
      ch.pipe(handle.stdout)
      ch.stderr.pipe(handle.stderr)
      ch.end()
    },
  }).catch((error) => finish(null, null, openingSignal.aborted ? undefined : error))
  return handle
}

export function execCommand(acquire, command, { timeout = DEFAULT_TIMEOUT_MS, signal, captureResult = false, openTimeout, closeTimeout } = {}) {
  return collectOutput(execStream(acquire, command, { openTimeout, closeTimeout }), { timeout, signal, captureResult })
}
