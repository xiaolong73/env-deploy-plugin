const IDLE_TTL_MS = 5 * 60 * 1000
const MAX_CONNECTIONS = 64

/** Retain a connection while any command, stream, or SFTP operation uses it. */
export function createConnectionPool({ createClient, idleTtl = IDLE_TTL_MS, now = Date.now }) {
  const entries = new Map()
  let disposed = false

  function remove(entry, error, destroy = true) {
    if (entries.get(entry.key) !== entry) return
    entries.delete(entry.key)
    clearTimeout(entry.timer)
    entry.reject(error)
    if (destroy) entry.client?.destroy()
  }

  async function start(entry, config) {
    try {
      const client = await createClient()
      if (entries.get(entry.key) !== entry) {
        client.destroy()
        return
      }
      entry.client = client
      client.on('error', (error) => {
        const message = config.failure(error)
        remove(entry, message)
      })
      client.once('close', () => remove(entry, config.failure(), false))
      client.once('ready', () => {
        if (entries.get(entry.key) !== entry) return
        clearTimeout(entry.timer)
        entry.ready = true
        entry.resolve(client)
      })
      client.connect(config.options)
    } catch {
      remove(entry, config.failure())
    }
  }

  function acquire(key, makeConfig) {
    if (disposed) throw new Error('SSH 连接池已停止。')
    let entry = entries.get(key)
    if (!entry) {
      if (entries.size >= MAX_CONNECTIONS) throw new Error('SSH 连接数已达上限。')
      const config = makeConfig()
      entry = { key, ready: false, active: 0, lastUsed: now() }
      entry.promise = new Promise((resolve, reject) => Object.assign(entry, { resolve, reject }))
      entries.set(key, entry)
      entry.timer = setTimeout(() => remove(entry, config.failure({ code: 'ETIMEDOUT' })), config.options.readyTimeout)
      void start(entry, config)
    }
    entry.active++
    let released = false
    return {
      client: entry.promise,
      release() {
        if (released) return
        released = true
        entry.active--
        entry.lastUsed = now()
      },
    }
  }

  const sweeper = setInterval(() => {
    for (const entry of entries.values()) {
      if (entry.ready && !entry.active && now() - entry.lastUsed >= idleTtl) {
        remove(entry, new Error('SSH 空闲连接已释放。'))
      }
    }
  }, Math.min(idleTtl, 60_000))
  sweeper.unref?.()

  return {
    acquire,
    reuse(from, to) {
      const entry = entries.get(from)
      if (!entry?.ready) return
      const previous = entries.get(to)
      if (previous) {
        // Allow existing channels to drain while new operations take the renewed connection.
        entries.delete(to)
        previous.key = Symbol()
        entries.set(previous.key, previous)
      }
      entries.delete(from)
      entry.key = to
      entries.set(to, entry)
    },
    close(key, error) {
      const entry = entries.get(key)
      if (entry) remove(entry, error)
    },
    stats: () => ({ connections: entries.size }),
    dispose() {
      if (disposed) return
      disposed = true
      clearInterval(sweeper)
      for (const entry of entries.values()) remove(entry, new Error('SSH 连接池已停止。'))
    },
  }
}
