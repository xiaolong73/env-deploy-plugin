import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createLocalTaskClient } from '../dsh/infrastructure/http/task-client.js'
import { createTaskRuntime } from '../dsh/infrastructure/http/task-service.js'
import { openTaskStore } from '../dsh/infrastructure/storage/task-store.js'
import { createDeploymentTaskService } from '../dsh/service/deployment-task.js'
import { registerDeploymentTaskTool } from '../dsh/tools/deployment-task-tool.js'

const owner = 'my/session id'
const model = 'DeepSeek-V4.1-Flash'
const plan = {
  framework: 'vLLM Ascend', deploymentMode: '2P1D', docsVersion: 'v0.30.0', section: 'a3', source: 'https://docs.vllm.ai/example',
  nodes: [{ target: 'user@prefill', role: 'prefill', port: 2201, devices: [1], npuCount: 2 }, { target: 'user@decode', role: 'decode' }],
  links: [{ source: 'user@prefill', target: 'user@decode', type: 'kv', protocol: 'Mooncake' }],
  image: 'local:v1', weights: 'rev1 /data/weights', startup: '等后端就绪再启动 Proxy', acceptance: '经 Proxy 真实推理',
  distribution: [{ target: 'user@prefill', destination: '/opt/deploy', files: ['start.sh', 'config.json'].map((name, i) => ({ name, sha256: (i ? 'b' : 'a').repeat(64) })) }],
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-redeploy-'))
  const store = openTaskStore({ directory })
  const runtime = createTaskRuntime({ store, stream() { assert.fail('重新部署不能连接远端') } })
  const request = createLocalTaskClient(runtime.dispatch)
  const tasks = createDeploymentTaskService({ request, lookup() { assert.fail('重新部署不能查询文档') } })
  t.after(async () => {
    await runtime.close()
    store.close()
    await rm(directory, { recursive: true, force: true })
  })
  const source = (options = {}) => store.createTask({ model, mode: 'real', status: 'succeeded', plan, planVersion: 3,
    runtime: { deploymentOwner: owner, startedAt: '2025-01-01', executionStartedAt: '2025-01-01', finishedAt: '2025-01-02',
      outcomeEvidence: '旧推理结果', stepEvidence: { inspect: { planVersion: 3, status: 'success' }, verify: { planVersion: 3, status: 'success' } },
      delivered: { planVersion: 3, files: ['旧分发'] } }, ...options })
  return { store, tasks, source, request }
}

const redeploy = (tasks, taskId, session = owner) => tasks.record(session, { action: 'redeploy', taskId })

test('重新部署使用同会话历史计划、新建待规划任务而不复制执行证据或查文档', async (t) => {
  const { store, tasks, source } = await fixture(t)
  const original = source()
  const tool = registerDeploymentTaskTool({ tools: { register: (definition) => definition } }, tasks)
  assert.ok(tool.parameters.properties.action.enum.includes('redeploy'))
  assert.equal(await tasks.latestRedeployment(owner, original.id), null)
  const next = await tool.execute({ action: 'redeploy', taskId: original.id }, { agent: { session: { id: owner } } })
  assert.notEqual(next.id, original.id)
  assert.equal(next.sourceTaskId, original.id)
  assert.equal(next.status, 'planning')
  assert.equal(next.planVersion, 1)
  assert.equal(next.version, plan.docsVersion)
  assert.equal(next.source, plan.source)
  assert.equal(next.finishedAt, null)
  assert.equal(next.executionStartedAt, undefined)
  assert.equal(next.outcomeEvidence, undefined)
  assert.deepEqual(Object.keys(next.steps), ['plan'])
  assert.deepEqual(store.requireTask(next.id).plan, original.plan)
  assert.deepEqual(store.requireTask(next.id).runtime, { startedAt: next.createdAt, deploymentOwner: owner, sourceTaskId: original.id })
  assert.deepEqual(store.requireTask(original.id), original)
  assert.deepEqual(await tasks.latestRedeployment(owner, original.id), next)
  assert.deepEqual(await tasks.record(owner, { action: 'status', taskId: next.id }), next)
  await assert.rejects(tasks.record(owner, { action: 'save_plan', taskId: next.id, plan: { ...plan, image: 'local:v2' } }), /原机器和原参数/)
})

test('重新部署拒绝非本会话、活动或方案不完整的来源，和并发或已有活动重复提交', async (t) => {
  const { tasks, source, store } = await fixture(t)
  const original = source({ status: 'failed' })
  await assert.rejects(redeploy(tasks, original.id, 'other'), /不是当前会话/)
  await assert.rejects(tasks.latestRedeployment('other', original.id), /不是当前会话/)
  await assert.rejects(redeploy(tasks, source({ mode: 'mock' }).id), /不是当前会话/)
  await assert.rejects(redeploy(tasks, source({ status: 'running' }).id), /已结束/)
  await assert.rejects(redeploy(tasks, source({ plan: { nodes: plan.nodes } }).id), /完整/)
  await assert.rejects(tasks.record(owner, { action: 'redeploy', taskId: original.id, plan }), /不接受方案修改/)
  const attempted = await Promise.allSettled([redeploy(tasks, original.id), redeploy(tasks, original.id)])
  const next = attempted.find(({ status }) => status === 'fulfilled').value
  const failure = attempted.find(({ status }) => status === 'rejected').reason
  assert.equal(failure.statusCode, 409)
  assert.match(failure.message, /已有活动的重新部署/)
  // More newest rows than the global task-list limit cannot hide an active duplicate.
  for (let i = 0; i <= 100; i++) store.createTask({ id: `task-other-${i}`, model, mode: 'real' })
  await assert.rejects(redeploy(tasks, original.id), /已有活动的重新部署/)
  await assert.rejects(tasks.discardRedeployment('other', next.id), /不是当前会话/)
  await assert.rejects(tasks.discardRedeployment(owner, original.id), /只可放弃/)
  const ended = await tasks.discardRedeployment(owner, next.id)
  assert.equal(ended.status, 'cancelled')
  assert.match(ended.outcomeEvidence, /用户放弃/)
  await assert.rejects(tasks.discardRedeployment(owner, next.id), /只可放弃/)
  assert.deepEqual(await tasks.latestRedeployment(owner, original.id), ended)
  const retry = await redeploy(tasks, original.id)
  assert.notEqual(retry.id, next.id)
  assert.deepEqual(await tasks.latestRedeployment(owner, original.id), retry)
})

test('重新部署必须重新预检，远端核验和上传逐文件积累证据，变更会使已确认阶段失效', async (t) => {
  const { tasks, source } = await fixture(t)
  const original = source()
  const next = await redeploy(tasks, original.id)
  const binding = { taskId: next.id, planVersion: next.planVersion }
  const begin = () => tasks.record(owner, { action: 'start', ...binding })
  const pass = (step, stepStatus = 'success') => tasks.record(owner, { action: 'step', ...binding, step, stepStatus, evidence: `本次检查 ${step}` })
  await assert.rejects(begin(), /预检/)
  await pass('inspect', 'warning')
  await assert.rejects(begin(), /预检/)
  await pass('inspect')
  const started = await begin()
  assert.equal(started.sourceTaskId, original.id)
  assert.equal(started.status, 'running')
  await assert.rejects(tasks.discardRedeployment(owner, next.id), /只可放弃/)
  assert.equal((await tasks.assertRunning(owner, next.id, next.planVersion)).sourceTaskId, original.id)
  await assert.rejects(pass('prepare'), /全部脚本分发/)
  const row = { ...plan.distribution[0], port: plan.nodes[0].port }
  const [script, config] = row.files
  const reuse = (first, second, port = row.port) => tasks.recordDelivery(owner, { ...binding, action: 'reuse', status: 'partial', targets: [{
    ...row, port, status: 'partial', files: [{ ...script, status: first }, { ...config, status: second }],
  }] })
  const push = () => tasks.recordDelivery(owner, { ...binding, action: 'push', status: 'uploaded', targets: [{ ...row, status: 'uploaded', files: [config] }] })
  assert.match((await reuse('reused', 'mismatch', 2202)).steps.distribute.detail, /0\/2/)
  const partial = await reuse('reused', 'mismatch')
  assert.equal(partial.steps.distribute.status, 'warning')
  assert.match(partial.steps.distribute.detail, /上传 0 项，核验复用 1 项/)
  await assert.rejects(pass('prepare'), /全部脚本分发/)
  const complete = await push()
  assert.equal(complete.steps.distribute.status, 'success')
  assert.match(complete.steps.distribute.detail, /上传 1 项，核验复用 1 项/)
  assert.equal((await reuse('skipped', 'skipped')).steps.distribute.status, 'success')
  assert.match((await reuse('reused', 'reused')).steps.distribute.detail, /上传 1 项，核验复用 1 项/)
  await pass('prepare')
  const reopened = await reuse('reused', 'unreadable')
  assert.equal(reopened.steps.distribute.status, 'warning')
  assert.equal(reopened.steps.prepare.status, 'pending')
  await assert.rejects(pass('prepare'), /全部脚本分发/)
  assert.match((await reuse('reused', 'reused')).steps.distribute.detail, /上传 0 项，核验复用 2 项/)
  assert.match((await push()).steps.distribute.detail, /上传 1 项，核验复用 1 项/)
  const ordinary = source({ status: 'running' })
  await assert.rejects(tasks.recordDelivery(owner, { action: 'reuse', taskId: ordinary.id, planVersion: ordinary.planVersion }), /只有重新部署任务/)
})
