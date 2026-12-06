import { singleNodeRun } from '../../service/single-node-deployment.js'

// Reuse the workbench execution monitor. A task id is not a read capability.
export function deploymentRunsResource(scriptRuns, jobs) {
  return (request) => {
    const view = request.headers.get('x-run-view') ?? ''
    if (!view.startsWith('single:')) return scriptRuns.response(request)
    const headers = { 'cache-control': 'no-store' }
    if (request.method !== 'GET') return new Response(null, { status: 405, headers })
    const job = jobs.viewStatus(view.slice(7))
    if (!job) return Response.json({ error: '部署记录不可用或已过期。' }, { status: 404, headers })
    const logs = job.events.map((event, index) => ({ id: `${job.jobId}:${event.seq ?? index}`, time: event.at, machineId: job.target, componentId: job.jobId, source: '脚本执行', message: `[${event.stage}] ${event.message}` }))
    const run = { ...singleNodeRun(job), lastLog: logs.at(-1) }
    return Response.json({ runs: [run], logs }, { headers })
  }
}
