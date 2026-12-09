import { isTaskId } from '../../domain/contract.js'

const headers = { 'cache-control': 'no-store' }

export function redeploymentResource(deploymentTasks) {
  const respond = (data, status = 200) => Response.json(data, { status, headers })
  return async (request) => {
    if (request.method !== 'GET') {
      return Response.json({ error: '不支持的请求方法。' }, { status: 405, headers: { ...headers, allow: 'GET' } })
    }
    const url = new URL(request.url)
    const owner = url.searchParams.get('sessionId')
    const taskId = url.searchParams.get('taskId')
    if (!owner || owner.length > 255 || !isTaskId(taskId)) return respond({ error: '请提供当前会话和来源部署任务。' }, 400)
    try {
      const task = await deploymentTasks.latestRedeployment(owner, taskId, request.signal)
      return respond({ task })
    } catch (error) {
      return respond({ error: error.message || '无法读取重新部署任务。' }, error.statusCode ?? 400)
    }
  }
}
