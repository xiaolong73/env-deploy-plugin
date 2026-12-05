import { validateTarget } from '../../domain/ssh-target.js'

export function metricsResource(sampler) {
  return async (request) => {
    const headers = { 'cache-control': 'no-store' }
    if (request.method !== 'GET') return new Response(null, { status: 405, headers })
    try {
      const params = new URL(request.url).searchParams
      const target = validateTarget(params.get('target'))
      const machineId = (params.get('machineId') || target).slice(0, 253)
      const port = params.has('port') ? Number(params.get('port')) : undefined
      const sample = await sampler.sample({ target, machineId, port, refresh: params.get('refresh') === '1' })
      return Response.json(sample, { headers })
    } catch (error) {
      return Response.json({ error: error.message }, { status: 400, headers })
    }
  }
}
