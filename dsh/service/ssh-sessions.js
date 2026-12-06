import { randomUUID } from 'node:crypto'
import { redact } from './log-watch.js'

export const sshSessionLimits = Object.freeze({
  idleMs: 5 * 60_000, lifetimeMs: 30 * 60_000, commandBytes: 16 * 1024,
  defaultTimeoutMs: 25_000, maxTimeoutMs: 120_000,
})

function safeOutput(text) {
  return redact(text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[REDACTED PRIVATE KEY]'))
}

function withDeadline(signal, ms) {
  const deadline = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, deadline]) : deadline
}

export function createSshSessions({ openShell, idleMs = sshSessionLimits.idleMs, lifetimeMs = sshSessionLimits.lifetimeMs }) {
  const sessions = new Map()
  const stopped = new AbortController()
  let opening = 0

  function forget(row) {
    sessions.delete(row.id)
    clearTimeout(row.idleTimer)
    clearTimeout(row.deadline)
  }

  function close(row) {
    forget(row)
    row.shell.close()
  }

  function refreshIdleTimer(row) {
    clearTimeout(row.idleTimer)
    row.idleTimer = setTimeout(() => close(row), idleMs)
    row.idleTimer.unref?.()
  }

  function requireOwned(owner, id) {
    const row = sessions.get(id)
    if (!owner || row?.owner !== owner) throw new Error('当前对话没有此 SSH 会话，或会话已关闭。')
    return row
  }

  return {
    async open(owner, { target, hostname, username, port }, signal) {
      if (!owner) throw new Error('请在 DSH 对话中打开 SSH 会话。')
      stopped.signal.throwIfAborted()
      signal?.throwIfAborted()
      if (sessions.size + opening >= 16) throw new Error('SSH 会话数已达上限，请先关闭闲置会话。')
      opening++
      let shell
      try {
        const openSignal = withDeadline(AbortSignal.any([stopped.signal, ...(signal ? [signal] : [])]), 20_000)
        shell = await openShell(target, { port, signal: openSignal })
        const ready = await shell.run(':', { signal: openSignal })
        if (ready.exitCode !== 0) throw new Error('远端 Bash 未就绪。')
        openSignal.throwIfAborted()
        const id = randomUUID()
        const expiresAt = new Date(Date.now() + lifetimeMs).toISOString()
        const row = { id, owner, shell, running: false, deadline: undefined, idleTimer: undefined }
        sessions.set(id, row)
        row.deadline = setTimeout(() => close(row), lifetimeMs)
        row.deadline.unref?.()
        refreshIdleTimer(row)
        void shell.closed.then(() => forget(row))
        return { status: 'ready', sessionId: id, target, hostname, username, port, expiresAt, idleTimeoutMs: idleMs }
      } catch (error) {
        shell?.close()
        throw error
      } finally {
        opening--
      }
    },

    async run(owner, id, command, { timeoutMs = sshSessionLimits.defaultTimeoutMs, signal } = {}) {
      const row = requireOwned(owner, id)
      if (row.running) throw new Error('该 SSH 会话正在执行命令，请等待结果后继续。')
      if (typeof command !== 'string' || !command.trim() || command.includes('\0')
        || Buffer.byteLength(command) > sshSessionLimits.commandBytes) throw new Error('请提供非空的 Bash 命令，长度不超过 16 KiB。')
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > sshSessionLimits.maxTimeoutMs) {
        throw new Error('SSH 命令超时须为 1000–120000 毫秒。')
      }
      signal?.throwIfAborted()
      clearTimeout(row.idleTimer)
      row.running = true
      try {
        const result = await row.shell.run(command, { signal: withDeadline(signal, timeoutMs) })
        return { ...result, stdout: safeOutput(result.stdout), stderr: safeOutput(result.stderr) }
      } finally {
        row.running = false
        if (sessions.has(id)) refreshIdleTimer(row)
      }
    },

    close(owner, id) {
      close(requireOwned(owner, id))
      return { status: 'closed', sessionId: id }
    },

    dispose() {
      stopped.abort(new Error('SSH 会话服务已停止。'))
      for (const row of sessions.values()) close(row)
    },
  }
}
