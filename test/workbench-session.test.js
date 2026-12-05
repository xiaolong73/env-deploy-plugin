import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const client = readFileSync(new URL('../dsh/client.js', import.meta.url), 'utf8')

test('侧栏不依赖不存在的 sessionId 属性，并向工作台发送当前会话的记录', () => {
  let selected = 'first'
  let registration
  let plugin
  let onSelect
  const output = []
  const frame = { postMessage: (data) => output.push(data) }
  const repos = new Map()
  for (const [key, model] of [['first', 'First-Model'], ['second', 'Second-Model']]) {
    repos.set(key, [
      { event: { seq: 1, type: 'tool/result', data: { message: {}, meta: { modelDeploymentModel: { model } } } } },
      { event: { seq: 2, type: 'tool/result', data: { message: {}, meta: { modelDeploymentMachines: { source: 'user', machines: [{ target: `${key}-host` }] } } } } },
    ])
  }
  const window = { location: { origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {},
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
      getSnapshot: () => ({ entries: repos.get(key) }), subscribe: () => () => {},
    } } }) },
  })
  const slotProps = { t: (label) => label, hooks: { tabInfo() {} } }
  registration(slotProps).props.onLoad()
  assert.equal(output.at(-1).model, 'First-Model')
  assert.equal(output.at(-1).machines?.[0]?.target, 'first-host')
  selected = 'second'
  onSelect()
  registration(slotProps).props.onLoad()
  assert.equal(output.at(-1).model, 'Second-Model')
  assert.equal(output.at(-1).machines?.[0]?.target, 'second-host')
  selected = undefined
  onSelect()
  registration(slotProps).props.onLoad()
  assert.equal(output.at(-1).sessionConnected, false)
  assert.equal(output.at(-1).model, undefined)
})
