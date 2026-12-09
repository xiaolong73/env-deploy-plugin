const IDLE_TTL_MS = 5 * 60 * 1000
const MAX_CONNECTIONS = 64

function admissionError(code, message) {
  return Object.assign(new Error(message), { code })
}

/** The route map owns admission; the generation set also owns draining transports. */
export function createConnectionPool({
  createClient, idleTtl = IDLE_TTL_MS, now = Date.now,
  maxChannels = 8, maxLogChannels = Math.min(4, maxChannels - 1),
  maxQueued = 64, maxLogQueued = Math.floor(maxQueued / 2), queueTimeout = 30_000,
  drainTimeout = 30_000, retryCooldown = 1000,
}) {
  if (!Number.isSafeInteger(maxChannels) || maxChannels < 1
    || !Number.isSafeInteger(maxLogChannels) || maxLogChannels < 0 || maxLogChannels >= maxChannels
    || !Number.isSafeInteger(maxQueued) || maxQueued < 0
    || !Number.isSafeInteger(maxLogQueued) || maxLogQueued < 0 || maxLogQueued > maxQueued) {
    throw new RangeError('无效的 SSH 通道配额。')
  }
  const routes = new Map()
  const generations = new Set()
  const retryCooldowns = new Map()
  let disposed = false

  function detach(entry) {
    if (routes.get(entry.key) === entry) routes.delete(entry.key)
  }

  function rejectQueue(entry, error) {
    for (const wait of entry.queue) wait.finish(error)
  }

  function remove(entry, error, destroy = true) {
    if (!generations.delete(entry)) return
    detach(entry)
    entry.closed = error
    clearTimeout(entry.timer)
    clearTimeout(entry.drainTimer)
    entry.reject(error)
    rejectQueue(entry, error)
    for (const slot of entry.slots) slot.onLost?.(error)
    entry.slots.clear()
    if (destroy) entry.client?.destroy()
  }

  function drain(entry) {
    if (!entry.retired || entry.closed || entry.active) return
    if (!entry.slots.size || [...entry.slots].every((slot) => slot.stalled)) {
      remove(entry, entry.retired)
    }
  }

  function retire(entry, error) {
    if (entry.closed || entry.retired) return
    entry.retired = error
    detach(entry)
    rejectQueue(entry, error)
    drain(entry)
  }

  async function start(entry, config) {
    try {
      const client = await createClient()
      if (entry.closed) {
        client.destroy()
        return
      }
      entry.client = client
      client.on('error', (error) => remove(entry, config.failure(error)))
      client.once('close', () => remove(entry, config.failure(), false))
      client.once('ready', () => {
        if (entry.closed) return
        clearTimeout(entry.timer)
        entry.ready = true
        entry.resolve(client)
      })
      client.connect(config.options)
    } catch {
      remove(entry, config.failure())
    }
  }

  function getEntry(key, makeConfig) {
    if (disposed) throw new Error('SSH 连接池已停止。')
    let entry = routes.get(key)
    if (!entry) {
      if (generations.size >= MAX_CONNECTIONS) throw new Error('SSH 连接数已达上限。')
      const config = makeConfig()
      entry = { key, ready: false, active: 0, lastUsed: now(), slots: new Set(), queue: new Set(), logs: 0 }
      entry.promise = new Promise((resolve, reject) => Object.assign(entry, { resolve, reject }))
      // A bounded queue can be rejected before any consumer starts to await the handshake.
      void entry.promise.catch(() => {})
      routes.set(key, entry)
      generations.add(entry)
      entry.timer = setTimeout(() => remove(entry, config.failure({ code: 'ETIMEDOUT' })), config.options.readyTimeout)
      void start(entry, config)
    }
    return entry
  }

  function acquire(key, makeConfig) {
    const entry = getEntry(key, makeConfig)
    entry.active++
    let released = false
    return {
      client: entry.promise,
      release() {
        if (released) return
        released = true
        entry.active--
        entry.lastUsed = now()
        drain(entry)
      },
    }
  }

  function fits(entry, log) {
    return entry.slots.size < maxChannels && (!log || entry.logs < maxLogChannels)
  }

  function admit(entry, log) {
    const slot = { stalled: false, onLost: undefined }
    entry.slots.add(slot)
    if (log) entry.logs++
    return {
      client: entry.promise,
      checkOpen() {
        if (entry.closed || entry.retired) throw entry.closed ?? entry.retired
      },
      onLost(listener) {
        slot.onLost = listener
        if (entry.closed) listener(entry.closed)
      },
      retryRejected(error) {
        if (entry.closed || entry.retired) return Boolean(entry.replacing)
        // Coalesce concurrent refusals from the same generation. Limit subsequent
        // replacements when even a fresh connection rejects session channels.
        const time = now()
        const last = retryCooldowns.get(entry.key)
        if (last !== undefined && time - last < retryCooldown) return false
        retryCooldowns.delete(entry.key)
        retryCooldowns.set(entry.key, time)
        if (retryCooldowns.size > MAX_CONNECTIONS) retryCooldowns.delete(retryCooldowns.keys().next().value)
        entry.replacing = true
        retire(entry, error)
        return true
      },
      stalled(error) {
        if (entry.closed || !entry.slots.has(slot)) return
        slot.stalled = true
        retire(entry, error)
        drain(entry)
        if (!entry.closed && !entry.drainTimer) {
          // Keep healthy peers alive while the unroutable generation drains, up to a hard limit.
          entry.drainTimer = setTimeout(() => remove(entry, error), drainTimeout)
          entry.drainTimer.unref?.()
        }
      },
      release() {
        if (!entry.slots.delete(slot)) return
        slot.onLost = undefined
        if (log) entry.logs--
        entry.lastUsed = now()
        if (entry.retired) drain(entry)
        else dispatch(entry)
      },
    }
  }

  function dispatch(entry) {
    // FIFO among eligible waiters; a log waiting on the category cap never blocks normal work.
    for (const wait of entry.queue) {
      if (fits(entry, wait.log)) wait.finish(null, admit(entry, wait.log))
    }
  }

  function acquireChannel(key, makeConfig, purpose, signal) {
    signal?.throwIfAborted()
    const log = purpose === 'log'
    if (log && !maxLogChannels) throw admissionError('SSH_CHANNEL_LOG_DISABLED', 'SSH 日志跟读通道未启用。')
    const entry = getEntry(key, makeConfig)
    if (fits(entry, log)) return admit(entry, log)
    if (entry.queue.size >= maxQueued || (log && [...entry.queue].filter((wait) => wait.log).length >= maxLogQueued)) {
      throw admissionError('SSH_CHANNEL_QUEUE_FULL', 'SSH 通道等待队列已满。')
    }
    return new Promise((resolve, reject) => {
      const abort = () => wait.finish(signal.reason)
      const wait = { log, finish(error, lease) {
        if (!entry.queue.delete(wait)) return
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        if (lease) resolve(lease)
        else reject(error)
      } }
      entry.queue.add(wait)
      const timer = setTimeout(() => wait.finish(admissionError('SSH_CHANNEL_QUEUE_TIMEOUT', '等待 SSH 通道超时。')), queueTimeout)
      signal?.addEventListener('abort', abort, { once: true })
    })
  }

  const sweeper = setInterval(() => {
    for (const entry of generations) {
      if (entry.ready && !entry.active && !entry.slots.size && !entry.queue.size && now() - entry.lastUsed >= idleTtl) {
        remove(entry, new Error('SSH 空闲连接已释放。'))
      }
    }
  }, Math.min(idleTtl, 60_000))
  sweeper.unref?.()

  return {
    acquire,
    acquireChannel,
    reuse(from, to) {
      const entry = routes.get(from)
      if (!entry?.ready || from === to) return
      const previous = routes.get(to)
      if (previous) retire(previous, new Error('SSH 登录配置已更新，请重新提交尚未开始的操作。'))
      routes.delete(from)
      entry.key = to
      routes.set(to, entry)
    },
    close(key, error) {
      const entry = routes.get(key)
      if (entry) remove(entry, error)
    },
    stats: () => ({ connections: generations.size }),
    dispose() {
      if (disposed) return
      disposed = true
      clearInterval(sweeper)
      for (const entry of generations) remove(entry, new Error('SSH 连接池已停止。'))
    },
  }
}
