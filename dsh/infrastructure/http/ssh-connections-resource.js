const MAX_REQUEST_BYTES = 8192
const headers = { 'cache-control': 'no-store' }

async function readConnection(request) {
  const reader = request.body?.getReader()
  if (!reader) throw new Error('请填写 SSH 连接信息。')
  const decoder = new TextDecoder()
  let encoded = 0
  let text = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      encoded += value.byteLength
      if (encoded > MAX_REQUEST_BYTES) {
        await reader.cancel()
        throw new Error('SSH 连接信息过长。')
      }
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
  try {
    const input = JSON.parse(text + decoder.decode())
    if (input && typeof input === 'object' && !Array.isArray(input)) return input
  } catch {
    // Avoid reflecting JSON parser messages, which can include the submitted password.
  }
  throw new Error('SSH 连接信息格式无效。')
}

export function sshConnectionsResource({ listConnections, registerConnection }) {
  const failure = (error, status) => Response.json({ error }, { headers, status })
  return async (request) => {
    if (request.method === 'GET') {
      try {
        return Response.json({ machines: listConnections() }, { headers })
      } catch {
        return failure('无法读取本机的 SSH 连接列表。', 500)
      }
    }
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
    }
    const url = new URL(request.url)
    if (request.headers.get('origin') !== url.origin) return failure('请在 DSH 工作台内提交 SSH 连接信息。', 403)
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      return failure('请通过本机 DSH 或 HTTPS 提交 SSH 密码。', 403)
    }
    if (request.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') {
      return failure('SSH 连接信息须使用 JSON 提交。', 415)
    }
    try {
      const input = await readConnection(request)
      const machine = await registerConnection(input, { signal: request.signal })
      return Response.json({ machine }, { headers })
    } catch (error) {
      return failure(error.message, 400)
    }
  }
}
