import assert from 'node:assert/strict'
import test from 'node:test'
import {
  approvedPort, deploymentPlanSchema, deploymentPreviewSchema, summarizeApproval,
  validateDeploymentPlan, validateDeploymentPreview,
} from '../dsh/domain/deployment-plan.js'

const preview = (node) => validateDeploymentPreview({ nodes: [{ target: 'ops@node-01', role: 'prefill', ...node }] })
const plan = (node) => validateDeploymentPlan({
  nodes: [{ target: 'ops@node-01', role: 'prefill', ...node }],
  image: 'registry.test/vllm:1', weights: '/models/qwen', startup: '先启动 prefill', acceptance: '请求返回 200',
  distribution: [],
})

test('方案节点可登记 SSH 端口，省略时沿用目标连接配置', () => {
  assert.equal(deploymentPreviewSchema.properties.nodes.items.properties.port.maximum, 65535)
  assert.equal(deploymentPlanSchema.properties.nodes.items.properties.port.minimum, 1)
  assert.deepEqual(preview({ port: 2222 }).nodes, [{ target: 'ops@node-01', role: 'prefill', port: 2222 }])
  assert.deepEqual(plan(undefined).nodes, [{ target: 'ops@node-01', role: 'prefill' }])
  assert.equal(plan({ port: 2222 }).nodes[0].port, 2222)
  for (const port of [0, 65536, 22.5]) {
    assert.throws(() => preview({ port }), /SSH 端口/)
    assert.throws(() => plan({ port }), /SSH 端口/)
  }
})

test('审批摘要标出节点与分发目标的 SSH 端口', () => {
  const task = {
    id: 'task-1', model: 'Qwen', planVersion: 2,
    plan: {
      docsVersion: 'v0.11.0', section: 'deployment', deploymentMode: 'PD 分离',
      nodes: [{ target: 'ops@node-01', role: 'prefill', port: 2222, devices: [0, 1] }, { target: 'ops@node-02', role: 'decode' }],
      links: [],
      image: 'registry.test/vllm:1', weights: '/models/qwen', startup: '先启动 prefill', acceptance: '请求返回 200',
      distribution: [{ target: 'ops@node-01', destination: '/opt/deploy/scripts', files: [{ name: 'start.sh', sha256: 'a'.repeat(64) }] }],
    },
  }
  const summary = summarizeApproval(task)
  assert.match(summary, /ops@node-01:2222 · prefill · 设备 \[0,1\]/)
  assert.match(summary, /ops@node-02 · decode/)
  assert.match(summary, /分发 ops@node-01:2222:\/opt\/deploy\/scripts/)
})

test('已确认方案的端口决定远端操作端口，指定其他端口会被拒绝', () => {
  const node = { target: 'ops@node-01', port: 2222 }
  assert.equal(approvedPort(node, undefined), 2222)
  assert.equal(approvedPort(node, 2222), 2222)
  assert.equal(approvedPort({ target: 'ops@node-01' }, undefined), undefined)
  assert.throws(() => approvedPort(node, 22), /使用 SSH 端口 2222，与指定的 22 不一致/)
  assert.throws(() => approvedPort({ target: 'ops@node-01' }, 2222), /未登记 SSH 端口/)
  assert.throws(() => approvedPort(undefined, 2222), /未登记 SSH 端口/)
})
