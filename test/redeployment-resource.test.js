import assert from 'node:assert/strict'
import test from 'node:test'
import { ownerResource } from '../dsh/infrastructure/http/workbench-access.js'
import { redeploymentResource } from '../dsh/infrastructure/http/redeployment-resource.js'
import { registerDeploymentTaskTool } from '../dsh/tools/deployment-task-tool.js'

const url = 'http://localhost:59610/model-deployment/redeployment?sessionId=s1&taskId=previous-deploy'
const draft = { id: 'new-deploy', sourceTaskId: 'previous-deploy', status: 'planning', planVersion: 1 }

test('only the owner can read the latest draft; HTTP writes are never dispatched', async () => {
  const calls = []
  const resource = ownerResource({ admit: () => ({ peer: { principal: { kind: 'owner' } } }) }, redeploymentResource({
    async latestRedeployment(session, id, signal) { calls.push([session, id]); assert.ok(signal); return draft },
  }))
  const get = await resource(new Request(url))
  assert.equal(get.status, 200)
  assert.equal(get.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await get.json(), { task: draft })
  for (const method of ['POST', 'DELETE']) assert.equal((await resource(new Request(url, { method }))).status, 405)
  assert.equal((await resource(new Request(url.replace('previous-deploy', '..')))).status, 400)
  assert.equal((await resource(new Request(url), { principal: { kind: 'guest' } })).status, 403)
  assert.deepEqual(calls, [['s1', 'previous-deploy']])
})

test('the Skill tool can find and discard an unused draft in its own session', async () => {
  const calls = []
  const definition = registerDeploymentTaskTool({ tools: { register: (value) => value } }, {
    async latestRedeployment(session, id) { calls.push(['latest', session, id]); return id === draft.sourceTaskId ? draft : null },
    async discardRedeployment(session, id) { calls.push(['discard', session, id]); return { ...draft, status: 'cancelled' } },
  })
  const caller = { agent: { session: { id: 's1' } } }
  const latest = { action: 'latest_redeployment', taskId: 'previous-deploy' }
  const discard = { action: 'discard_redeployment', taskId: 'new-deploy' }
  assert.deepEqual(await definition.execute(latest, caller), draft)
  assert.deepEqual(await definition.execute({ ...latest, taskId: 'not-found' }, caller), { task: null })
  await assert.rejects(definition.execute(discard, {}), /DSH 会话/)
  await assert.rejects(definition.execute({ ...discard, planVersion: 1 }, caller), /仅接受 taskId/)
  assert.equal((await definition.execute(discard, caller)).status, 'cancelled')
  assert.deepEqual(calls, [['latest', 's1', 'previous-deploy'], ['latest', 's1', 'not-found'], ['discard', 's1', 'new-deploy']])
})
