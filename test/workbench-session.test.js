import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { registerDeploymentPreviewTool } from '../dsh/tools/deployment-preview.js'

const client = readFileSync(new URL('../dsh/client.js', import.meta.url), 'utf8')

const slotProps = { t: (label) => label, hooks: { tabInfo() {} } }
const result = (seq, meta, message = {}) => ({ event: { seq, type: 'tool/result', data: { message, meta } } })

function mount(repos) {
  let selected = repos.keys().next().value
  let registration
  let plugin
  let onSelect
  let onEvent
  let onMessage
  const output = []
  const frame = { postMessage: (data) => output.push(data) }
  const window = { location: { origin: 'http://localhost' }, addEventListener: (_name, fn) => { onMessage = fn }, removeEventListener() {},
    __ModuleLoader__: { load: ({ factory }) => { plugin = factory(() => ({
      createElement: (type, props) => ({ type, props }),
      useEffect: (effect) => effect(),
      useRef: (value) => ({ current: value === null ? { contentWindow: frame } : value }),
      useState: (value) => [typeof value === 'boolean' ? true : value, () => {}],
      useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    })) } },
  }
  runInNewContext(client, { window, document: { baseURI: 'http://localhost/' }, URL,
    fetch: async () => ({ ok: false }), setTimeout, clearTimeout })
  const current = { getSnapshot: () => ({ key: selected }), subscribe: (fn) => { onSelect = fn; return () => {} } }
  plugin.apply({ effect: (setup) => setup(), locale: { register() {}, bind: () => (key) => key },
    sidebarRightTabs: { register() {} }, slots: { inject: (_name, cb) => cb(), register: (_options, component) => { registration = component } },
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

test('再次查询同一个官方章节会保留已保存的演练方案', () => {
  const selected = { model: 'DeepSeek-Flash', version: 'v0.30.0', section: 'a3', source: 'https://docs.vllm.ai/my-model#a3' }
  const task = { mode: 'mock', jobId: 'mock-test', model: selected.model, times: {},
    machines: [], evidence: { inspect: [] }, plan: { docsVersion: selected.version, section: selected.source } }
  const entries = [result(1, { modelDeployment: task }), result(2, { modelDeploymentSection: selected })]
  const panel = mount(new Map([['session', { entries }]]))
  assert.equal(panel.render().task.jobId, task.jobId)
  const other = result(3, { modelDeploymentSection: { ...selected, section: 'a2', source: 'https://docs.vllm.ai/my-model#a2' } })
  panel.change({ entries: [...entries, other], change: { kind: 'append', entries: [other] } })
  assert.equal(panel.render().task, undefined)
})
