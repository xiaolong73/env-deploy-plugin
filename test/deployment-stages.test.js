import assert from 'node:assert/strict'
import test from 'node:test'
import { deploymentStages } from '../src/client/deployment-stages.ts'
import { realDeploymentPlan } from '../src/client/real-deployment-summary.ts'

const task = { id: 'task-real', model: 'DeepSeek-V4.1-Flash', status: 'planning', planVersion: 0, startedAt: null, finishedAt: null }

test('真实会话显示独立分发和启动阶段，机器登记不等于探测成功', () => {
  const empty = deploymentStages({})
  assert.deepEqual(empty.steps.map(({ id }) => id), ['inspect', 'plan', 'distribute', 'prepare', 'start', 'verify'])
  const view = deploymentStages({ registeredCount: 2 })
  assert.equal(view.current[0].id, 'inspect')
  assert.match(view.steps[0].detail, /已登记 2 台/)
  assert.equal(view.steps[0].status, 'pending')
  assert.equal(view.steps[1].status, 'pending')
})

test('章节、方案预览或已同步的脚本使总览推进到部署方案', () => {
  for (const parameters of [{ selected: true }, { preview: true }, { operations: { scripts: [{ path: 'start.sh', versions: [] }] } }]) {
    const view = deploymentStages({ ...parameters, operations: { probeActivity: 'running', ...parameters.operations } })
    assert.equal(view.current[0].id, 'plan')
    assert.notEqual(view.steps[0].status, 'success')
  }
})

test('SSH 环境检查和资源检查实时对应各自阶段，回执仍需验收', () => {
  const machines = [{ target: 'node', port: 2222 }]
  const planning = deploymentStages({ task, operations: { machines, probeActivity: 'running' } })
  assert.equal(planning.current[0].id, 'inspect')
  assert.equal(planning.current[0].status, 'running')
  const checked = deploymentStages({ task, operations: { machines, probeActivity: 'checked' } })
  assert.match(checked.steps[0].detail, /等待同步/)
  assert.equal(checked.steps[0].status, 'pending')
  const prepared = deploymentStages({ task, operations: { machines, probe: [{ ...machines[0], reachable: true }] } })
  assert.equal(prepared.steps[0].status, 'success')

  const running = { ...task, status: 'running', steps: { plan: { status: 'success' }, distribute: { status: 'success' } } }
  const checking = deploymentStages({ task: running, operations: { prepareProbeActivity: 'running', probeActivity: 'running' } })
  assert.equal(checking.current[0].id, 'prepare')
  assert.equal(checking.current[0].status, 'running')
  const assets = deploymentStages({ task: running, operations: { prepareProbeActivity: 'checked' } })
  assert.equal(assets.current[0].id, 'prepare')
  assert.equal(assets.current[0].status, 'pending')
  assert.match(assets.current[0].detail, /等待核对各节点/)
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
  assert.deepEqual(view.steps.map(({ status }) => status), ['success', 'success', 'warning', 'running', 'pending', 'pending'])
  assert.equal(view.steps.find(({ id }) => id === 'distribute').detail, '只分发 1/2 项')
  assert.equal(view.ended, false)
})

test('关联当前方案的实时分发仅覆盖未完成的分发阶段', () => {
  const running = { ...task, status: 'running' }
  const active = deploymentStages({ task: running, planDeliveryProgress: 'transferring' })
  assert.deepEqual(active.current.map(({ id }) => id), ['distribute'])
  assert.equal(active.steps.find(({ id }) => id === 'distribute').status, 'running')
  const withoutTask = deploymentStages({ planDeliveryProgress: 'transferring' })
  assert.equal(withoutTask.steps.find(({ id }) => id === 'distribute').status, 'pending')
  for (const status of ['success', 'skipped']) {
    const view = deploymentStages({ task: { ...running, steps: { distribute: { status } } }, planDeliveryProgress: 'transferring' })
    assert.equal(view.steps.find(({ id }) => id === 'distribute').status, status)
  }
})

test('已保存方案推进到分发阶段，跳过分发后推进到资源准备', () => {
  const saved = { ...task, status: 'planning', planVersion: 2, steps: { plan: { status: 'success' } } }
  assert.equal(deploymentStages({ task: saved }).current[0].id, 'distribute')
  const running = { ...saved, status: 'running', steps: { ...saved.steps, distribute: { status: 'skipped' } } }
  assert.equal(deploymentStages({ task: running }).current[0].id, 'prepare')
})

test('结束的任务按实际证据保留各阶段状态', () => {
  const failed = deploymentStages({ task: { ...task, status: 'failed', steps: { inspect: { status: 'failed' } } } })
  assert.equal(failed.ended, true)
  assert.equal(failed.steps[0].status, 'failed')
  assert.equal(failed.steps.at(-1).status, 'pending')
  assert.deepEqual(failed.current, [])
})

test('未执行成功的探测命令不算检查失败', () => {
  const nodes = [{ target: 'node', port: 2222, role: 'colocated' }]
  const running = { ...task, status: 'running', planVersion: 1, plan: { nodes, links: [] },
    steps: { plan: { status: 'success' }, distribute: { status: 'success' } } }
  const machine = { target: 'node', port: 2222, reachable: true, npuCount: 8, docker: '28.5.0',
    checks: [{ command: 'hostname', exitCode: 0 }, { command: 'df -hP /', exitCode: null }] }
  assert.equal(deploymentStages({ task: running, operations: { probe: [machine] } }).steps[0].status, 'success')
  assert.equal(deploymentStages({ task: running, operations: { probe: [{ ...machine,
    checks: [{ command: 'hostname', exitCode: 0 }, { command: 'df -hP /', exitCode: 2 }] }] } }).steps[0].status, 'warning')
})

test('结束的任务仍展示已采集的环境探测证据', () => {
  const succeeded = { ...task, status: 'succeeded', planVersion: 1, plan: {
    nodes: [{ target: 'node', port: 2222, role: 'colocated' }], links: [],
  }, steps: {
    plan: { status: 'success' }, distribute: { status: 'success' }, prepare: { status: 'success' },
    start: { status: 'success' }, verify: { status: 'success' },
  } }
  const view = deploymentStages({ task: succeeded, operations: { probe: [{ target: 'node', reachable: true, port: 2222 }] } })
  assert.equal(view.ended, true)
  assert.equal(view.steps[0].status, 'success')
  assert.match(view.steps[0].detail, /已采集 1 台的 SSH 探测结果/)
  assert.equal(view.steps.filter(({ status }) => status === 'success').length, 6)
})

test('重新部署仅使用本次记录的预检证据，不沿用会话中的历史探测', () => {
  const draft = { ...task, sourceTaskId: task.id, status: 'planning', planVersion: 1,
    plan: { nodes: [{ target: 'node', port: 2222, role: 'colocated' }], links: [] },
    steps: { plan: { status: 'success' } } }
  const operations = { probe: [{ target: 'node', reachable: true, port: 2222 }] }
  assert.equal(deploymentStages({ task: draft, operations }).steps[0].status, 'pending')
  const inspected = { ...draft, steps: { ...draft.steps, inspect: { status: 'success', detail: '本次预检' } } }
  assert.equal(deploymentStages({ task: inspected, operations }).steps[0].detail, '本次预检')
})

test('没有独立任务时跟随真实探测和分发记录，不把脚本退出视为验收', () => {
  const operations = { machines: [{ target: 'node', port: 2222 }] }
  const probing = deploymentStages({ operations: { ...operations, probeActivity: 'running' } })
  assert.equal(probing.steps[0].status, 'running')
  const probe = [{ target: 'node', reachable: true, port: 2222 }]
  const probed = deploymentStages({ operations: { ...operations, probe } })
  assert.equal(probed.steps[0].status, 'success')
  assert.equal(probed.current[0].id, 'plan')
  assert.equal(deploymentStages({ operations: { ...operations, probe: [{ ...probe[0], port: 22 }] } }).steps[0].status, 'pending')
  const distributed = deploymentStages({ operations: { ...operations, probe, latestDeliveryStatus: 'uploaded' } })
  assert.equal(distributed.steps.find(({ id }) => id === 'distribute').status, 'success')
  assert.equal(distributed.current[0].id, 'prepare')
  const run = { kind: 'script', stage: 'start', status: 'succeeded', target: 'node', path: '/opt/start.sh' }
  const started = deploymentStages({ operations: { ...operations, probe }, runs: [run] })
  assert.equal(started.current[0].id, 'start')
  assert.match(started.current[0].detail, /等待阶段验收/)
  assert.equal(started.steps[5].status, 'pending')
})

test('已有任务优先使用该版本的真实执行，前面未登记的阶段保持原状态', () => {
  const running = { ...task, status: 'running', planVersion: 2, steps: {
    plan: { status: 'success' }, distribute: { status: 'skipped' },
  } }
  assert.equal(deploymentStages({ task: running }).current[0].id, 'prepare')
  const run = { taskId: running.id, planVersion: 2, kind: 'script', stage: 'start', status: 'running', target: 'node', path: '/opt/start.sh' }
  const view = deploymentStages({ task: running, runs: [run] })
  assert.equal(view.current[0].id, 'start')
  assert.equal(view.steps[0].status, 'pending')
  assert.equal(view.steps.find(({ id }) => id === 'prepare').status, 'pending')
  const unrelated = deploymentStages({ task: running, runs: [{ ...run, planVersion: 1 }, { ...run, taskId: undefined }] })
  assert.equal(unrelated.steps[4].status, 'pending')
  const started = deploymentStages({ task: { ...running, steps: { ...running.steps, start: { status: 'success' } } } })
  assert.equal(started.current[0].id, 'verify')
})

test('前置阶段重开后，工作台不把旧脚本当作当前进度', () => {
  const invalidatedAt = '2026-12-05T01:01:12.000Z'
  const running = { ...task, status: 'running', planVersion: 1, steps: {
    plan: { status: 'success' }, distribute: { status: 'skipped' }, prepare: { status: 'running' },
    start: { status: 'pending', detail: '需要重新核对', invalidatedAt },
    verify: { status: 'pending', detail: '需要重新核对', invalidatedAt },
  } }
  const oldRun = { taskId: running.id, planVersion: 1, kind: 'script', stage: 'start', status: 'running',
    target: 'node', path: '/opt/start.sh', startedAt: '2026-12-05T01:01:11.000Z' }
  const view = deploymentStages({ task: running, runs: [oldRun, { ...oldRun, stage: 'verify', startedAt: invalidatedAt }] })
  assert.equal(view.current[0].id, 'prepare')
  assert.equal(view.steps.find(({ id }) => id === 'start').status, 'pending')
  assert.equal(view.steps.find(({ id }) => id === 'verify').status, 'pending')
  const prepared = { ...running, steps: { ...running.steps, prepare: { status: 'success' } } }
  const retry = deploymentStages({ task: prepared, runs: [{ ...oldRun, startedAt: Date.parse(invalidatedAt) + 1 }] })
  assert.equal(retry.current[0].id, 'start')
  assert.equal(retry.current[0].status, 'running')
})

test('单机部署使用后端阶段，超时或失败停在对应位置', () => {
  const run = { kind: 'deployment', status: 'running', stageEvidence: '阶段输出' }
  for (const [deploymentStage, id, completed, resourcesPrepared] of [
    ['approved', 'inspect', 1], ['upload', 'distribute', 2], ['prepare', 'prepare', 3],
    ['launch', 'start', 3], ['launch', 'start', 4, true], ['readiness', 'start', 4], ['verify', 'verify', 5],
  ]) {
    const view = deploymentStages({ single: { ...run, deploymentStage, resourcesPrepared } })
    assert.equal(view.current[0].id, id)
    assert.equal(view.current[0].detail, run.stageEvidence)
    assert.equal(view.steps.filter(({ status }) => status === 'success').length, completed)
  }
  const success = deploymentStages({ single: { ...run, deploymentStage: 'verify', status: 'succeeded' } })
  assert.ok(success.ended)
  assert.ok(success.steps.every(({ status }) => status === 'success'))
  const failed = deploymentStages({ single: { ...run, deploymentStage: 'upload', status: 'failed' } })
  assert.equal(failed.steps.find(({ id }) => id === 'distribute').status, 'failed')
  assert.equal(failed.steps.find(({ id }) => id === 'prepare').status, 'pending')
  assert.equal(failed.steps[4].status, 'pending')
  const timedOut = deploymentStages({ single: { ...run, deploymentStage: 'readiness', status: 'timed-out' } })
  assert.equal(timedOut.steps[4].status, 'warning')
  assert.deepEqual(timedOut.current, [])
})

test('P/D 资源阶段保留另一节点的失败，镜像和权重记录归入准备阶段', () => {
  const running = { ...task, status: 'running', planVersion: 1, steps: { distribute: { status: 'success' } } }
  const bound = { taskId: running.id, planVersion: 1 }
  const view = deploymentStages({ task: running, runs: [
    { ...bound, target: 'p', path: '/opt/pull.sh', kind: 'image', status: 'succeeded' },
    { ...bound, target: 'd', path: '/opt/weights.sh', kind: 'weights', stage: 'start', status: 'failed' },
  ] })
  assert.equal(view.current[0].id, 'prepare')
  assert.equal(view.current[0].status, 'failed')
  assert.equal(view.steps.find(({ id }) => id === 'start').status, 'pending')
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
