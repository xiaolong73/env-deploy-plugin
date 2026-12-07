const headers = { 'cache-control': 'no-store' }

export function workbenchSessionResource(read) {
  return async (request) => {
    if (request.method !== 'GET') return Response.json({ error: '请使用 GET。' }, { status: 405, headers: { ...headers, allow: 'GET' } })
    try {
      const id = new URL(request.url).searchParams.get('sessionId')
      const snapshot = await read(id, request.signal)
      return Response.json({ snapshot }, { headers })
    } catch (error) {
      return Response.json({ error: error.message }, { status: error.statusCode ?? 400, headers })
    }
  }
}
