const IDLE_TTL_MS = 5 * 60 * 1000
const MAX_CONNECTIONS = 64

/** Retain a connection while any command, stream, or SFTP operation uses it. */
export function createConnectionPool({ createClient, idleTtl = IDLE_TTL_MS, now = Date.now }) {
  const entries = new Map()
  let disposed = false

  function remove(key, entry, error, destroy = true) {
    if (entries.get(key) !== entry) return
    entries.delete(key)
    clearTimeout(entry.timer)
    entry.reject(error)
    if (destroy) entry.client?.destroy()
  }

  async function start(key, entry, config) {
    try {
      const client = await createClient()
      if (entries.get(key) !== entry) {
        client.destroy()
        return
      }
      entry.client = client
      client.on('error', (error) => {
        const message = config.failure(error)
        remove(key, entry, message)
      })
      client.once('close', () => remove(key, entry, config.failure(), false))
      client.once('ready', () => {
        if (entries.get(key) !== entry) return
        if (!config.verified()) {
          remove(key, entry, config.failure())
          return
        }
        clearTimeout(entry.timer)
        entry.ready = true
        entry.resolve(client)
      })
      client.connect(config.options)
    } catch {
      remove(key, entry, config.failure())
    }
  }

  function acquire(key, makeConfig) {
    if (disposed) throw new Error('SSH 连接池已停止。')
    let entry = entries.get(key)
    if (!entry) {
      if (entries.size >= MAX_CONNECTIONS) throw new Error('SSH 连接数已达上限。')
      const config = makeConfig()
      entry = { ready: false, active: 0, lastUsed: now() }
      entry.promise = new Promise((resolve, reject) => Object.assign(entry, { resolve, reject }))
      entries.set(key, entry)
      entry.timer = setTimeout(() => remove(key, entry, config.failure({ code: 'ETIMEDOUT' })), config.options.readyTimeout)
      void start(key, entry, config)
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
    for (const [key, entry] of entries) {
      if (entry.ready && !entry.active && now() - entry.lastUsed >= idleTtl) {
        remove(key, entry, new Error('SSH 空闲连接已释放。'))
      }
    }
  }, Math.min(idleTtl, 60_000))
  sweeper.unref?.()

  return {
    acquire,
    stats: () => ({ connections: entries.size }),
    dispose() {
      if (disposed) return
      disposed = true
      clearInterval(sweeper)
      for (const [key, entry] of entries) remove(key, entry, new Error('SSH 连接池已停止。'))
    },
  }
}
