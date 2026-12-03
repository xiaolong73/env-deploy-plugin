import assert from 'node:assert/strict'
import test from 'node:test'
import { inspectMachines, registerAscendMockTool, validatePlan } from '../dsh/ascend-mock-tool.js'

function machines() {
  return inspectMachines([
    { address: '10.0.0.1', role: 'prefill' },
    { address: '10.0.0.2', role: 'decode' },
  ])
}

function plan(overrides = {}) {
  const [prefill, decode] = machines()
  return {
    docsVersion: 'v0.30.0',
    section: 'https://docs.vllm.ai/projects/ascend/zh-cn/v0.30.0/tutorials/models/demo.html#1',
    topology: '1P1D',
    image: { ref: 'vllm-ascend:latest', action: 'pull' },
    weights: { source: 'modelscope', revision: 'v1', format: 'safetensors', path: '/models/demo', action: 'download' },
    allocations: [{ hostname: prefill.hostname, devices: [0] }, { hostname: decode.hostname, devices: [0] }],
    connections: [{ source: prefill.hostname, target: decode.hostname, type: 'kv', protocol: 'mooncake' }],
    scripts: [{ name: 'prepare.sh', hosts: [prefill.hostname], runIn: 'host', source: 'prepare.sh', preview: 'echo ok' }],
    ...overrides,
  }
}

test('探测为显式 IPv4 生成主机名并保留角色', () => {
  const result = machines()
  assert.equal(result[0].hostname, 'demo-node-01')
  assert.equal(result[0].address, '10.0.0.1')
  assert.equal(result[0].role, 'prefill')
  assert.equal(result[1].role, 'decode')
  assert.equal(result[0].npuCount, 8)
})

test('探测为主机名分配 192.0.2.0/24 演示地址', () => {
  const [machine] = inspectMachines([{ address: 'node-01' }])
  assert.equal(machine.hostname, 'node-01')
  assert.equal(machine.address, '192.0.2.10')
  assert.equal(machine.target, 'node-01')
})

test('探测拒绝重复目标、非法地址和空模型节点', () => {
  assert.throws(() => inspectMachines([{ address: '10.0.0.1' }, { address: '10.0.0.1' }]), /各自唯一/)
  assert.throws(() => inspectMachines([{ address: 'not a host!' }]), /有效的 IPv4/)
  assert.throws(() => inspectMachines([{ address: '10.0.0.1', role: 'decode', npuCount: 0 }]), /至少需要一张/)
  const [support] = inspectMachines([{ address: '10.0.0.9', role: 'support', npuCount: 0 }])
  assert.equal(support.npuModel, '无')
  assert.throws(() => inspectMachines([
    { address: '10.0.0.1', hostname: 'same' }, { address: '10.0.0.2', hostname: 'same' },
  ]), /主机名应各自唯一/)
})

test('方案通过官方章节、拓扑和脚本位置校验', () => {
  assert.doesNotThrow(() => validatePlan(plan(), machines()))
})

test('方案拒绝拓扑主机数不一致', () => {
  assert.throws(() => validatePlan(plan({ topology: '2P1D' }), machines()), /拓扑不一致/)
})

test('方案拒绝非官方章节和不带 Tag 的镜像', () => {
  assert.throws(() => validatePlan(plan({ section: 'https://example.com/#1' }), machines()), /官方文档版本和章节/)
  assert.throws(() => validatePlan(plan({ image: { ref: 'vllm-ascend', action: 'pull' } }), machines()), /Tag 或 Digest/)
  assert.throws(() => validatePlan(plan({ weights: { ...plan().weights, path: 'models/demo' } }), machines()), /绝对路径/)
})

test('方案校验脚本目标、执行位置和容器名', () => {
  assert.throws(() => validatePlan(plan({
    scripts: [{ name: 'run.sh', hosts: ['other-node'], runIn: 'host', source: 'run.sh', preview: 'echo' }],
  }), machines()), /机器清单/)
  assert.throws(() => validatePlan(plan({
    scripts: [{ name: 'run.sh', hosts: [machines()[0].hostname], runIn: 'container', source: 'run.sh', preview: 'echo' }],
  }), machines()), /容器名称/)
  assert.throws(() => validatePlan(plan({
    scripts: [{ name: 'run.sh', hosts: [machines()[0].hostname], runIn: 'host', container: 'vllm', source: 'run.sh', preview: 'echo' }],
  }), machines()), /移除容器名称/)
})

test('方案校验 NPU 分配覆盖每台机器且不越界', () => {
  const [prefill, decode] = machines()
  assert.throws(() => validatePlan(plan({
    allocations: [{ hostname: prefill.hostname, devices: [0] }],
  }), machines()), /NPU 设备编号/)
  assert.throws(() => validatePlan(plan({
    allocations: [{ hostname: prefill.hostname, devices: [99] }, { hostname: decode.hostname, devices: [0] }],
  }), machines()), /NPU 设备编号/)
  assert.throws(() => validatePlan(plan({
    allocations: [{ hostname: prefill.hostname, devices: [0, 0] }, { hostname: decode.hostname, devices: [0] }],
  }), machines()), /NPU 设备编号/)
})

test('方案校验连接指向不同目标机器', () => {
  const [prefill] = machines()
  assert.throws(() => validatePlan(plan({
    connections: [{ source: prefill.hostname, target: prefill.hostname, type: 'kv', protocol: 'mooncake' }],
  }), machines()), /不同的目标机器/)
})

test('保存演练方案时拒绝 Bash 语法错误，可修改后重试', async () => {
  const tool = registerAscendMockTool({ tools: { register: (definition) => definition } })
  const { jobId } = await tool.execute({
    action: 'inspect', model: 'demo', machines: [
      { address: '10.0.0.1', role: 'prefill' },
      { address: '10.0.0.2', role: 'decode' },
    ],
  })
  const validPlan = plan()
  const save = (preview) => tool.execute({
    action: 'save_plan', jobId,
    plan: { ...validPlan, scripts: [{ ...validPlan.scripts[0], preview }] },
  })
  await assert.rejects(save('if true; then\n'), /prepare\.sh 语法检查失败/)
  const pending = await tool.execute({ action: 'status', jobId })
  assert.equal(pending.phase, 'inspected')
  assert.equal(pending.evidence.save_plan, undefined)
  const saved = await save(validPlan.scripts[0].preview)
  assert.equal(saved.phase, 'planned')
})
