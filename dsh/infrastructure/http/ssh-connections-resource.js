import { Readable } from 'node:stream'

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

export function sshConnectionsResource(listConnections) {
  return (request) => {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
    try {
      return Response.json({ machines: listConnections() }, { headers })
    } catch {
      return Response.json({ error: '无法读取本机的 SSH 连接列表。' }, { headers, status: 500 })
    }
  }
}

// DSH Web resources only accept GET/HEAD. Credentials use a dedicated POST handler.
export function sshLoginHandler(requests) {
  return async (req, res) => {
    const send = (status, data) => {
      if (res.destroyed) return
      res.writeHead(status, { ...headers, 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
      res.end(JSON.stringify(data))
    }
    if (req.method !== 'POST') return send(405, { error: 'SSH 登录只接受 POST 请求。' })
    const scheme = req.socket.encrypted ? 'https:' : 'http:'
    let destination
    try {
      destination = new URL(`${scheme}//${req.headers.host ?? ''}`)
    } catch {
      return send(403, { error: '无法确定密码卡片对应的 DSH 地址。' })
    }
    const { origin, 'sec-fetch-site': site } = req.headers
    // The embedded Desktop page can omit Origin or send "null". Its one-time token
    // still authorizes this exact request. Reject known cross-origin requests.
    if ((origin && origin !== 'null' && origin !== destination.origin) || site === 'cross-site' || site === 'same-site') {
      return send(403, { error: '密码卡片的请求来源与当前 DSH 页面不一致。' })
    }
    const peer = req.socket.remoteAddress ?? ''
    const localPeer = peer === '::1' || /^(?:::ffff:)?127\./.test(peer)
    if (scheme === 'http:' && (!localPeer || !['127.0.0.1', 'localhost', '[::1]'].includes(destination.hostname))) {
      return send(403, { error: '请通过本机 DSH 或 HTTPS 填写 SSH 密码。' })
    }
    if (req.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') {
      return send(415, { error: 'SSH 登录信息格式无效。' })
    }
    const token = req.headers['x-model-deployment-ssh-token']
    if (!requests.pending(token)) return send(410, { error: '这次登录请求已结束或过期。' })
    const controller = new AbortController()
    const abort = () => controller.abort()
    res.once('close', abort)
    try {
      const input = await readConnection({ body: Readable.toWeb(req) })
      if (input.check === true) return send(200, { status: requests.pending(token) ? 'awaiting-credentials' : 'expired' })
      const result = await requests.submit(token, input, controller.signal)
      if (!result) return send(410, { error: '这次登录请求已结束或过期。' })
      return send(200, result)
    } catch {
      return send(400, { error: '无法验证本次登录。请检查账号和密码，或重新发起连接。' })
    } finally {
      res.removeListener('close', abort)
    }
  }
}
