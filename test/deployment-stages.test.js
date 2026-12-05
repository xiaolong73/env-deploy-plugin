import assert from 'node:assert/strict'
import test from 'node:test'
import { deploymentStages } from '../src/client/deployment-stages.ts'
import { realDeploymentApproval, realDeploymentPlan } from '../src/client/real-deployment-summary.ts'

const task = { id: 'task-real', model: 'DeepSeek-V4.1-Flash', status: 'planning', planVersion: 0, startedAt: null, finishedAt: null }

test('真实会话显示独立分发和启动阶段，机器登记不等于探测成功', () => {
  const empty = deploymentStages({})
  assert.deepEqual(empty.steps.map(({ id }) => id), ['inspect', 'plan', 'prepare', 'distribute', 'start', 'verify'])
  const view = deploymentStages({ selected: true, registeredCount: 2 })
  assert.equal(view.current[0].id, 'inspect')
  assert.match(view.steps[0].detail, /已登记 2 台/)
  assert.equal(view.steps[0].status, 'pending')
  assert.equal(view.steps[1].status, 'pending')
})

test('真实阶段只采纳当前任务的阶段证据，不看独立脚本和上传记录', () => {
  const view = deploymentStages({
    task: { ...task, status: 'running', steps: {
      inspect: { status: 'success', detail: '探测通过' }, plan: { status: 'success' },
      prepare: { status: 'running' }, distribute: { status: 'warning', detail: '只分发 1/2 项' },
    } },
    phases: [{ id: 'verify', status: 'success' }],
    operations: { progress: 'transferring', delivery: { status: 'uploaded' } },
    runs: [{ kind: 'script', status: 'running' }, { kind: 'image', status: 'failed' }],
  })
  assert.deepEqual(view.current.map(({ id }) => id), ['prepare'])
  assert.deepEqual(view.steps.map(({ status }) => status), ['success', 'success', 'running', 'warning', 'pending', 'pending'])
  assert.equal(view.steps[3].detail, '只分发 1/2 项')
  assert.equal(view.ended, false)
})

test('关联当前方案的实时分发仅覆盖未完成的分发阶段', () => {
  const running = { ...task, status: 'running' }
  const active = deploymentStages({ task: running, planDeliveryProgress: 'transferring' })
  assert.deepEqual(active.current.map(({ id }) => id), ['distribute'])
  assert.equal(active.steps[3].status, 'running')
  const withoutTask = deploymentStages({ planDeliveryProgress: 'transferring' })
  assert.equal(withoutTask.steps[3].status, 'pending')
  for (const status of ['success', 'skipped']) {
    const view = deploymentStages({ task: { ...running, steps: { distribute: { status } } }, planDeliveryProgress: 'denied' })
    assert.equal(view.steps[3].status, status)
  }
})

test('待送审与对话审批卡激活不同，新版本不继承旧版本审批', () => {
  const pending = { ...task, status: 'awaiting-approval', planVersion: 2, approvalState: 'pending', steps: { plan: { status: 'approval' } } }
  assert.equal(deploymentStages({ task: pending }).current[0].id, 'plan')
  assert.equal(realDeploymentApproval(pending).label, '待送审')
  assert.match(realDeploymentApproval(pending, true).detail, /当前 DSH 对话.*审批卡片确认/)
  const approved = { ...pending, approvalState: 'approved', steps: { inspect: { status: 'success' }, plan: { status: 'success' } } }
  assert.equal(realDeploymentApproval(approved).label, '已批准')
  assert.equal(deploymentStages({ task: approved }).current[0].id, 'prepare')
  assert.equal(realDeploymentApproval({ ...pending, approvalState: 'denied' }).label, '未批准')
  assert.equal(realDeploymentApproval({ ...pending, planVersion: 3 }).label, '待送审')
})

test('结束的任务不宣称所有阶段成功，Mock 保留独立的五阶段', () => {
  const failed = deploymentStages({ task: { ...task, status: 'failed', steps: { inspect: { status: 'failed' } } } })
  assert.equal(failed.ended, true)
  assert.equal(failed.steps[0].status, 'failed')
  assert.equal(failed.steps.at(-1).status, 'pending')
  assert.deepEqual(failed.current, [])
  const mock = deploymentStages({ mock: true, task, phases: [{ id: 'inspect', status: 'success' }, { id: 'save_plan', status: 'approval' }] })
  assert.deepEqual(mock.steps.map(({ id }) => id), ['inspect', 'plan', 'prepare', 'deploy', 'verify'])
  assert.equal(mock.current[0].id, 'plan')
})

test('真实拓扑只有当前版本保存的目标、设备和显式连接', () => {
  assert.deepEqual(realDeploymentPlan(task), { id: 'task-real' })
  const view = realDeploymentPlan({ ...task, planVersion: 2, plan: {
    nodes: [{ target: 'p', hostname: 'prefill-01', role: 'prefill', devices: [1, 4], npuCount: 8 },
      { target: 'd', role: 'decode' }],
    links: [{ source: 'p', target: 'd', type: 'kv', protocol: 'HCCL' },
      { source: 'd', target: 'not-allocated', type: 'http', protocol: 'HTTP' }],
    image: 'image', weights: 'weights', startup: 'start', acceptance: 'verify',
  } })
  assert.equal(view.version, 'v2')
  assert.deepEqual(view.components.map(({ id, placements }) => [id, placements[0].devices]), [['p', [1, 4]], ['d', []]])
  assert.deepEqual(view.connections.map(({ source, target, protocol }) => [source, target, protocol]), [['p', 'd', 'HCCL']])
  assert.equal(view.machines[0].online, false)
  assert.equal(view.parameters['验收标准'], 'verify')
})
