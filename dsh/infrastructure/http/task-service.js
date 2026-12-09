import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { isIP } from 'node:net'
import { TASK_CONTRACT_VERSION } from '../../domain/contract.js'
import { createLogCollectors, validateSources } from '../../service/log-watch.js'

const defaultLimit = 1024 * 1024

function loopback(host) {
  return host === 'localhost' || host === '::1' || /^127\./.test(host) || /^::ffff:127\./i.test(host)
}

function json(status, body) {
  return Response.json(body, { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
}

function authorized(request, token) {
  if (!token) return true
  const header = request.headers.authorization ?? ''
  const expected = `Bearer ${token}`
  if (header.length !== expected.length) return false
  return timingSafeEqual(Buffer.from(header), Buffer.from(expected))
}

async function readJson(body, limit = defaultLimit) {
  const chunks = []
  let bytes = 0
  for await (const chunk of body ?? []) {
    bytes += chunk.length
    if (bytes > limit) throw Object.assign(new Error('请求体超过 1 MiB。'), { statusCode: 413 })
    chunks.push(chunk)
  }
  if (!bytes) return {}
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
    return value
  } catch {
    throw Object.assign(new Error('请求体需为 JSON 对象。'), { statusCode: 400 })
  }
}

function statusFor(error) {
  if (error.statusCode) return error.statusCode
  if (/未找到/.test(error.message)) return 404
  if (/已被其他写入方|冲突|方案版本与当前方案不一致|已存在/.test(error.message)) return 409
  return 400
}

/** Shared task and log handlers for the embedded Host and the standalone HTTP service. */
export function createTaskRuntime({ store, stream, targetKey }) {
  if (!store) throw new Error('任务服务需要 openTaskStore 创建的存储。')
  const collectors = createLogCollectors(store, stream, targetKey)
  const pending = new Set()
  let closing

  async function handle(request) {
    async function readBody() {
      const body = await readJson(request.body)
      request.signal?.throwIfAborted()
      if (closing) throw Object.assign(new Error('任务服务已停止。'), { statusCode: 503 })
      return body
    }
    try {
      request.signal?.throwIfAborted()
      const url = new URL(request.url ?? '/', 'http://localhost')
      if (url.pathname === '/health') return json(200, { ok: true, contractVersion: TASK_CONTRACT_VERSION })
      const segments = url.pathname.split('/').filter(Boolean)
      if (segments[0] === 'workbench-sessions' && segments.length === 2) {
        const sessionId = decodeURIComponent(segments[1])
        if (request.method === 'GET') return json(200, { snapshot: store.getWorkbench(sessionId) })
        if (request.method === 'PATCH') {
          const { patch, expectedRevision } = await readBody()
          return json(200, { snapshot: store.updateWorkbench(sessionId, patch, expectedRevision) })
        }
        return json(405, { error: '请使用 GET 或 PATCH。' })
      }
      if (url.pathname === '/log-watches' && request.method === 'POST') {
        const { model, owner, sources: input } = await readBody()
        if (typeof owner !== 'string' || !owner.trim()) throw new Error('日志任务需要会话 ID。')
        const sources = validateSources(input)
        const task = store.createTask({ model, mode: 'real', logWatch: { owner, sources } })
        collectors.start({ taskId: task.id, sources })
        return json(201, store.logView(task.id, owner))
      }
      if (segments[0] !== 'tasks') return json(404, { error: '未知接口。' })

      if (segments.length === 1) {
        if (request.method === 'GET') {
          return json(200, { contractVersion: TASK_CONTRACT_VERSION, tasks: store.recentRealTasks(Number(url.searchParams.get('limit') ?? 20)) })
        }
        if (request.method !== 'POST') return json(405, { error: '请使用 POST 创建任务。' })
        const body = await readBody()
        const task = store.createTask({ ...body, logWatch: undefined })
        return json(201, { contractVersion: TASK_CONTRACT_VERSION, task })
      }

      const id = decodeURIComponent(segments[1])
      if (segments.length === 2) {
        if (request.method === 'GET') {
          const since = Number(url.searchParams.get('since') ?? 0)
          const limit = Number(url.searchParams.get('limit') ?? 1000)
          return json(200, store.snapshot(id, { since, limit }))
        }
        if (request.method === 'PATCH') {
          const body = await readBody()
          if (!Number.isInteger(body.expectedVersion)) {
            return json(428, { error: '修改任务必须携带 expectedVersion。' })
          }
          return json(200, { task: store.updateTask(id, body) })
        }
        return json(405, { error: '请使用 GET 或 PATCH。' })
      }

      if (segments.length !== 3) return json(404, { error: '未知接口。' })
      if (segments[2] === 'redeployment' && request.method === 'GET') {
        return json(200, { task: store.latestRedeployment(id, url.searchParams.get('owner')) })
      }
      if (segments[2] === 'logs' && request.method === 'GET') {
        const params = url.searchParams
        const number = (key) => params.has(key) ? Number(params.get(key)) : undefined
        return json(200, store.readLogRecords(id, request.headers.get('x-log-view') ?? '', {
          after: number('after'), before: number('before'), limit: number('limit'),
          machineId: params.get('machineId'), requestId: params.get('requestId'),
        }))
      }
      if (request.method !== 'POST') return json(405, { error: '请使用 POST。' })
      const action = segments[2]
      const body = await readBody()
      switch (action) {
        case 'redeployment':
          return json(201, { task: store.createRedeployment(id, body.owner) })
        case 'log-view':
          return json(200, store.logView(id, body.owner))
        case 'stop-log-watch': {
          const view = store.stopLogWatch(id, body.owner)
          collectors.stop(id)
          return json(200, view)
        }
        case 'plan': {
          const { plan, expectedVersion } = body
          if (!Number.isInteger(expectedVersion)) {
            return json(428, { error: '保存方案必须携带 expectedVersion。' })
          }
          const task = await store.savePlan(id, plan, { expectedVersion })
          return json(200, { task })
        }
        case 'events':
          return json(201, { event: store.addEvent(id, body) })
        case 'approvals':
          return json(201, { approval: store.recordApproval(id, body) })
        case 'scripts': {
          const result = await store.saveScripts(id, body.files)
          return json(201, result)
        }
        case 'logs': {
          const result = await store.appendLog(id, body.name, body.chunk)
          return json(201, result)
        }
        default:
          return json(404, { error: '未知接口。' })
      }
    } catch (error) {
      return json(statusFor(error), { error: error.message })
    }
  }

  return {
    async dispatch(request) {
      if (closing) return json(503, { error: '任务服务已停止。' })
      const result = handle(request)
      pending.add(result)
      try {
        return await result
      } finally {
        pending.delete(result)
      }
    },
    resume() {
      for (const watch of store.activeLogWatches()) collectors.start(watch)
    },
    close() {
      closing ??= Promise.allSettled(pending).then(() => collectors.close())
      return closing
    },
  }
}

/** HTTP listener used by the standalone CLI. The embedded Host calls the runtime directly. */
export function createTaskService({ store, token = process.env.DSH_DEPLOY_TOKEN, host = '127.0.0.1', logger = console, stream, targetKey } = {}) {
  if (!token && !loopback(host)) throw new Error('绑定非回环地址时必须设置 DSH_DEPLOY_TOKEN。')
  if (!token) logger.warn?.('任务服务未设置 DSH_DEPLOY_TOKEN，仅接受本机请求。')
  const runtime = createTaskRuntime({ store, stream, targetKey })

  async function dispatchHttp(request) {
    const url = new URL(request.url ?? '/', 'http://localhost')
    if (url.pathname !== '/health') {
      if (!authorized(request, token)) return json(401, { error: '缺少有效的访问令牌。' })
      const [resource, , action] = url.pathname.split('/').filter(Boolean)
      const privateEndpoint = resource === 'workbench-sessions' || url.pathname === '/log-watches'
        || ['log-view', 'stop-log-watch', 'redeployment'].includes(action) || (action === 'logs' && request.method === 'GET')
      if (privateEndpoint && !token) {
        const hostname = new URL(`http://${request.headers.host}`).hostname.replace(/^\[|\]$/g, '')
        if ((hostname !== 'localhost' && !(isIP(hostname) && loopback(hostname))) || request.headers.origin) {
          return json(403, { error: '请通过本机任务服务或配置访问令牌。' })
        }
      }
    }
    return runtime.dispatch({ url: url.href, method: request.method, headers: new Headers(request.headers), body: request })
  }

  const server = createServer(async (request, response) => {
    let result
    try {
      result = await dispatchHttp(request)
    } catch (error) {
      result = json(statusFor(error), { error: error.message })
    }
    const payload = await result.text()
    response.writeHead(result.status, { ...Object.fromEntries(result.headers), 'content-length': String(Buffer.byteLength(payload)) })
    response.end(payload)
  })

  let bound
  return {
    server,
    listen({ port = 4319, host: listenHost = host } = {}) {
      if (!token && !loopback(listenHost)) return Promise.reject(new Error('绑定非回环地址时必须设置 DSH_DEPLOY_TOKEN。'))
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, listenHost, () => {
          server.off('error', reject)
          const address = server.address()
          // A hostname can resolve off-loopback; without a token the bound
          // address must still be local, so verify what the OS actually gave us.
          if (!token && address && typeof address === 'object' && !loopback(address.address)) {
            server.close()
            reject(new Error('绑定到非回环地址时必须设置 DSH_DEPLOY_TOKEN。'))
            return
          }
          try {
            runtime.resume()
          } catch (error) {
            server.close()
            void runtime.close()
            reject(error)
            return
          }
          bound = { host: listenHost, port: typeof address === 'object' && address ? address.port : port }
          resolve({ ...bound, url: `http://${listenHost}:${bound.port}` })
        })
      })
    },
    async close() {
      const done = runtime.close()
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve())
        server.closeAllConnections?.()
      })
      await done
    },
  }
}
