function requestOptions({ method, body, viewKey, signal } = {}, token) {
  const headers = { 'content-type': 'application/json' }
  if (token) headers.authorization = `Bearer ${token}`
  if (viewKey) headers['x-log-view'] = viewKey
  return { method: method ?? (body ? 'POST' : 'GET'), body: body && JSON.stringify(body), headers, signal }
}

async function taskResult(response) {
  const result = await response.json()
  if (!response.ok) throw Object.assign(new Error(result.error ?? '任务服务请求失败。'), { statusCode: response.status })
  return result
}

export function createLocalTaskClient(dispatch) {
  return async (path, options) => {
    options?.signal?.throwIfAborted()
    const request = new Request(new URL(path, 'http://localhost'), requestOptions(options))
    return taskResult(await dispatch(request))
  }
}

export async function requestTaskService(path, options) {
  const base = process.env.DSH_DEPLOY_SERVICE_URL ?? `http://127.0.0.1:${process.env.DSH_DEPLOY_PORT ?? 4319}`
  let response
  try {
    const request = requestOptions(options, process.env.DSH_DEPLOY_TOKEN)
    const deadline = AbortSignal.timeout(10000)
    response = await fetch(new URL(path, base), {
      ...request, redirect: 'error', signal: request.signal ? AbortSignal.any([request.signal, deadline]) : deadline,
    })
  } catch (cause) {
    throw new Error('无法连接部署任务服务，请检查 task-service-cli 和 DSH_DEPLOY_SERVICE_URL。', { cause })
  }
  return taskResult(response)
}
