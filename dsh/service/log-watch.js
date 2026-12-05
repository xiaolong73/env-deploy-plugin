import { StringDecoder } from 'node:string_decoder'
import { sshCliBackend } from '../infrastructure/ssh/remote.js'

const targetPattern = /^(?:[a-zA-Z0-9_][\w.-]*@)?[a-zA-Z0-9][\w.-]*$/
const namePattern = /^[a-zA-Z0-9][\w.@-]{0,127}$/
const filePattern = /^\/(?:[\w.-]+\/)*[\w.-]+\.log$/

/** The collector owns retry/checkpoints; the injected SSH service only opens streams. */
function openStream(target, command, launch, stream) {
  if (!launch) return stream(target, command)
  return sshCliBackend({ run: launch }).stream(target, command, { askpass: null })
}

export function validateSources(sources) {
  if (!Array.isArray(sources) || !sources.length || sources.length > 32) throw new Error('请选择 1–32 个日志来源。')
  const seen = new Set()
  return sources.map(({ target, machineId = target, componentId, kind, name }) => {
    if (typeof target !== 'string' || target.length > 253 || !targetPattern.test(target)
      || typeof machineId !== 'string' || !machineId.trim() || machineId.length > 253
      || typeof componentId !== 'string' || !componentId.trim() || componentId.length > 128
      || typeof name !== 'string' || !['docker', 'file', 'systemd'].includes(kind)
      || !(kind === 'file' ? filePattern.test(name) && name.length <= 1024 && !name.split('/').includes('..') : namePattern.test(name))) {
      throw new Error('请提供 SSH 别名、机器、组件以及有效的容器名、systemd unit 或 .log 绝对路径。')
    }
    const key = JSON.stringify([target, kind, name])
    if (seen.has(key)) throw new Error('同一远端日志来源只能登记一次。')
    seen.add(key)
    return { target, machineId, componentId, kind, name }
  })
}

function command({ kind, name }, since) {
  if (kind === 'file') return ['tail', '-n', since ? '0' : '100', '-F', '--', name]
  if (kind === 'docker') return ['docker', 'logs', '--follow', '--timestamps', ...(since ? ['--since', since] : ['--tail', '100']), name]
  return ['journalctl', '--no-pager', '--follow', '--output=json', ...(since ? ['-n', 'all', '--after-cursor', `'${since}'`] : ['-n', '100']), '-u', name]
}

export function redact(text) {
  return text.replace(/(\b(?:Bearer|Basic)\s+)[^\s"',;]+/gi, '$1[REDACTED]')
    .replace(/(["']?\b(?:api[_-]?key|access[_-]?token|token|password|passwd|secret)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi, '$1[REDACTED]')
}

// Flush complete lines immediately, including an unterminated last line. Bound memory on malformed output.
function readLines(stream, consume) {
  const decoder = new StringDecoder('utf8')
  let pending = ''
  let truncated = false
  stream.on('data', (chunk) => {
    const parts = decoder.write(chunk).split('\n')
    for (const [index, part] of parts.entries()) {
      if (part.length > 16384 - pending.length) truncated = true
      pending += part.slice(0, Math.max(0, 16384 - pending.length))
      if (index < parts.length - 1) {
        consume(pending.replace(/\r$/, '') + (truncated ? '…（截断）' : ''))
        pending = ''
        truncated = false
      }
    }
  })
  stream.on('end', () => {
    pending += decoder.end()
    if (pending || truncated) consume(pending + (truncated ? '…（截断）' : ''))
  })
}

export function createLogCollectors(store, launch = null, stream = sshCliBackend().stream) {
  const active = new Map()
  function stop(taskId) {
    for (const cancel of active.get(taskId) ?? []) cancel()
    active.delete(taskId)
  }
  function start({ taskId, sources }) {
    if (active.has(taskId)) return
    const cancels = []
    active.set(taskId, cancels)
    for (const source of sources) {
      let stopped = false
      let archiveFailed = false
      let child, retry
      let checkpoint = store.logCheckpoint(taskId, source)
      let delay = 1000
      const base = { machineId: source.machineId, componentId: source.componentId }
      function save(record, position) {
        if (stopped || archiveFailed) return
        try {
          store.appendLogRecord(taskId, { ...base, ...record }, source, position)
          if (position) checkpoint = position
        } catch (error) {
          console.error('部署日志归档失败', taskId, error.message)
          archiveFailed = true
          child?.kill()
        }
      }
      function connect() {
        if (stopped) return
        archiveFailed = false
        const resume = checkpoint
        const seen = { stdout: 0, stderr: 0 }
        const inPrivateKey = { stdout: false, stderr: false }
        const since = source.kind === 'docker' ? Object.values(resume ?? {}).map((pos) => pos.value).sort()[0] : resume?.value
        if (source.kind === 'file' && since && !child) save({ source: '日志采集', level: 'WARN', message: '文件跟读恢复，中断期间可能缺失记录。' })
        child = openStream(source.target, command(source, since), launch, stream)
        for (const stream of ['stdout', 'stderr']) readLines(child[stream], (line) => {
          let message = line, time, position
          if (source.kind === 'docker') {
            const match = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) (.*)$/.exec(line)
            if (match && Number.isFinite(Date.parse(match[1]))) {
              const value = match[1]
              const last = resume?.[stream]
              if (last && (value < last.value || (value === last.value && ++seen[stream] <= last.count))) return
              time = new Date(value).toISOString()
              const count = checkpoint?.[stream]?.value === value ? checkpoint[stream].count + 1 : 1
              position = { ...checkpoint, [stream]: { value, count } }
              message = match[2]
            }
          } else if (source.kind === 'systemd' && stream === 'stdout') {
            try {
              const entry = JSON.parse(line)
              // The cursor is later passed through the SSH remote shell.
              if (/^[a-zA-Z0-9_=;.-]{1,512}$/.test(entry.__CURSOR) && typeof entry.__CURSOR === 'string') {
                position = { value: entry.__CURSOR }
              }
              time = new Date(Number(entry.__REALTIME_TIMESTAMP) / 1000).toISOString()
              message = typeof entry.MESSAGE === 'string' ? entry.MESSAGE : line
            } catch { /* Keep non-JSON diagnostics as evidence. */ }
          }
          if (source.kind === 'file' && stream === 'stdout' && !checkpoint) position = { value: 'started' }
          if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(message)) inPrivateKey[stream] = true
          if (inPrivateKey[stream]) {
            if (/-----END [A-Z ]*PRIVATE KEY-----/.test(message)) inPrivateKey[stream] = false
            message = '[REDACTED PRIVATE KEY]'
          }
          const level = message.match(/\b(CRITICAL|ERROR|WARN(?:ING)?|INFO|DEBUG)\b/)?.[1]?.replace('WARNING', 'WARN')
          const requestId = message.match(/\b(?:request[_ -]?id)["']?\s*[:=]\s*["']?([\w.-]+)/i)?.[1]
          save({ message: redact(message), time, level, requestId, stream, source: source.kind === 'docker' && position ? '容器' : stream === 'stderr' ? '日志采集' : '模型服务' }, position)
          if (position || stream === 'stdout') delay = 1000
        })
        child.once('error', (error) => save({ source: '日志采集', level: 'ERROR', message: redact(error.message) }))
        child.once('close', (code, signal) => {
          if (stopped) return
          save({ source: '日志采集', level: 'WARN', message: `采集中断（${signal ?? code}），等待重连。${source.kind === 'file' ? '文件跟读中断期间可能缺失记录。' : ''}` })
          if (!stopped) retry = setTimeout(connect, delay)
          delay = Math.min(delay * 2, 30000)
        })
      }
      cancels.push(() => { stopped = true; clearTimeout(retry); child?.kill() })
      connect()
    }
  }
  return { start, stop, close() { for (const id of active.keys()) stop(id) } }
}
