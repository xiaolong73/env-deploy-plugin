import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { redact } from './log-watch.js'
import { sources } from '../domain/script-run.js'


const active = (run) => ['connecting', 'running'].includes(run.status)
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'"
const MAX_LINES = 60
export const MAX_ACTIVE_SCRIPT_RUNS = 16
const MAX_RUNS = MAX_ACTIVE_SCRIPT_RUNS
const MAX_SESSIONS = 64
const TTL = 24 * 60 * 60 * 1000
const runState = ({ target, path, kind, port, stage, taskId, planVersion, id, status, startedAt, finishedAt, exitCode }) => ({
  runId: id, target, path, kind, status, startedAt,
  ...(port !== undefined && { port }), ...(stage !== undefined && { stage }),
  ...(taskId !== undefined && { taskId, planVersion }), ...(finishedAt !== undefined && { finishedAt }),
  ...(exitCode !== undefined && { exitCode }),
})

// CR progress is published immediately; an LF in the next chunk completes CRLF.
function readOutput(stream, consume) {
  const decoder = new StringDecoder('utf8')
  let pending = ''
  let truncated = false
  let previousCR = false
  let completeCRLF
  function emit(ending) {
    const update = consume(pending + (truncated ? '…（截断）' : ''), ending)
    pending = ''
    truncated = false
    return update
  }
  const append = (text) => {
    if (!text) return
    if (previousCR && text.startsWith('\n')) {
      completeCRLF?.()
      text = text.slice(1)
    }
    previousCR = false
    completeCRLF = undefined
    let offset = 0
    function add(part) {
      const room = 2048 - pending.length
      if (part.length > room) truncated = true
      pending += part.slice(0, room)
    }
    for (const match of text.matchAll(/\r\n|\r|\n/g)) {
      add(text.slice(offset, match.index))
      const ending = match[0]
      const update = emit(ending)
      offset = match.index + ending.length
      if (ending === '\r' && offset === text.length) {
        previousCR = true
        completeCRLF = update
      }
    }
    add(text.slice(offset))
  }
  stream.on('data', (chunk) => append(decoder.write(chunk)))
  return () => { append(decoder.end()); if (pending || truncated) emit('') }
}

export function createScriptRuns({ launch, now = () => new Date().toISOString() }) {
  const sessions = new Map()
  const views = new Map()
  const children = new Map()
  let sequence = 0
  let disposed = false

  function prune() {
    for (const [owner, session] of sessions) {
      if (Date.now() - session.touched < TTL || session.runs.some(active)) continue
      views.delete(session.viewId)
      sessions.delete(owner)
    }
  }

  const fallbackHost = (target) => target.split('@').at(-1).toLowerCase().replace(/\.$/, '')
  const clashes = (run, { target, path, port, hosts }) => run.path === path
    && (hosts || run.hosts ? (hosts ?? [fallbackHost(target)]).some((host) => (run.hosts ?? [fallbackHost(run.target)]).includes(host))
      : run.target === target && run.port === port)

  function admit(owner, jobs) {
    if (disposed) throw new Error('脚本跟踪服务已停止。')
    prune()
    if (children.size + jobs.length > MAX_ACTIVE_SCRIPT_RUNS) throw new Error('同时运行的脚本已达上限；本批次未启动。')
    for (const [sessionOwner, saved] of sessions) {
      if (saved.runs.some((run) => active(run) && jobs.some((job) => clashes(run, job)
        && (sessionOwner === owner || run.hosts || job.hosts)))) {
        throw new Error('已有同一主机脚本正在跟踪，请勿重复启动。')
      }
    }
    let session = sessions.get(owner)
    if (!session) {
      if (sessions.size >= MAX_SESSIONS) throw new Error('脚本运行记录已达上限，请稍后再试。')
      session = { runs: [], viewId: randomUUID(), touched: Date.now() }
      sessions.set(owner, session)
      views.set(session.viewId, session)
    }
    session.touched = Date.now()
    return session.viewId
  }

  function start(owner, target, path, kind, { port, stage, taskId, planVersion, hosts, onFinish } = {}) {
    admit(owner, [{ target, path, port, hosts }])
    const session = sessions.get(owner)
    if (session.runs.length >= MAX_RUNS) {
      const index = session.runs.findLastIndex((run) => !active(run))
      if (index < 0) throw new Error('当前会话同时运行的脚本已达上限。')
      session.runs.splice(index, 1)
    }
    session.touched = Date.now()
    const run = { id: randomUUID(), target, path, kind, ...(port !== undefined && { port }),
      ...(stage !== undefined && { stage }), ...(taskId !== undefined && { taskId, planVersion }),
      status: 'connecting', startedAt: now(), logs: [], hosts }
    session.runs.unshift(run)
    function log(message, stream, level, lineEnding) {
      message = redact(message.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ''))
        .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
        .replace(/(https?:\/\/[^\s?]+)\?[^\s]+/gi, '$1?[REDACTED]')
      if (!message.trim() && stream === undefined) return
      const time = now()
      const row = { id: String(++sequence), time, machineId: target, componentId: run.id, scriptId: path, source: sources[kind], stream, level, message, ...(lineEnding !== undefined && { lineEnding }) }
      if (message.trim()) run.lastLog = { message, time }
      run.logs.push(row)
      if (run.logs.length > MAX_LINES) run.logs.shift()
      return () => { row.lineEnding = '\r\n' }
    }
    const marker = `DSH_SCRIPT_START_${run.id}`
    const dir = posix.dirname(path)
    // Neither the path nor the command body comes from free-form shell arguments.
    const command = 'set -e; cd -- "$1"; test -f "$2" && test -r "$2" || { printf "%s\\n" "脚本不存在或不可读" >&2; exit 126; }; printf "%s\\n" "$3"; exec bash -- "$2"'
    let child
    let flush = []
    function finish(code, signal) {
      if (!active(run)) return
      for (const emit of flush) emit()
      children.delete(run.id)
      session.touched = Date.now()
      run.finishedAt = now()
      if (Number.isInteger(code) && code !== 255) {
        run.exitCode = code
        run.status = code === 0 && run.status === 'running' ? 'succeeded' : 'failed'
        // Keep the original error/progress as the summary; terminal state is separate.
        const lastOutput = run.lastLog
        log(`脚本退出（退出码 ${code}）`, undefined, run.status === 'succeeded' ? 'INFO' : 'ERROR')
        if (lastOutput) run.lastLog = lastOutput
      } else {
        run.status = 'disconnected'
        log(`SSH 跟踪中断${signal ? `（${signal}）` : ''}，远端脚本状态未知。`, undefined, 'WARN')
      }
      onFinish?.(runState(run))
    }
    try {
      child = launch(target, ['bash', '-c', quote(command), 'dsh-script', quote(dir), quote(path), quote(marker)], { port })
      children.set(run.id, child)
      flush = ['stdout', 'stderr'].map((stream) => {
        let hideKey = false
        return readOutput(child[stream], (line, ending) => {
          if (!active(run)) return
          if (stream === 'stdout' && line === marker && run.status === 'connecting') {
            run.status = 'running'
            run.startedAt = now()
            log('开始执行脚本', undefined, 'INFO')
            return
          }
          if (/-----BEGIN .*PRIVATE KEY-----/.test(line)) hideKey = true
          const completeCRLF = !hideKey ? log(line, stream, undefined, ending) : undefined
          if (/-----END .*PRIVATE KEY-----/.test(line)) hideKey = false
          return completeCRLF
        })
      })
      child.on('error', (error) => {
        if (!active(run)) return
        log(error.message, undefined, 'ERROR')
        finish(null)
        child.kill()
      })
      child.once('close', finish)
    } catch (error) {
      log(error.message, undefined, 'ERROR')
      finish(null)
      child?.kill()
    }
    return { runId: run.id, viewId: session.viewId, status: run.status }
  }

  return {
    admit,
    start,
    status(owner, runId) {
      prune()
      const session = sessions.get(owner)
      const run = session?.runs.find(({ id }) => id === runId)
      return run && { viewId: session.viewId, row: runState(run) }
    },
    response(request) {
      const headers = { 'cache-control': 'no-store' }
      if (request.method !== 'GET') return new Response(null, { status: 405, headers })
      prune()
      const session = views.get(request.headers.get('x-run-view'))
      if (!session) return Response.json({ error: '运行记录不可用或已过期。' }, { status: 404, headers })
      // Keep the polling response bounded while preserving a recent window per execution.
      const logs = session.runs.flatMap((run) => run.logs).sort((a, b) => Number(a.id) - Number(b.id))
      return Response.json({ runs: session.runs.map(({ logs: _logs, hosts: _hosts, ...run }) => run), logs }, { headers })
    },
    dispose() {
      disposed = true
      for (const child of children.values()) child.kill()
      children.clear()
      sessions.clear()
      views.clear()
    },
  }
}
