import test from 'node:test'
import assert from 'node:assert/strict'
import { deploymentRunsResource } from '../dsh/infrastructure/http/single-node-run-view.js'

test('execution monitor distinguishes opaque single-node views from legacy views', async () => {
  const route = deploymentRunsResource({ response: () => new Response('legacy') }, { viewStatus: id => id === 'grant' ? { jobId: 'job', stage: 'verify', status: 'succeeded', model: 'M', target: 'node', evidence: 'inference passed', events: [{ at: '2026-01-01', stage: 'verify', message: 'inference passed' }] } : null })
  const request = (id, method = 'GET') => new Request('http://localhost/runs', { method, headers: { 'x-run-view': id } })
  assert.equal(await route(request('old')).text(), 'legacy')
  assert.equal(route(request('single:job')).status, 404)
  assert.equal(route(request('single:grant', 'POST')).status, 405)
  const { runs, logs } = await route(request('single:grant')).json()
  assert.equal(runs[0].status, 'succeeded'); assert.equal(logs[0].message, '[verify] inference passed')
  assert.equal(runs[0].deploymentStage, 'verify')
  assert.equal(runs[0].stageEvidence, 'inference passed')
})
