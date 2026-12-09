import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createTaskRuntime } from '../dsh/infrastructure/http/task-service.js'
import { createLocalTaskClient } from '../dsh/infrastructure/http/task-client.js'
import { openTaskStore } from '../dsh/infrastructure/storage/task-store.js'
import { createDeploymentTaskService } from '../dsh/service/deployment-task.js'

const owner = 'my/session id'
const model = 'GLM-5.3-Flash'
const scripts = [{ name: 'run_p.sh', sha256: 'a'.repeat(64) }]
const plan = {
  framework: 'vLLM Ascend', deploymentMode: '1P1D', docsVersion: 'v0.30.0', section: 'a3', source: 'https://docs.vllm.ai/example',
  nodes: [{ target: 'ssh-prefill', role: 'prefill' }, { target: 'ssh-decode', role: 'decode' }],
  links: [{ source: 'ssh-prefill', target: 'ssh-decode', type: 'kv', protocol: 'Mooncake' }],
  image: 'local:v1', weights: '/tmp/poc/model', startup: '先 decode 后 proxy', acceptance: '经 proxy 真实推理',
  distribution: [{ target: 'ssh-prefill', destination: '/tmp/poc/script', files: scripts }],
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-rebind-'))
  const store = openTaskStore({ directory })
  const runtime = createTaskRuntime({ store, stream() { assert.fail('重新绑定不应连接远端') } })
  const request = createLocalTaskClient(runtime.dispatch)
  const tasks = createDeploymentTaskService({ request, lookup() { assert.fail('重新绑定不应查询文档') } })
  t.after(async () => {
    await runtime.close()
    store.close()
    await rm(directory, { recursive: true, force: true })
  })
  const running = () => store.createTask({
    model, mode: 'real', status: 'running', plan, planVersion: 2,
    runtime: {
      deploymentOwner: owner, startedAt: '2026-01-01', executionStartedAt: '2026-01-01',
      stepEvidence: {
        inspect: { planVersion: 2, status: 'success', detail: '只读预检完成' },
        prepare: { planVersion: 2, status: 'success', detail: '镜像与权重就绪' },
        distribute: { planVersion: 2, status: 'success', detail: '所需脚本已全部分发（1 项）' },
      },
      delivered: { planVersion: 2, files: ['["ssh-prefill","/tmp/poc/script","run_p.sh"]'] },
    },
  })
  return { store, tasks, running }
}

test('执行中的任务只改分发目标时按重新绑定保存，其他证据随版本平移、分发证据重开', async (t) => {
  const { store, tasks, running } = await fixture(t)
  const task = running()
  const next = await tasks.record(owner, {
    action: 'save_plan', taskId: task.id,
    plan: { ...plan, distribution: [{ ...plan.distribution[0], target: 'ssh-decode' }] },
  })
  assert.equal(next.planVersion, 3)
  assert.equal(next.status, 'running')
  assert.equal(next.startedAt, '2026-01-01')
  assert.equal(next.plan.distribution[0].target, 'ssh-decode')
  assert.equal(next.plan.distribution[0].destination, '/tmp/poc/script')
  assert.deepEqual(next.plan.distribution[0].files, scripts)
  assert.equal(next.steps.prepare.status, 'success')
  assert.equal(next.steps.inspect.detail, '只读预检完成')
  assert.equal(next.steps.distribute.status, 'pending')
  assert.match(next.steps.distribute.detail, /重新绑定/)
  const stored = store.requireTask(task.id)
  assert.equal(stored.runtime.delivered, undefined)
  assert.equal(stored.runtime.stepEvidence.inspect.planVersion, 3)
  await assert.rejects(tasks.record(owner, {
    action: 'step', taskId: task.id, planVersion: 2, step: 'prepare', stepStatus: 'success', evidence: '旧版本证据',
  }), /方案版本已变更/)
})

test('执行中的任务改脚本内容、目录或方案其他字段时要求新建任务', async (t) => {
  const { tasks, running } = await fixture(t)
  const task = running()
  const save = (next) => tasks.record(owner, { action: 'save_plan', taskId: task.id, plan: next })
  await assert.rejects(save({ ...plan, distribution: [{ target: 'ssh-decode', destination: '/tmp/poc/script', files: [{ name: 'run_p.sh', sha256: 'b'.repeat(64) }] }] }), /只可重新绑定分发目标/)
  await assert.rejects(save({ ...plan, distribution: [{ ...plan.distribution[0], target: 'ssh-decode', destination: '/opt/deploy' }] }), /只可重新绑定分发目标/)
  await assert.rejects(save({ ...plan, distribution: [{ ...plan.distribution[0], target: 'ssh-decode' }], image: 'local:v2' }), /只可重新绑定分发目标/)
  await assert.rejects(save({ ...plan, distribution: [] }), /只可重新绑定分发目标/)
})

test('未开始的任务仍可整体改方案，已结束的任务拒绝保存', async (t) => {
  const { store, tasks } = await fixture(t)
  const planning = store.createTask({ model, mode: 'real', status: 'planning', plan, planVersion: 1, runtime: { deploymentOwner: owner } })
  const next = await tasks.record(owner, { action: 'save_plan', taskId: planning.id, plan: { ...plan, image: 'local:v2' } })
  assert.equal(next.planVersion, 2)
  assert.equal(next.plan.image, 'local:v2')
  const ended = store.createTask({ model, mode: 'real', status: 'succeeded', plan, planVersion: 1, runtime: { deploymentOwner: owner } })
  await assert.rejects(tasks.record(owner, { action: 'save_plan', taskId: ended.id, plan: { ...plan, image: 'local:v3' } }), /任务已结束/)
})

test('早期任务里未归一化的方案也能重新绑定分发目标', async (t) => {
  const { store, tasks } = await fixture(t)
  const legacy = { ...plan, distribution: plan.distribution, extraNote: '旧版本保存的方案' }
  const task = store.createTask({ model, mode: 'real', status: 'running', plan: legacy, planVersion: 1, runtime: { deploymentOwner: owner } })
  const next = await tasks.record(owner, {
    action: 'save_plan', taskId: task.id,
    plan: { ...plan, distribution: [{ target: 'ssh-decode', destination: '/tmp/poc/script', files: scripts }] },
  })
  assert.equal(next.planVersion, 2)
  assert.equal(next.plan.distribution[0].target, 'ssh-decode')
  assert.equal(next.steps.distribute.status, 'pending')
})
