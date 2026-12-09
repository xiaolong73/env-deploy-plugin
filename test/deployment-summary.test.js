import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { officialDeploymentMode } from '../dsh/shared/official-summary.js'
import { createDeploymentTaskService } from '../dsh/service/deployment-task.js'
import { openTaskStore } from '../dsh/infrastructure/storage/task-store.js'
import { realDeploymentElapsed, realDeploymentHistory, realDeploymentPlan, realDeploymentReview } from '../src/client/real-deployment-summary.ts'
import { deploymentStages } from '../src/client/deployment-stages.ts'
import { environmentFields, machinesComplete, preparedDeploymentPreview, preparedDocumentScripts, prepareSnippet, resolveEnvironment } from '../src/client/deployment-preparation.ts'
import { machineLabels, machineName } from '../src/client/machine-name.js'
import { validateDeploymentPlan, validateDeploymentPreview } from '../dsh/domain/deployment-plan.js'

test('官方部署方式只显示可从章节确认的数据', () => {
  assert.equal(officialDeploymentMode({ topology: '2:1', title: 'A3' }), '2P1D')
  assert.equal(officialDeploymentMode({ title: '单实例部署' }), '单实例')
  assert.equal(officialDeploymentMode({ title: 'PD 分离部署' }), 'PD 分离')
  assert.equal(officialDeploymentMode({ title: '部署指南' }), '')
})

test('已确认的表单配置可投影成总览预览，不设置任务 ID、审批或采样目标', () => {
  const machines = [
    { address: '10.0.0.2', publicIp: '192.0.2.2', role: 'prefill', nic: 'eth0', npu: 'Ascend910', count: '8' },
    { address: '10.0.0.3', publicIp: '192.0.2.3', role: 'decode', nic: 'eth1', npu: 'Ascend910', count: '8' },
  ]
  assert.equal(machinesComplete(machines, true), true)
  const preview = preparedDeploymentPreview(machines, {
    image: 'registry.test/vllm:1', imageAction: 'pull', weightAction: 'reuse',
    weightRevision: 'main', weightFormat: 'safetensors', weightPath: '/models/flash',
  })
  const plan = realDeploymentPlan(undefined, validateDeploymentPreview(preview))
  assert.equal(plan.mode, '1P1D')
  assert.equal(plan.id, '')
  assert.equal(plan.version, '')
  assert.equal(plan.machines[0].target, undefined)
  assert.equal(plan.machines[0].publicIp, '192.0.2.2')
  assert.equal(plan.components[0].privateIp, '10.0.0.2')
  const values = resolveEnvironment([{ key: 'p', token: '<PREFILL_NODE_IP>', type: 'ipv4' },
    { key: 'd', token: '<DECODE_NODE_IP>', type: 'ipv4' }], machines, { weightPath: '/models/flash' }, {})
  assert.deepEqual(values, { p: '10.0.0.2', d: '10.0.0.3' })
  assert.equal(plan.parameters['容器镜像'], '拉取 registry.test/vllm:1')
  assert.match(plan.parameters['模型权重'], /models\/flash/)
  assert.deepEqual(realDeploymentReview(preview).find(({ id }) => id === 'network').details,
    ['192.0.2.2 · eth0 · 内网 10.0.0.2', '192.0.2.3 · eth1 · 内网 10.0.0.3'])
  assert.equal(deploymentStages({ preview: true }).steps.find(({ id }) => id === 'plan').status, 'pending')
  assert.throws(() => validateDeploymentPlan(preview), /分发清单/)
  assert.throws(() => validateDeploymentPreview({ nodes: [], links: [{ source: 'p', target: 'd', type: 'kv', protocol: 'HCCL' }] }), /链路两端/)
})

test('机器显示优先采用 IP，历史 ID 和 SSH 别名继续指向同一台机器', () => {
  assert.equal(machineName({ hostname: 'ascend-01', target: 'user@192.0.2.2' }), '192.0.2.2')
  assert.equal(machineName({ address: '2001:db8::17', hostname: 'ascend-02' }), '2001:db8::17')
  assert.equal(machineName({ address: 'service.example', hostname: 'ascend-03' }), 'ascend-03')
  const machine = { id: 'm-node', target: 'node', ssh: 'ops@node', address: '192.0.2.2' }
  const label = machineLabels([machine, { target: 'node', hostname: 'previous-hostname' }])
  for (const id of [machine.id, machine.target, machine.ssh]) assert.equal(label(id), machine.address)
  assert.equal(machine.target, 'node')
})

test('拓扑机器标签优先采用已登记公网地址，保留业务内网 IP', () => {
  const plan = realDeploymentPlan(undefined, { nodes: [
    { target: 'p', role: 'prefill', publicIp: '192.0.2.2', privateIp: '10.0.0.2' },
    { target: 'd', role: 'decode', address: '8.8.4.4', privateIp: '10.0.0.3' },
    { target: 'proxy', role: 'support', privateIp: '10.0.0.4' },
  ] })
  const label = machineLabels([...plan.machines,
    { target: 'p', address: '8.8.8.8' },
    { target: 'p', privateIp: '10.0.0.2' },
    { target: 'd', privateIp: '10.0.0.3' },
  ])
  assert.deepEqual(plan.components.map(({ placements }) => label(placements[0].machineId)), ['192.0.2.2', '8.8.4.4', '10.0.0.4'])
  assert.deepEqual(plan.components.map(({ privateIp }) => privateIp), ['10.0.0.2', '10.0.0.3', '10.0.0.4'])
})

test('文档脚本文件列表使用已绑定参数的正文，并保留来源', () => {
  const snippet = { id: 'example:1', title: '启动推理服务', url: 'https://example.com/deploy#start', language: 'bash',
    reference: '文件 start.sh', text: 'vllm serve <MODEL_PATH>' }
  const text = prepareSnippet(snippet, { '<MODEL_PATH>': '/data/models/chat' })
  const files = preparedDocumentScripts('Org/Model', [{ ...snippet, text }])
  assert.deepEqual(files, [{
    id: 'document:example:1', name: 'start.sh', document: { title: snippet.title, url: snippet.url },
    machineIds: [], versions: [{ id: 'preview', body: 'vllm serve /data/models/chat\n' }],
  }])
})

test('网页配置带入已确认的镜像和权重，保留教程命令格式', () => {
  const path = '/models/chat', image = `local/vllm-ascend@sha256:${'a'.repeat(64)}`
  const snippet = { id: 'example:2', title: '启动', url: 'https://example.com/deploy', language: 'bash', reference: '',
    text: '# docker image and weights\ndocker run \\\n  <DOCKER_IMAGE> \\\n  vllm serve <PATH_TO_WEIGHT> --tensor-parallel-size 8  \n\n' }
  const values = resolveEnvironment(environmentFields([snippet]), [], { image, weightPath: path }, {})
  const text = prepareSnippet(snippet, values)
  assert.equal(text, snippet.text.replace('<DOCKER_IMAGE>', image).replace('<PATH_TO_WEIGHT>', path))
  assert.equal(preparedDocumentScripts('model', [{ ...snippet, text }])[0].versions[0].body, text)
})

test('真实部署保存同一 ID 和起止时间，并与其他会话及日志任务隔离', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-deploy-summary-'))
  let now = '2026-12-05T00:59:00.000Z'
  const store = openTaskStore({ directory, clock: () => new Date(now) })
  try {
    const tasks = createDeploymentTaskService({
      now: () => now,
      lookup: async (_model, { section }) => section === 'a3'
        ? { status: 'selected', selected: { topology: '2:1', url: 'https://docs.vllm.ai/example' } }
        : { status: 'section-not-found' },
      request: async (path, { method, body } = {}) => {
        if (path.startsWith('/tasks?')) return { tasks: store.recentRealTasks(50) }
        if (path === '/tasks') return { task: store.createTask(body) }
        const id = path.split('/')[2].split('?')[0]
        if (path.endsWith('/plan')) return { task: await store.savePlan(id, body.plan, body) }
        return { task: method === 'PATCH' ? store.updateTask(id, body) : store.requireTask(id) }
      },
    })
    const model = 'DeepSeek-V4.1-Flash'
    const input = { action: 'create', model, version: 'v0.30.0', section: 'a3' }
    await assert.rejects(tasks.record('owner', { ...input, section: 'missing' }), /未找到/)
    const created = await tasks.record('owner', input)
    assert.match(created.id, /^task-/)
    assert.equal(created.status, 'planning')
    assert.equal(created.framework, 'vLLM Ascend')
    assert.equal(created.deploymentMode, '2P1D')
    assert.equal(created.source, 'https://docs.vllm.ai/example')
    assert.equal(realDeploymentElapsed(created, Date.parse(now)), '0 秒')
    const taskId = created.id
    const log = store.createTask({ model, mode: 'real', logWatch: { owner: 'owner', sources: [] } })
    await assert.rejects(tasks.record('owner', { action: 'status', taskId: log.id }), /不是当前会话/)
    await assert.rejects(tasks.record('other', { action: 'start', taskId }), /不是当前会话/)
    const plan = {
      nodes: [{ target: 'user@host1', role: 'prefill', devices: [0], npuCount: 1, publicIp: '192.0.2.2', privateIp: '10.0.0.2' },
        { target: 'user@host2', role: 'decode', publicIp: '192.0.2.3', privateIp: '10.0.0.3' }],
      links: [{ source: 'user@host1', target: 'user@host2', type: 'kv', protocol: 'Mooncake' }],
      image: '复用镜像', weights: '复用权重', startup: '先后端再入口', acceptance: '实际推理',
      distribution: ['user@host1', 'user@host2'].map((target) => ({ target, destination: '/opt/deploy',
        files: [{ name: 'start.sh', sha256: 'a'.repeat(64) }] })),
    }
    const revised = await tasks.record('owner', { action: 'save_plan', taskId, plan })
    assert.equal(revised.status, 'planning')
    assert.equal(revised.plan.links.length, 1)
    const review = realDeploymentReview(revised.plan, [], [{ target: 'host1', ssh: 'user@host1', reachable: false }])
    assert.equal(review.find(({ id }) => id === 'hardware').status, 'warning')
    assert.deepEqual(review.find(({ id }) => id === 'artifacts').details, ['镜像 复用镜像', '权重 复用权重'])
    const originalBinding = { taskId, planVersion: revised.planVersion }
    await assert.rejects(tasks.assertRunning('owner', taskId, revised.planVersion), /开始任务/)
    const modified = await tasks.record('owner', { action: 'save_plan', taskId, plan: { ...plan, image: '更新镜像' } })
    assert.equal(modified.status, 'planning')
    await assert.rejects(tasks.record('owner', { action: 'start', ...originalBinding }), /版本已变更/)
    await assert.rejects(tasks.assertRunning('owner', taskId, revised.planVersion), /版本已变更/)
    const binding = { taskId, planVersion: modified.planVersion }
    await assert.rejects(tasks.assertRunning('owner', taskId, binding.planVersion), /开始任务/)
    now = '2026-12-05T01:00:00.000Z'
    const started = await tasks.record('owner', { action: 'start', ...binding })
    const pass = (step, evidence) => tasks.record('owner', { action: 'step', ...binding, step, stepStatus: 'success', evidence })
    now = '2026-12-05T01:00:30.000Z'
    const deliveryResult = (row) => ({ ...binding, status: 'uploaded', targets: [{ ...row, status: 'uploaded' }] })
    const partial = await tasks.recordDelivery('owner', deliveryResult(plan.distribution[0]))
    assert.equal(partial.steps.distribute.status, 'warning')
    await assert.rejects(pass('prepare', '仅 Prefill 就绪'), /全部脚本分发/)
    await assert.rejects(tasks.assertRunning('owner', taskId, binding.planVersion, undefined, 'prepare'), /全部脚本分发/)
    const completed = await tasks.recordDelivery('owner', deliveryResult(plan.distribution[1]))
    assert.equal(completed.steps.distribute.status, 'success')
    await assert.rejects(tasks.record('owner', { action: 'save_plan', taskId, plan }), /已在执行/)
    assert.equal(started.startedAt, '2026-12-05T00:59:00.000Z')
    assert.equal(started.executionStartedAt, '2026-12-05T01:00:00.000Z')
    now = '2026-12-05T01:01:17.000Z'
    assert.equal(realDeploymentElapsed(started, Date.parse(now)), '2 分 17 秒')
    assert.deepEqual(await tasks.record('owner', { action: 'start', ...binding }), completed)
    await assert.rejects(pass('start', '直接启动'), /镜像和权重准备/)
    now = '2026-12-05T01:01:00.000Z'
    await pass('prepare', 'Prefill 和 Decode 均已检查本地镜像及权重分片')
    await assert.rejects(tasks.assertRunning('owner', taskId, binding.planVersion, undefined, 'verify'), /服务的就绪/)
    now = '2026-12-05T01:01:10.000Z'
    await pass('start', 'Prefill、Decode 和入口均就绪')
    const step = (name, stepStatus) => tasks.record('owner', {
      action: 'step', ...binding, step: name, stepStatus, evidence: `${name} ${stepStatus}`,
    })
    const finish = () => tasks.record('owner', { action: 'finish', ...binding, outcome: 'succeeded', evidence: '实际推理返回预期结果' })
    now = '2026-12-05T01:01:11.000Z'
    await step('verify', 'warning')
    assert.equal((await step('inspect', 'warning')).steps.start.status, 'success')
    now = '2026-12-05T01:01:11.100Z'
    assert.equal((await tasks.recordDelivery('owner', deliveryResult(plan.distribution[0]))).steps.verify.status, 'warning')
    now = '2026-12-05T01:01:12.000Z'
    const reopening = await step('prepare', 'running')
    assert.equal(reopening.steps.start.status, 'pending')
    assert.equal(reopening.steps.verify.status, 'pending')
    assert.equal(reopening.steps.verify.invalidatedAt, now)
    assert.equal(reopening.steps.distribute.status, 'success')
    await assert.rejects(finish(), /镜像和权重准备/)
    const preparedAgain = await pass('prepare', '各节点资源重新核对通过')
    assert.equal(preparedAgain.steps.start.status, 'pending')
    assert.equal(store.requireTask(taskId).runtime.stepEvidence.start.status, 'pending')
    await assert.rejects(tasks.assertRunning('owner', taskId, binding.planVersion, undefined, 'verify'), /服务的就绪/)
    await assert.rejects(finish(), /服务的就绪/)
    const confirmed = await pass('start', '复核现有实例与入口，无需重启')
    assert.equal(confirmed.steps.start.invalidatedAt, now)
    await step('verify', 'running')
    await step('start', 'failed')
    await assert.rejects(finish(), /服务的就绪/)
    assert.equal((await pass('start', '重新确认入口就绪')).steps.verify.status, 'pending')
    now = '2026-12-05T01:01:17.000Z'
    const ended = await tasks.record('owner', { action: 'finish', ...binding, outcome: 'succeeded', evidence: '实际推理返回预期结果' })
    assert.equal(ended.finishedAt, now)
    assert.equal(ended.id, taskId)
    assert.deepEqual(realDeploymentHistory(ended).map(({ id }) => id), ['finished', 'prepare', 'start', 'distribute', 'inspect', 'started', 'created'])
    assert.equal(realDeploymentElapsed(ended, Date.parse(now) + 60_000), '2 分 17 秒')
    assert.deepEqual(await tasks.record('owner', { action: 'status', taskId }), ended)
    await assert.rejects(tasks.record('owner', { action: 'start', ...binding }), /已结束/)
  } finally {
    store.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('真实任务已记录的验证结果覆盖阶段缺省提示', () => {
  const { steps } = deploymentStages({ phases: [{ id: 'verify', name: '推理验证', status: 'success', detail: '已通过' }] })
  assert.equal(steps.find(({ id }) => id === 'verify').status, 'success')
})
