export async function requestTaskService(path, { method, body, viewKey, signal } = {}) {
  const base = process.env.DSH_DEPLOY_SERVICE_URL ?? `http://127.0.0.1:${process.env.DSH_DEPLOY_PORT ?? 4319}`
  const headers = { 'content-type': 'application/json' }
  if (process.env.DSH_DEPLOY_TOKEN) headers.authorization = `Bearer ${process.env.DSH_DEPLOY_TOKEN}`
  if (viewKey) headers['x-log-view'] = viewKey
  let response
  try {
    response = await fetch(new URL(path, base), {
      method: method ?? (body ? 'POST' : 'GET'), body: body && JSON.stringify(body), headers, redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
    })
  } catch (cause) {
    throw new Error('无法连接部署任务服务，请检查 task-service-cli 和 DSH_DEPLOY_SERVICE_URL。', { cause })
  }
  const result = await response.json()
  if (!response.ok) throw Object.assign(new Error(result.error ?? '任务服务请求失败。'), { statusCode: response.status })
  return result
}
