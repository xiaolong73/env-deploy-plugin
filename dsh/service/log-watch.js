import { StringDecoder } from 'node:string_decoder'
import { validateSshPort, validateTarget } from '../domain/ssh-target.js'

const namePattern = /^[a-zA-Z0-9][\w.@-]{0,127}$/
const filePattern = /^\/(?:[\w.-]+\/)*[\w.-]+\.log$/

export function validateSources(sources) {
  if (!Array.isArray(sources) || !sources.length || sources.length > 32) throw new Error('请选择 1–32 个日志来源。')
  const seen = new Set()
  return sources.map(({ target, machineId = target, componentId, kind, name, port }) => {
    validateTarget(target)
    if (port !== undefined) validateSshPort(port)
    if (typeof machineId !== 'string' || !machineId.trim() || machineId.length > 253
      || typeof componentId !== 'string' || !componentId.trim() || componentId.length > 128
      || typeof name !== 'string' || !['docker', 'file', 'systemd'].includes(kind)
      || !(kind === 'file' ? filePattern.test(name) && name.length <= 1024 && !name.split('/').includes('..') : namePattern.test(name))) {
      throw new Error('请提供 SSH 别名、机器、组件以及有效的容器名、systemd unit 或 .log 绝对路径。')
    }
    const key = JSON.stringify([port, target, kind, name])
    if (seen.has(key)) throw new Error('同一远端日志来源只能登记一次。')
    seen.add(key)
    return { target, machineId, componentId, kind, name, ...(port !== undefined && { port }) }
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

const pipes = ['stdout', 'stderr']

// Decode once per physical pipe, including an unterminated last line; track a
// partial record so subscribers cannot observe a line that began before joining.
function readLines(stream, cursor, consume, onData) {
  const decoder = new StringDecoder('utf8')
  let pending = ''
  let truncated = false
  let finished = false
  const emit = () => {
    const line = pending.replace(/\r$/, '') + (truncated ? '…（截断）' : '')
    pending = ''
    truncated = false
    cursor.partial = false
    consume(line, ++cursor.line)
  }
  stream.on('data', (chunk) => {
    if (finished) return
    onData()
    const parts = decoder.write(chunk).split('\n')
    for (const [index, part] of parts.entries()) {
      if (part.length > 16384 - pending.length) truncated = true
      pending += part.slice(0, Math.max(0, 16384 - pending.length))
      if (index < parts.length - 1) emit()
    }
    if (chunk.length) cursor.partial = chunk[chunk.length - 1] !== 10
  })
  const finish = () => {
    if (finished) return
    finished = true
    pending += decoder.end()
    if (pending || truncated) emit()
  }
  stream.on('end', finish)
  return finish
}

// `since` alone is not a replay identity: two Docker watchers can use the
// same timestamp but need different streams or timestamp occurrence counts.
function replayKey(kind, checkpoint) {
  if (kind === 'docker') {
    return pipes.some((pipe) => checkpoint?.[pipe]?.value)
      ? JSON.stringify(pipes.map((pipe) => [checkpoint?.[pipe]?.value, checkpoint?.[pipe]?.count]))
      : null
  }
  return kind === 'file' ? (checkpoint?.value ? 'started' : null) : checkpoint?.value ?? null
}

/** @param {(target: string, options: { port?: number }) => string | undefined} [canonicalTarget] */
export function createLogCollectors(store, stream, canonicalTarget) {
  if (typeof stream !== 'function') throw new TypeError('日志采集需要注入 SSH 流式执行能力。')
  const active = new Map()
  const follows = new Map()

  function sourceKey({ target, port, kind, name }) {
    let key
    try { key = canonicalTarget?.(target, { port }) } catch { /* Use exact requested target on resolution failure. */ }
    return JSON.stringify([typeof key === 'string' && key ? [key] : [port, target], kind, name])
  }

  function forget(follow) {
    const cohorts = follows.get(follow.key)
    cohorts.delete(follow)
    if (!cohorts.size) follows.delete(follow.key)
    follow.closed = true
  }

  function closeFollow(follow, code, signal) {
    if (follow.closed) return
    forget(follow)
    const subscribers = [...follow.subscribers.keys()]
    follow.subscribers.clear()
    for (const subscriber of subscribers) subscriber.disconnected(follow, code, signal)
  }

  function openFollow(follow, source) {
    const resume = follow.position
    const since = source.kind === 'docker' ? pipes.map((pipe) => resume?.[pipe]?.value).filter(Boolean).sort()[0] : resume?.value
    const seen = { stdout: 0, stderr: 0 }
    const inPrivateKey = { stdout: false, stderr: false }
    const reportError = (error) => {
      if (follow.closed) return
      const record = { source: '日志采集', level: 'ERROR', message: redact(error.message) }
      for (const subscriber of [...follow.subscribers.keys()]) subscriber.save(record)
    }
    try {
      follow.child = stream(source.target, command(source, since), { port: source.port, purpose: 'log' })
    } catch (error) {
      reportError(error)
      closeFollow(follow, null, '连接未建立')
      return
    }
    const finish = []
    follow.child.on('error', reportError)
    follow.child.once('close', (code, signal) => {
      for (const flush of finish) flush()
      closeFollow(follow, code, signal)
    })
    for (const pipe of pipes) {
      const output = follow.child[pipe]
      finish.push(readLines(output, follow.cursors[pipe], (line, number) => {
        if (follow.closed) return
        let message = line, time, position, replayed = false
        if (source.kind === 'docker') {
          const match = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) (.*)$/.exec(line)
          if (match && Number.isFinite(Date.parse(match[1]))) {
            const value = match[1]
            const last = resume?.[pipe]
            replayed = last && (value < last.value || (value === last.value && ++seen[pipe] <= last.count))
            time = new Date(value).toISOString()
            if (!replayed) {
              const count = follow.position?.[pipe]?.value === value ? follow.position[pipe].count + 1 : 1
              position = { ...follow.position, [pipe]: { value, count } }
            }
            message = match[2]
          }
        } else if (source.kind === 'systemd' && pipe === 'stdout') {
          try {
            const entry = JSON.parse(line)
            // The cursor is later passed through the SSH remote shell.
            if (typeof entry.__CURSOR === 'string' && /^[a-zA-Z0-9_=;.-]{1,512}$/.test(entry.__CURSOR)) {
              position = { value: entry.__CURSOR }
            }
            time = new Date(Number(entry.__REALTIME_TIMESTAMP) / 1000).toISOString()
            message = typeof entry.MESSAGE === 'string' ? entry.MESSAGE : line
          } catch { /* Keep non-JSON diagnostics as evidence. */ }
        }
        if (source.kind === 'file' && pipe === 'stdout') position = { value: 'started' }
        if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(message)) inPrivateKey[pipe] = true
        if (inPrivateKey[pipe]) {
          if (/-----END [A-Z ]*PRIVATE KEY-----/.test(message)) inPrivateKey[pipe] = false
          message = '[REDACTED PRIVATE KEY]'
        }
        if (replayed) return
        if (position) follow.position = position
        const level = message.match(/\b(CRITICAL|ERROR|WARN(?:ING)?|INFO|DEBUG)\b/)?.[1]?.replace('WARNING', 'WARN')
        const requestId = message.match(/\b(?:request[_ -]?id)["']?\s*[:=]\s*["']?([\w.-]+)/i)?.[1]
        const record = { message: redact(message), time, level, requestId, stream: pipe, source: source.kind === 'docker' && position ? '容器' : pipe === 'stderr' ? '日志采集' : '模型服务' }
        for (const [subscriber, skip] of [...follow.subscribers]) {
          if (number > skip[pipe]) subscriber.save(record, position)
          else if (position) subscriber.advance(position)
        }
      }, () => { follow.started = true }))
    }
  }

  function attach(subscriber, source, checkpoint, needsReplay) {
    const key = sourceKey(source)
    const replay = replayKey(source.kind, checkpoint)
    let cohorts = follows.get(key)
    if (!cohorts) follows.set(key, cohorts = new Set())
    // A new watch can attach forward-only to an existing follow. It sees
    // complete records still arriving from that source (including undelivered
    // remote tail/replay), never lines already received or another task's archive.
    // A resumable watch must see its entire replay, unless file tail -n 0.
    let follow = [...cohorts].find((peer) => replay === null && !needsReplay
      || peer.replay === replay && (!peer.started || (source.kind === 'file' && replay !== null)))
    const opening = !follow
    if (opening) {
      follow = { key, replay, position: checkpoint, cursors: { stdout: { line: 0 }, stderr: { line: 0 } }, subscribers: new Map() }
      cohorts.add(follow)
    }
    subscriber.follow = follow
    // An in-memory source watermark skips pre-join emissions on reconnect;
    // the task's durable checkpoint changes only alongside its own records.
    if (follow.position) subscriber.advance(follow.position)
    follow.subscribers.set(subscriber, Object.fromEntries(pipes.map((pipe) => {
      const { line, partial } = follow.cursors[pipe]
      return [pipe, line + Number(Boolean(partial))]
    })))
    if (opening) openFollow(follow, source)
  }

  function detach(subscriber) {
    const follow = subscriber.follow
    subscriber.follow = undefined
    if (!follow) return
    follow.subscribers.delete(subscriber)
    if (!follow.subscribers.size) {
      forget(follow)
      follow.child?.kill()
    }
  }

  function stop(taskId) {
    for (const cancel of active.get(taskId) ?? []) cancel()
    active.delete(taskId)
  }

  function start({ taskId, sources }) {
    if (active.has(taskId)) return
    // Read all task checkpoints before activating, so a read error cannot
    // leave a half-registered task that subsequent resume() calls skip.
    const checkpoints = sources.map((source) => store.logCheckpoint(taskId, source))
    const cancels = []
    active.set(taskId, cancels)
    for (const [index, source] of sources.entries()) {
      let stopped = false
      let retry
      let needsReplay = false
      let checkpoint = checkpoints[index]
      let delay = 1000
      const base = { machineId: source.machineId, componentId: source.componentId }
      const subscriber = {
        advance(position) { if (!stopped) checkpoint = position },
        save(record, position) {
          if (stopped) return false
          try {
            store.appendLogRecord(taskId, { ...base, ...record }, source, position)
            if (position) checkpoint = position
            if (position || record.stream === 'stdout') delay = 1000
            return true
          } catch (error) {
            console.error('部署日志归档失败', taskId, error.message)
            // The other subscribers keep their channel. This one must resume
            // from its own saved position, including any failed record.
            needsReplay = true
            detach(subscriber)
            scheduleRetry()
            return false
          }
        },
        disconnected(follow, code, signal) {
          if (stopped || subscriber.follow !== follow) return
          subscriber.follow = undefined
          subscriber.save({ source: '日志采集', level: 'WARN', message: `采集中断（${signal ?? code}），等待重连。${source.kind === 'file' ? '文件跟读中断期间可能缺失记录。' : ''}` })
          scheduleRetry()
        },
      }
      function scheduleRetry() {
        if (stopped || retry !== undefined) return
        retry = setTimeout(() => { retry = undefined; connect() }, delay)
        delay = Math.min(delay * 2, 30000)
      }
      function connect() {
        if (!stopped) attach(subscriber, source, checkpoint, needsReplay)
      }
      cancels.push(() => { stopped = true; clearTimeout(retry); detach(subscriber) })
      if (source.kind === 'file' && checkpoint && !subscriber.save({ source: '日志采集', level: 'WARN', message: '文件跟读恢复，中断期间可能缺失记录。' })) continue
      connect()
    }
  }
  return { start, stop, close() { for (const id of active.keys()) stop(id) } }
}
