// Some DSH webserver versions dispatch HTTP resources without applying the
// route's auth setting. Use Connection to admit those requests explicitly.
export function ownerResource(connection, resource) {
  return (request, peer) => {
    const admission = peer ? { peer } : connection.admit(request)
    if (admission.peer?.principal.kind === 'owner') return resource(request)
    const status = admission.rejection ?? 403
    const error = status === 401 ? '请先登录 DSH。' : '当前请求无权访问部署工作台数据。'
    return Response.json({ error }, { status, headers: { 'cache-control': 'no-store' } })
  }
}
