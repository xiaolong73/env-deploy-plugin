import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { registerDeploymentPreviewTool } from '../dsh/tools/deployment-preview.js'
import { registerMachineInfoTool } from '../dsh/tools/machine-info.js'
import { sessionMachines, workbenchMachineIps } from '../src/client/machine-inventory.js'

const client = readFileSync(new URL('../dsh/client.js', import.meta.url), 'utf8')

const slotProps = { t: (label) => label, hooks: { tabInfo() {} } }
const result = (seq, meta, message = {}) => ({ event: { seq, type: 'tool/result', data: { message, meta } } })

function mount(repos) {
  let selected = repos.keys().next().value
  let registration
  let loginView
  let plugin
  let onSelect
  let onEvent
  let onMessage
  const output = []
  const frame = { postMessage: (data) => output.push(data) }
  const window = { location: { origin: 'http://localhost' }, addEventListener: (_name, fn) => { onMessage = fn }, removeEventListener() {},
    __ModuleLoader__: { load: ({ factory }) => { plugin = factory(() => ({
      createElement: (type, props, ...children) => ({ type, props, children }),
      useEffect: (effect) => effect(),
      useRef: (value) => ({ current: value === null ? { contentWindow: frame } : value }),
      useState: (value) => [typeof value === 'boolean' ? true : value, () => {}],
      useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    })) } },
  }
  runInNewContext(client, { window, document: { baseURI: 'http://localhost/' }, URL,
    fetch: async () => ({ ok: false }), AbortController, setTimeout, clearTimeout })
  const current = { getSnapshot: () => ({ key: selected }), subscribe: (fn) => { onSelect = fn; return () => {} } }
  plugin.apply({ effect: (setup) => setup(), locale: { register() {}, bind: () => (key) => key },
    sidebarRightTabs: { register() {} }, slots: { inject: (_name, cb) => cb(), register: ({ name }, component) => {
      if (name === 'sidebar.right.pane.tab') registration = component
      if (name === 'tool.call.toolview') loginView = component
    } },
    uiSession: { adapter: { current } }, sessions: { retain: (key) => ({ release() {}, binding: { eventSource: {
      getSnapshot: () => repos.get(key), subscribe: (fn) => { onEvent = fn; return () => {} },
    }, session: { loadOlder: async () => {
      const snapshot = repos.get(key)
      repos.set(key, { ...snapshot, entries: [...snapshot.older, ...snapshot.entries],
        change: { kind: 'prepend', entries: snapshot.older }, hasMore: false })
      onEvent()
    } } } }) },
  })
  return {
    select(key) { selected = key; onSelect() },
    change(snapshot) { repos.set(selected, snapshot); onEvent() },
    render() { registration(slotProps).props.onLoad(); return output.at(-1) },
    renderLogin(phase, meta) { return loginView({ phase, block: { meta } }) },
    async loadOlder() {
      onMessage({ source: frame, origin: window.location.origin, data: { type: 'model-deployment:older-scripts' } })
      await Promise.resolve()
      return output.at(-1)
    },
  }
}

test('侧栏不依赖不存在的 sessionId 属性，并向工作台发送当前会话的记录', () => {
  const repos = new Map()
  for (const [key, model] of [['first', 'First-Model'], ['second', 'Second-Model']]) {
    repos.set(key, { entries: [
      result(1, { modelDeploymentModel: { model } }),
      result(2, { modelDeploymentMachines: { source: 'user', machines: [{ target: `${key}-host` }] } }),
    ] })
  }
  const panel = mount(repos)
  assert.equal(panel.render().model, 'First-Model')
  assert.equal(panel.render().machines?.[0]?.target, 'first-host')
  panel.select('second')
  assert.equal(panel.render().model, 'Second-Model')
  assert.equal(panel.render().machines?.[0]?.target, 'second-host')
  panel.select(undefined)
  assert.equal(panel.render().sessionConnected, false)
  assert.equal(panel.render().model, undefined)
})

test('SSH 登录视图只显示状态，连接完成通知机器工作台刷新', () => {
  const entries = []
  const panel = mount(new Map([['session', { entries }]]))
  assert.equal(panel.renderLogin('start').children[0], '正在检查 SSH 连接…')
  const failed = { modelDeploymentSshLogin: { status: 'failed', failed: [{ hostname: 'node', port: 22, error: '未能匹配' }] } }
  const view = panel.renderLogin('result', failed)
  assert.equal(view.type, 'div')
  assert.equal(view.children[0], 'SSH 登录失败')
  assert.equal(view.children[1].children[0][0].children[0], 'node:22 · 未能匹配')
  const login = result(4, { modelDeploymentSshLogin: { status: 'ready', machines: [{ target: 'fixture-target' }] } })
  entries.push(login)
  panel.change({ entries, change: { kind: 'append', entries: [login] } })
  assert.equal(panel.render().sshConnectionRevision, 4)
})

test('一次同步十台机器，更正一台时保留其余机器，并按会话恢复清单', () => {
  const tool = registerMachineInfoTool({ tools: { register: (spec) => spec } })
  const caller = { agent: { session: { id: 'session' } } }
  const entries = []
  const panel = mount(new Map([['session', { entries }], ['other', { entries: [] }]]))
  const record = (machines) => {
    const args = { machines }
    const output = tool.execute(args, caller)
    const entry = result(entries.length + 1, tool.output.presentationMeta(args, output))
    entries.push(entry)
    panel.change({ entries, change: { kind: 'append', entries: [entry] } })
    return panel.render()
  }

  const targets = Array.from({ length: 9 }, (_, index) => {
    const address = `192.0.2.${10 + index}`
    return { target: address, address, username: 'ops', role: 'prefill' }
  })
  targets.push({ target: 'decode-node' })
  const initial = record(targets)
  assert.equal(initial.planPreview, undefined)
  const expected = targets.map((machine) => ({ id: `m-${machine.target}`, ...machine }))
  assert.deepEqual(initial.machines, expected)
  const corrected = [{ ...targets[0], port: 2222 }, ...targets.slice(1)]
  const updated = [{ ...expected[0], port: 2222 }, ...expected.slice(1)]
  assert.deepEqual(record(corrected).machines, updated)
  panel.select('other')
  assert.equal(panel.render().machines, undefined)
  panel.select('session')
  assert.deepEqual(panel.render().machines, updated)
})

test('脚本按路径保留不同文件和版本，并可从分页的历史会话恢复', async () => {
  const script = (seq, path, body) => result(seq, { modelDeploymentScripts: { files: [{ path, body }] } })
  const path = 'deploy/start.sh'
  const entries = [script(2, path, '第二版')]
  const older = [script(1, path, '第一版')]
  const panel = mount(new Map([['session', { entries, older, hasMore: true }], ['other', { entries: [] }]]))
  assert.equal(panel.render().olderScripts, true)
  const appended = [script(3, 'tmp/check.sh', '临时脚本'), script(4, path, '第二版')]
  panel.change({ entries: [...entries, ...appended], older, hasMore: true, change: { kind: 'append', entries: appended } })
  assert.deepEqual(Array.from(panel.render().scripts, ({ path }) => path), ['deploy/start.sh', 'tmp/check.sh'])
  assert.equal(panel.render().scripts[0].versions.length, 1)
  assert.equal((await panel.loadOlder()).error, undefined)
  assert.equal(panel.render().olderScripts, false)
  assert.deepEqual(Array.from(panel.render().scripts[0].versions, ({ body }) => body), ['第二版', '第一版'])
  panel.change({ entries: appended, hasMore: true, change: { kind: 'replace' } })
  assert.deepEqual(Array.from(panel.render().scripts[0].versions, ({ body }) => body), ['第二版', '第一版'])
  panel.select('other')
  assert.equal(panel.render().scripts, undefined)
})

test('单机部署预览在执行前出现在脚本历史，并与本地文件和其他会话隔离', () => {
  const local = result(1, { modelDeploymentScripts: { files: [{ path: 'deploy/start.sh', body: 'local' }] } })
  const preview = { previewId: 'abc', endpoint: 'ops@node:22', scriptPath: '/opt/deploy/ascend-abc.sh', sha256: 'a'.repeat(64), body: '#!/bin/bash\necho deploy\n' }
  const entry = result(2, { modelDeploymentSingleNodeScript: preview })
  const panel = mount(new Map([['session', { entries: [local] }], ['other', { entries: [] }]]))
  panel.change({ entries: [local, entry], change: { kind: 'append', entries: [entry] } })
  const { scripts, runView } = panel.render()
  assert.equal(runView, undefined)
  assert.equal(scripts[0].path, preview.scriptPath)
  assert.equal(scripts[0].singleNode.previewId, preview.previewId)
  assert.equal(scripts[0].singleNode.endpoint, preview.endpoint)
  assert.equal(scripts[0].singleNode.sha256, preview.sha256)
  assert.equal(scripts[0].versions[0].body, preview.body)
  assert.equal(scripts[1].path, 'deploy/start.sh')
  panel.select('other')
  assert.equal(panel.render().scripts, undefined)
})

test('新部署方案、机器探测和任务阶段随工具事件更新', () => {
  const entries = [result(1, { modelDeploymentModel: { model: 'Previous-Model' } })]
  const panel = mount(new Map([['session', { entries }]]))
  const official = { model: 'Current-Model', section: 'a3', version: 'v0.30.0', source: 'https://docs.vllm.ai/example' }
  const probe = { mode: 'probe', machines: [{ target: 'node', reachable: true, npuCount: 16 }] }
  const additions = [result(2, { modelDeploymentSection: official }), result(3, { modelDeploymentProbe: probe })]
  entries.push(...additions)
  panel.change({ entries, change: { kind: 'append', entries: additions } })
  assert.equal(panel.render().model, 'Current-Model')
  assert.equal(panel.render().official.source, official.source)
  assert.equal(panel.render().probe[0].npuCount, 16)

  const task = { ...official, id: 'task-current', createdAt: '2026-12-05T01:00:00Z', revision: 1 }
  const taskUpdates = [result(4, { modelDeploymentRealTask: task }), result(5, { modelDeploymentRealTask: {
    ...task, revision: 2, status: 'running', steps: { prepare: { status: 'running', detail: '拉取镜像中' } },
  } })]
  entries.push(...taskUpdates)
  panel.change({ entries, change: { kind: 'append', entries: taskUpdates } })
  assert.equal(panel.render().realTask.steps.prepare.detail, '拉取镜像中')
})

test('分发进度采用最近一批单机或多机结果', () => {
  const fields = { mode: 'real', target: 'node', destination: '/opt/deploy', files: [{ name: 'start.sh' }] }
  const entries = [
    result(1, { modelDeploymentDelivery: { ...fields, deliveryId: 'single', status: 'uploaded' } }),
    result(2, { modelDeploymentDelivery: { mode: 'real', deliveryId: 'batch', action: 'batch_upload', status: 'partial', targets: [] } }),
  ]
  const panel = mount(new Map([['session', { entries }]]))
  assert.equal(panel.render().latestDeliveryStatus, 'partial')
  const latest = result(3, { modelDeploymentDelivery: { ...fields, deliveryId: 'retry', status: 'verified' } })
  entries.push(latest)
  panel.change({ entries, change: { kind: 'append', entries: [latest] } })
  assert.equal(panel.render().latestDeliveryStatus, 'verified')
})

test('对话方案逐步同步，回放可恢复，已保存的任务方案优先', () => {
  const previewTool = registerDeploymentPreviewTool({ tools: { register: (tool) => tool } })
  const caller = { agent: { session: { id: 'session' } } }
  const selected = { model: 'DeepSeek-Flash', version: 'v0.30.0', section: 'a3' }
  const history = [result(1, { modelDeploymentSection: selected })]
  const panel = mount(new Map([['session', { entries: history }], ['other', { entries: [] }]]))
  assert.equal(panel.render().planPreview, undefined)
  const add = (entry) => {
    history.push(entry)
    panel.change({ entries: history, change: { kind: 'append', entries: [entry] } })
  }
  const image = 'registry.test/vllm:1'
  const initial = previewTool.execute({ ...selected, plan: { image } }, caller)
  add(result(2, previewTool.output.presentationMeta({}, initial)))
  assert.equal(panel.render().planPreview.plan.image, image)
  assert.equal(panel.render().realTask, undefined)

  const prepared = previewTool.execute({ ...selected, plan: {
    image, weights: '/models/flash', nodes: [{ target: 'node', role: 'colocated', npuCount: 8 }],
  } }, caller)
  add(result(3, undefined, {
    toolName: previewTool.name, content: previewTool.output.render({}, prepared),
  }))
  panel.select('other')
  assert.equal(panel.render().planPreview, undefined)
  panel.select('session')
  assert.equal(panel.render().planPreview.plan.nodes[0].target, 'node')
  assert.equal(panel.render().planPreview.plan.weights, '/models/flash')

  const task = { ...selected, id: 'task-preview', createdAt: '2026-12-05T01:00:00Z', revision: 1,
    status: 'awaiting-approval', plan: { ...prepared.plan, startup: '按节点启动' } }
  add(result(4, { modelDeploymentRealTask: task }))
  assert.equal(panel.render().planPreview, undefined)
  assert.equal(panel.render().realTask.plan.startup, '按节点启动')
})

test('演练工具事件不会填充工作台或覆盖真实部署记录', () => {
  const selected = { model: 'DeepSeek-Flash', version: 'v0.30.0', section: 'a3', source: 'https://docs.vllm.ai/my-model#a3' }
  const mock = { mode: 'mock', jobId: 'mock-test', model: 'Mock-Model', times: {},
    machines: [{ hostname: 'mock-node' }], evidence: { inspect: [] }, plan: { docsVersion: selected.version, section: selected.source } }
  const entries = [result(1, { modelDeployment: mock })]
  const panel = mount(new Map([['session', { entries }]]))
  const empty = panel.render()
  assert.equal(empty.model, undefined)
  assert.equal(empty.machines, undefined)
  assert.equal(empty.task, undefined)
  assert.equal(empty.demo, undefined)
  const task = { ...selected, id: 'real-task', status: 'running', createdAt: '2026-12-05T01:00:00Z', revision: 1 }
  const updates = [result(2, { modelDeploymentSection: selected }), result(3, { modelDeploymentRealTask: task }),
    result(4, { modelDeploymentMachines: { source: 'user', machines: [{ target: 'real-node' }] } }),
    result(5, { modelDeployment: mock })]
  panel.change({ entries: [...entries, ...updates], change: { kind: 'append', entries: updates } })
  const panelState = panel.render()
  assert.equal(panelState.model, selected.model)
  assert.equal(panelState.official.section, selected.section)
  assert.equal(panelState.realTask.id, task.id)
  assert.equal(panelState.machines[0].target, 'real-node')
  assert.equal(panelState.task, undefined)
})

test('单机拓扑和任务摘要按会话恢复，后续独立脚本保留各自的监控视图', () => {
  const model = 'Qwen', id = 'single-id'
  const topology = { nodes: [{ target: 'host', role: 'colocated', devices: [2, 3] }], image: 'local:v1', weights: '/data/qwen' }
  const createdAt = '2026-12-05T01:00:00Z'
  const preview = result(1, { modelDeploymentSingleNode: { model, id, topology } })
  const entries = [preview]
  const panel = mount(new Map([['session', { entries }], ['other', { entries: [] }]]))
  assert.equal(panel.render().model, model)
  assert.equal(panel.render().singleDeployment.topology.nodes[0].target, 'host')
  assert.equal(panel.render().singleDeployment.run, undefined)
  const run = { kind: 'deployment', id, target: 'host', model, startedAt: createdAt, status: 'running' }
  const job = result(2, { modelDeploymentSingleNode: { model, id, topology, run, sampledAt: createdAt }, modelDeploymentRunView: { viewId: 'single:grant' } })
  const laterScript = result(3, { modelDeploymentRunView: { viewId: 'script-grant' } })
  entries.push(job, laterScript)
  panel.change({ entries, change: { kind: 'append', entries: [job, laterScript] } })
  assert.equal(panel.render().runView, 'script-grant')
  assert.equal(panel.render().singleDeployment.viewId, 'single:grant')
  assert.equal(panel.render().singleDeployment.run.startedAt, createdAt)
  panel.select('other')
  assert.equal(panel.render().singleDeployment, undefined)
  panel.select('session')
  assert.equal(panel.render().singleDeployment.run.id, id)
})

test('P/D 分批探测保留每台机器，按 SSH 身份合并网卡和 NPU 数据', () => {
  const p = { target: '192.0.2.1', publicIp: '192.0.2.1', username: 'ops', port: 2222 }
  const d = { target: '192.0.2.2', port: 22 }
  const machineEvent = result(1, { modelDeploymentMachines: { source: 'user', machines: [p, d] } })
  const probe = (seq, machine) => result(seq, { modelDeploymentProbe: { mode: 'probe', machines: [machine] } })
  const entries = [machineEvent,
    probe(2, { target: 'prefill', connectionAddress: p.target, port: p.port, username: 'ops', reachable: true, networkInterface: 'bond0', npuModel: 'Ascend910', npuCount: 16, npuCards: 8, privateIp: '10.0.0.1' }),
    probe(3, { target: d.target, port: 22, reachable: true, networkInterfaces: ['eno1', 'eno2'], npuCount: 8 }),
    probe(4, { target: p.target, port: 22, username: 'admin', reachable: true, networkInterface: 'wrong-port' }),
  ]
  const panel = mount(new Map([['session', { entries }]]))
  assert.equal(panel.render().probe.length, 1)
  const merged = sessionMachines(panel.render().machines, panel.render().machineProbes)
  assert.equal(merged[0].networkInterface, 'bond0')
  assert.equal(merged[0].npuCount, 16)
  assert.equal(merged[0].npuCards, 8)
  assert.equal(workbenchMachineIps(merged[0]).publicIp, '192.0.2.1')
  assert.equal(workbenchMachineIps(merged[0]).privateIp, '10.0.0.1')
  assert.deepEqual(Array.from(merged[1].networkInterfaces), ['eno1', 'eno2'])
  assert.equal(merged[1].npuCount, 8)
})

test('登记保留双 IP，只有一个候选时才推断内网地址', () => {
  const tool = registerMachineInfoTool({ tools: { register: (value) => value } })
  const caller = { agent: { session: { id: 'session' } } }
  const machine = { target: 'node', publicIp: '192.0.2.1', privateIp: 'fd00::10' }
  assert.deepEqual(tool.execute({ machines: [machine] }, caller).machines[0], { ...machine, id: 'm-node' })
  assert.throws(() => tool.execute({ machines: [{ ...machine, publicIp: 'invalid' }] }, caller), /公网 IP/)
  const candidates = workbenchMachineIps({ target: 'node', address: '10.0.0.1', privateIps: ['10.0.0.1', '10.1.0.1'] })
  assert.equal(candidates.privateIp, undefined)
  assert.deepEqual(candidates.privateIps, ['10.0.0.1', '10.1.0.1'])
})

test('补充 P/D 资源参数和截断历史时保留同一方案的节点与链路', () => {
  const preview = registerDeploymentPreviewTool({ tools: { register: (tool) => tool } })
  const caller = { agent: { session: { id: 'session' } } }
  const selection = { model: 'DeepSeek-Flash', version: 'v0.30.0', section: 'a3' }
  const event = (seq, plan, section = selection.section) => result(seq, preview.output.presentationMeta({},
    preview.execute({ ...selection, section, plan }, caller)))
  const topology = { nodes: [{ target: 'p', role: 'prefill' }, { target: 'd', role: 'decode' }],
    links: [{ source: 'p', target: 'd', type: 'kv', protocol: 'HCCL' }] }
  const nodes = event(1, topology)
  const entries = [nodes]
  const panel = mount(new Map([['session', { entries }]]))
  const artifacts = event(2, { image: 'local:v1', weights: '/data/flash' })
  panel.change({ entries: [nodes, artifacts], change: { kind: 'append', entries: [artifacts] } })
  panel.change({ entries: [artifacts], hasMore: true, change: { kind: 'replace' } })
  assert.equal(panel.render().planPreview.plan.nodes.length, 2)
  assert.equal(panel.render().planPreview.plan.links[0].target, 'd')
  assert.equal(panel.render().planPreview.plan.weights, '/data/flash')
  const other = event(3, { image: 'other:v1' }, 'other-section')
  panel.change({ entries: [artifacts, other], hasMore: true, change: { kind: 'append', entries: [other] } })
  assert.equal(panel.render().planPreview.plan.nodes.length, 0)
})
