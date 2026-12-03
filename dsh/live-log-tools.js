import { isTaskId } from './contract.js'
import { validateSources } from './log-watch.js'

function taskPath(id) {
  if (!isTaskId(id)) throw new Error('请提供日志任务 ID。')
  return `/tasks/${id}`
}

async function service(path, { body, viewKey, signal } = {}) {
  const base = process.env.DSH_DEPLOY_SERVICE_URL ?? `http://127.0.0.1:${process.env.DSH_DEPLOY_PORT ?? 4319}`
  const headers = { 'content-type': 'application/json' }
  if (process.env.DSH_DEPLOY_TOKEN) headers.authorization = `Bearer ${process.env.DSH_DEPLOY_TOKEN}`
  if (viewKey) headers['x-log-view'] = viewKey
  let response
  try {
    response = await fetch(new URL(path, base), {
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers, redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
    })
  } catch (cause) {
    throw new Error('无法连接部署任务服务，请检查 task-service-cli 和 DSH_DEPLOY_SERVICE_URL。', { cause })
  }
  const result = await response.json()
  if (!response.ok) throw Object.assign(new Error(result.error ?? '任务服务请求失败。'), { statusCode: response.status })
  return result
}

const output = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, { viewKey, ...result }) => [{ type: 'text', text: JSON.stringify(result) }],
}

export function registerLogWatchTool(ctx) {
  return ctx.tools.register({
    name: 'watch_deployment_logs',
    description: '在当前会话登记真实部署日志采集。start 持续通过 SSH 跟读指定来源，open 打开已有日志任务，stop 停止采集并保留历史。',
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['start', 'open', 'stop'] }, model: { type: 'string' }, taskId: { type: 'string' },
        sources: { type: 'array', minItems: 1, maxItems: 32, items: {
          type: 'object', required: ['target', 'componentId', 'kind', 'name'], additionalProperties: false,
          properties: {
            target: { type: 'string', description: 'SSH 别名或 user@host' }, machineId: { type: 'string' },
            componentId: { type: 'string' }, kind: { enum: ['docker', 'systemd', 'file'], type: 'string' },
            name: { type: 'string', description: '容器名、unit 名或绝对日志文件路径' },
          },
        } },
      },
    },
    output: { ...output, presentationMeta: (_args, result) => ({ modelDeploymentLogView: result }) },
    async execute({ action, model, taskId, sources: input }, { agent, callId, signal }) {
      const owner = agent?.session.id
      if (!owner) throw new Error('请在 DSH 会话中打开部署日志。')
      if (action === 'start') {
        const sources = validateSources(input)
        if (!model?.trim()) throw new Error('请提供模型名。')
        const approval = await ctx.approval.request({ agent, callId, signal, toolName: 'watch_deployment_logs',
          reason: '通过 SSH 持续采集并归档以下日志，直至停止采集：\n' + sources.map((s) => `${s.target} · ${s.componentId} · ${s.kind} ${s.name}`).join('\n') })
        if (approval !== 'allowed-once') throw new Error('日志采集未获批准。')
        return service('/log-watches', { body: { model, owner, sources }, signal })
      }
      return service(`${taskPath(taskId)}/${action === 'stop' ? 'stop-log-watch' : 'log-view'}`, { body: { owner }, signal })
    },
  })
}

export function registerRealLogQuery(ctx) {
  return ctx.tools.register({
    name: 'get_deployment_logs', description: '只读查询当前会话的真实日志。默认取最近记录，可按机器、请求 ID 或 before/after 游标补查。',
    parameters: { type: 'object', additionalProperties: false, required: ['taskId'], properties: {
      taskId: { type: 'string' }, machineId: { type: 'string' }, requestId: { type: 'string' },
      before: { type: 'integer', minimum: 0 }, after: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 50 },
    } },
    output,
    async execute({ taskId, limit = 20, ...filters }, { agent, signal }) {
      if (!agent?.session.id) throw new Error('请在 DSH 会话中读取部署日志。')
      const path = taskPath(taskId)
      const { viewKey } = await service(`${path}/log-view`, { body: { owner: agent.session.id }, signal })
      const page = await service(`${path}/logs?${new URLSearchParams({ ...filters, limit })}`, { viewKey, signal })
      // Keep individual long traceback lines bounded in the model context. The UI retains the archived text.
      for (const log of page.logs) {
        if (log.message.length > 1200) log.message = log.message.slice(0, 900) + '…（截断）…' + log.message.slice(-240)
      }
      return { taskId, mode: 'real', ...page }
    },
  })
}

export async function liveLogResponse(request) {
  const headers = { 'cache-control': 'no-store' }
  if (request.method !== 'GET') return new Response(null, { status: 405, headers })
  try {
    const params = new URL(request.url).searchParams
    const path = taskPath(params.get('taskId'))
    params.delete('taskId')
    const viewKey = request.headers.get('x-log-view')
    if (!viewKey) return Response.json({ error: '缺少日志视图。' }, { status: 403, headers })
    const page = await service(`${path}/logs?${params}`, { viewKey, signal: request.signal })
    return Response.json(page, { headers })
  } catch (error) {
    return Response.json({ error: error.message }, { status: error.statusCode ?? 502, headers })
  }
}
