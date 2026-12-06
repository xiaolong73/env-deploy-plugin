const headers = { 'cache-control': 'no-store' }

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
