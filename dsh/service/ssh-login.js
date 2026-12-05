import { randomUUID } from 'node:crypto'
import { validateSshEndpoint } from '../domain/ssh-target.js'

const MAX_PENDING_PER_SESSION = 4

export function createSshLoginRequests({ registerConnection, ttl = 300000 }) {
  const requests = new Map()
  const tokens = new Map()

  function finish(request, result) {
    tokens.delete(request.token)
    request.result = result
    request.resolve(result)
  }

  function stop(request, status) {
    tokens.delete(request.token)
    request.stopStatus ??= status
    request.controller.abort()
    if (!request.running && !request.result) finish(request, { status })
  }

  async function connect(credentials, signal) {
    const endpoints = credentials.map(({ password, ...details }) => {
      if (typeof password !== 'string' || !password.length || password.length > 1024) throw new Error('请提供有效的 SSH 密码。')
      return { ...validateSshEndpoint(details), password }
    })
    if (new Set(endpoints.map(({ hostname, port }) => `${hostname}:${port}`)).size !== endpoints.length) {
      throw new Error('同一个地址和端口只需要连接一次。')
    }
    signal?.throwIfAborted()
    const deadline = AbortSignal.timeout(25000)
    const attempt = signal ? AbortSignal.any([signal, deadline]) : deadline
    const results = await Promise.allSettled(endpoints.map((endpoint) => Promise.resolve().then(() =>
      registerConnection(endpoint, { signal: attempt }))))
    const machines = []
    const failed = []
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        const { id, target, address, port, username, trustSource } = result.value
        machines.push({ id, target, address, port, username, trustSource })
      } else {
        const { hostname, port, password } = endpoints[index]
        const error = String(result.reason?.message ?? 'SSH 验证失败。').replaceAll(password, '•••')
        failed.push({ hostname, port, error })
      }
    })
    return { status: failed.length ? (machines.length ? 'partial' : 'failed') : 'ready', machines, failed }
  }

  return {
    connect,
    open({ sessionId, targets, username }) {
      let pending = 0
      for (const request of requests.values()) {
        if (request.sessionId === sessionId && !request.result) pending++
      }
      if (pending >= MAX_PENDING_PER_SESSION) throw new Error('当前对话已有 4 个待处理的 SSH 登录请求，请先完成或取消其中一个。')
      const hosts = targets.map(({ hostname, port }) => {
        const { hostname: address, port: sshPort } = validateSshEndpoint({ hostname, port: port ?? 22, username: username ?? 'root' })
        return { hostname: address, port: sshPort }
      })
      if (new Set(hosts.map(({ hostname, port }) => `${hostname}:${port}`)).size !== hosts.length) {
        throw new Error('同一个地址和端口只需要连接一次。')
      }
      const requestId = randomUUID()
      const token = randomUUID()
      const { promise, resolve } = Promise.withResolvers()
      const request = { sessionId, token, hosts, username, promise, resolve, controller: new AbortController() }
      const timer = setTimeout(() => {
        stop(request, 'expired')
        requests.delete(requestId)
      }, ttl)
      timer.unref()
      request.timer = timer
      requests.set(requestId, request)
      tokens.set(token, request)
      return { status: 'awaiting-credentials', requestId, token, hosts, ...(username && { username }), expiresAt: Date.now() + ttl }
    },
    async wait(sessionId, requestId, signal) {
      const request = requests.get(requestId)
      if (!request || request.sessionId !== sessionId) return { status: 'expired' }
      const onAbort = () => stop(request, 'cancelled')
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) onAbort()
      try {
        return await request.promise
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
    },
    async submit(token, { username, password, cancel }, signal) {
      const request = tokens.get(token)
      if (!request) return null
      if (cancel === true) {
        stop(request, 'cancelled')
        return { status: 'cancelled' }
      }
      if (request.running) throw new Error('正在验证这批 SSH 连接，请稍候。')
      if (typeof password !== 'string' || !password.length || password.length > 1024) throw new Error('请提供有效的 SSH 密码。')
      const account = request.username ?? username
      const endpoints = request.hosts.map((host) => ({ ...validateSshEndpoint({ ...host, username: account }), password }))
      if (signal?.aborted) throw new Error('凭据提交已取消。')
      request.running = true
      const attempt = signal ? AbortSignal.any([request.controller.signal, signal]) : request.controller.signal
      let result
      try {
        result = await connect(endpoints, attempt)
        if (result.status === 'failed' && request.stopStatus) result.status = request.stopStatus
        return result
      } finally {
        finish(request, result ?? { status: request.stopStatus ?? 'failed' })
      }
    },
    pending: (token) => tokens.has(token),
    clear() {
      for (const request of requests.values()) {
        clearTimeout(request.timer)
        stop(request, 'cancelled')
      }
      requests.clear()
    },
  }
}
