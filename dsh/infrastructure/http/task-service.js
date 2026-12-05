import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { isIP } from 'node:net'
import { TASK_CONTRACT_VERSION } from '../../domain/contract.js'
import { createLogCollectors, validateSources } from '../../service/log-watch.js'

const defaultLimit = 1024 * 1024

function loopback(host) {
  return host === 'localhost' || host === '::1' || /^127\./.test(host) || /^::ffff:127\./i.test(host)
}

function send(response, status, body) {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
    'cache-control': 'no-store',
  })
  response.end(payload)
}

function authorized(request, token) {
  if (!token) return true
  const header = request.headers.authorization ?? ''
  const expected = `Bearer ${token}`
  if (header.length !== expected.length) return false
  return timingSafeEqual(Buffer.from(header), Buffer.from(expected))
}

async function readJson(request, limit = defaultLimit) {
  const chunks = []
  let bytes = 0
  for await (const chunk of request) {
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

/**
 * Local HTTP facade over the task store. This is the scaffolding for the
 * resident deployment service: DSH tools and the workbench read the same task.
 * @param {{ store: ReturnType<typeof import('../storage/task-store.js').openTaskStore>, stream: import('../ssh/ssh-service.js').SshService['stream'], token?: string, host?: string, logger?: Pick<Console, 'warn'> }} options
 */
export function createTaskService({ store, token = process.env.DSH_DEPLOY_TOKEN, host = '127.0.0.1', logger = console, stream } = {}) {
  if (!store) throw new Error('任务服务需要 openTaskStore 创建的存储。')
  if (!token && !loopback(host)) throw new Error('绑定非回环地址时必须设置 DSH_DEPLOY_TOKEN。')
  if (!token) logger.warn?.('任务服务未设置 DSH_DEPLOY_TOKEN，仅接受本机请求。')

  const collectors = createLogCollectors(store, stream)
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://localhost')
      if (url.pathname === '/health') return send(response, 200, { ok: true, contractVersion: TASK_CONTRACT_VERSION })
      if (!authorized(request, token)) return send(response, 401, { error: '缺少有效的访问令牌。' })

      const segments = url.pathname.split('/').filter(Boolean)
      const logEndpoint = url.pathname === '/log-watches' || ['log-view', 'stop-log-watch'].includes(segments[2]) || (segments[2] === 'logs' && request.method === 'GET')
      if (logEndpoint && !token) {
        const host = new URL(`http://${request.headers.host}`).hostname.replace(/^\[|\]$/g, '')
        if ((host !== 'localhost' && !(isIP(host) && loopback(host))) || request.headers.origin) {
          return send(response, 403, { error: '请通过本机任务服务或配置访问令牌。' })
        }
      }
      if (url.pathname === '/log-watches' && request.method === 'POST') {
        const { model, owner, sources: input } = await readJson(request)
        if (typeof owner !== 'string' || !owner.trim()) throw new Error('日志任务需要会话 ID。')
        const sources = validateSources(input)
        const task = store.createTask({ model, mode: 'real', logWatch: { owner, sources } })
        collectors.start({ taskId: task.id, sources })
        return send(response, 201, store.logView(task.id, owner))
      }
      if (segments[0] !== 'tasks') return send(response, 404, { error: '未知接口。' })

      if (segments.length === 1) {
        if (request.method !== 'POST') return send(response, 405, { error: '请使用 POST 创建任务。' })
        const body = await readJson(request)
        const task = store.createTask({ ...body, logWatch: undefined })
        return send(response, 201, { contractVersion: TASK_CONTRACT_VERSION, task })
      }

      const id = decodeURIComponent(segments[1])
      if (segments.length === 2) {
        if (request.method === 'GET') {
          const since = Number(url.searchParams.get('since') ?? 0)
          const limit = Number(url.searchParams.get('limit') ?? 1000)
          return send(response, 200, store.snapshot(id, { since, limit }))
        }
        if (request.method === 'PATCH') {
          const body = await readJson(request)
          if (!Number.isInteger(body.expectedVersion)) {
            return send(response, 428, { error: '修改任务必须携带 expectedVersion。' })
          }
          return send(response, 200, { task: store.updateTask(id, body) })
        }
        return send(response, 405, { error: '请使用 GET 或 PATCH。' })
      }

      if (segments.length !== 3) return send(response, 404, { error: '未知接口。' })
      if (segments[2] === 'logs' && request.method === 'GET') {
        const params = url.searchParams
        const number = (key) => params.has(key) ? Number(params.get(key)) : undefined
        return send(response, 200, store.readLogRecords(id, request.headers['x-log-view'] ?? '', {
          after: number('after'), before: number('before'), limit: number('limit'),
          machineId: params.get('machineId'), requestId: params.get('requestId'),
        }))
      }
      if (request.method !== 'POST') return send(response, 405, { error: '请使用 POST。' })
      const action = segments[2]
      const body = await readJson(request)
      switch (action) {
        case 'log-view':
          return send(response, 200, store.logView(id, body.owner))
        case 'stop-log-watch': {
          const view = store.stopLogWatch(id, body.owner)
          collectors.stop(id)
          return send(response, 200, view)
        }
        case 'plan': {
          const { plan, expectedVersion } = body
          if (!Number.isInteger(expectedVersion)) {
            return send(response, 428, { error: '保存方案必须携带 expectedVersion。' })
          }
          const task = await store.savePlan(id, plan, { expectedVersion })
          return send(response, 200, { task })
        }
        case 'events':
          return send(response, 201, { event: store.addEvent(id, body) })
        case 'approvals':
          return send(response, 201, { approval: store.recordApproval(id, body) })
        case 'scripts': {
          const result = await store.saveScripts(id, body.files)
          return send(response, 201, result)
        }
        case 'logs': {
          const result = await store.appendLog(id, body.name, body.chunk)
          return send(response, 201, result)
        }
        default:
          return send(response, 404, { error: '未知接口。' })
      }
    } catch (error) {
      send(response, statusFor(error), { error: error.message })
    }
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
          for (const watch of store.activeLogWatches()) collectors.start(watch)
          bound = { host: listenHost, port: typeof address === 'object' && address ? address.port : port }
          resolve({ ...bound, url: `http://${listenHost}:${bound.port}` })
        })
      })
    },
    close() {
      collectors.close()
      return new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve())
        server.closeAllConnections?.()
      })
    },
  }
}
