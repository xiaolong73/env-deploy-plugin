import type { AgentRequest, Component, Machine, MachineMetrics, Phase, Script, Snapshot } from './model'

export const initialPrompt = '用 vLLM Ascend 在 node-01、node-02 和 node-03 上部署 DeepSeek-V4.1-Flash，采用 2P1D + Mooncake。'

const machines: Machine[] = [
  { id: 'node-01', hostname: 'node-01', ip: '10.0.1.11', npuType: 'Ascend 910B', npuCount: 8, online: true },
  { id: 'node-02', hostname: 'node-02', ip: '10.0.1.12', npuType: 'Ascend 910B', npuCount: 8, online: true },
  { id: 'node-03', hostname: 'node-03', ip: '10.0.1.13', npuType: 'Ascend 910B', npuCount: 8, online: true },
]

const devices = Array.from({ length: 8 }, (_, id) => id)
const components: Component[] = [
  { id: 'proxy', name: 'Proxy', role: '请求路由', endpoint: ':8000', placements: [{ machineId: 'node-01', devices: [] }] },
  { id: 'prefill-1', name: 'Prefill 1', role: '预填充', endpoint: ':8100', placements: [{ machineId: 'node-01', devices }] },
  { id: 'decode', name: 'Decode', role: '解码', endpoint: ':8200', placements: [{ machineId: 'node-03', devices }] },
  { id: 'prefill-2', name: 'Prefill 2', role: '预填充', endpoint: ':8100', placements: [{ machineId: 'node-02', devices }] },
]

function scriptBody(name: string, port: number, parallel: number) {
  return `#!/usr/bin/env bash
# ${name} · 演示脚本，DSH 工作台预览
set -euo pipefail

MODEL_PATH="/models/DeepSeek-V4.1-Flash"
SERVED_MODEL="DeepSeek-V4.1-Flash"
HOST="0.0.0.0"
PORT=${port}
TP_SIZE=${parallel}

# 确认模型权重目录存在
test -d "$MODEL_PATH"

# 启动 vLLM 模型服务
exec vllm serve "$MODEL_PATH" \\
  --served-model-name "$SERVED_MODEL" \\
  --host "$HOST" \\
  --port "$PORT" \\
  --tensor-parallel-size "$TP_SIZE"
`
}

function makeScript(
  id: string, name: string, machineIds: string[],
  body: string, componentId?: string, previousBody?: string,
): Script {
  return {
    id, name, machineIds, componentId,
    versions: previousBody ? [{ id: 'v2', body }, { id: 'v1', body: previousBody }] : [{ id: 'v1', body }],
  }
}

const scripts: Script[] = [
  makeScript('prepare', 'prepare.sh', machines.map((machine) => machine.id), '#!/usr/bin/env bash\n# 检查部署环境\nset -euo pipefail\n\ntest -d /models\ndocker --version\nnpu-smi info\n'),
  makeScript('prefill-1', 'prefill-1.sh', ['node-01'], scriptBody('Prefill 1', 8100, 8), 'prefill-1'),
  makeScript('prefill-2', 'prefill-2.sh', ['node-02'], scriptBody('Prefill 2', 8100, 8), 'prefill-2'),
  makeScript('decode', 'decode.sh', ['node-03'], scriptBody('Decode', 8200, 8), 'decode', scriptBody('Decode', 8200, 4)),
  makeScript('proxy', 'proxy.sh', ['node-01'], '#!/usr/bin/env bash\n# 输出 2P1D 演示路由\nset -euo pipefail\n\necho "Proxy endpoint: http://127.0.0.1:8000"\necho "Prefill endpoints: http://10.0.1.11:8100, http://10.0.1.12:8100"\necho "Decode endpoint: http://10.0.1.13:8200"\n', 'proxy'),
  makeScript('verify', 'verify.sh', ['node-01'], '#!/usr/bin/env bash\n# 检查服务是否就绪\nset -euo pipefail\n\ncurl --fail --silent --max-time 10 http://127.0.0.1:8000/health\n', 'proxy'),
]

const phases: Phase[] = [
  { id: 'request', name: '需求解析', status: 'success', detail: '4 秒' },
  { id: 'docs', name: '文档检索', status: 'success', detail: '12 秒' },
  { id: 'environment', name: '环境检查', status: 'success', detail: '19 秒' },
  { id: 'plan', name: '方案生成及确认', status: 'success', detail: '48 秒' },
  { id: 'resources', name: '资源准备', status: 'success', detail: '4 分 31 秒' },
  { id: 'execute', name: '脚本分发及执行', status: 'running', detail: '正在启动 Decode 实例' },
  { id: 'verify', name: '服务验证', status: 'pending' },
]

const metricSamples = [
  { machineId: 'node-01', containers: 'proxy · prefill-1', utilization: [72, 68, 74, 65, 61, 77, 70, 66], memoryUsed: [48, 50, 47, 46, 45, 50, 49, 47] },
  { machineId: 'node-02', containers: 'prefill-2', utilization: [63, 70, 67, 62, 75, 65, 68, 72], memoryUsed: [46, 49, 48, 45, 50, 47, 48, 49] },
  { machineId: 'node-03', containers: 'decode', utilization: [18, 23, 21, null, 17, 14, 25, 19], memoryUsed: devices.map(() => 42) },
]

const metrics: MachineMetrics[] = metricSamples.map((sample) => ({
  machineId: sample.machineId,
  collectedAt: '09:49:42',
  status: 'current',
  devices: devices.map((id) => ({
    id,
    health: sample.utilization[id] === null ? 'unknown' : 'healthy',
    utilization: sample.utilization[id],
    memoryUsed: sample.memoryUsed[id],
    memoryTotal: 64,
    temperature: 56 + ((id * 3) % 14),
    power: sample.utilization[id] === null ? null : 148 + ((id * 13) % 62),
  })),
  details: {
    'CPU 使用率': '18.4%', '主机内存': '412 / 1024 GiB', '系统磁盘': '2.4 / 8.0 TB',
    '网络收发': '32.1 MB/s ↓ · 18.9 MB/s ↑', '容器': sample.containers,
  },
}))

const sample: Snapshot = {
  plan: {
    id: 'deploy-20261201-01', version: 'v1.3', model: 'DeepSeek-V4.1-Flash', revision: 'demo',
    framework: 'vLLM Ascend', mode: '2P1D', connector: 'Mooncake', machines, components, scripts,
    connections: [
      { id: 'http-p1', source: 'proxy', target: 'prefill-1', type: 'http', protocol: 'HTTP' },
      { id: 'http-p2', source: 'proxy', target: 'prefill-2', type: 'http', protocol: 'HTTP' },
      { id: 'http-d', source: 'proxy', target: 'decode', type: 'http', protocol: 'HTTP' },
      { id: 'kv-p1', source: 'prefill-1', target: 'decode', type: 'kv', protocol: 'Mooncake' },
      { id: 'kv-p2', source: 'prefill-2', target: 'decode', type: 'kv', protocol: 'Mooncake' },
    ],
    parameters: {
      '模型权重目录': '/models/DeepSeek-V4.1-Flash', '容器镜像': 'vllm-ascend:demo',
      '部署框架': 'vLLM Ascend', 'KV Connector': 'Mooncake', 'Prefill TP': '8', 'Decode TP': '8',
    },
    sources: [
      { name: 'vLLM Ascend 官方文档', section: '部署指南', url: 'https://docs.vllm.ai/projects/ascend/en/latest/' },
      { name: 'vLLM Ascend 源代码', section: '兼容性与示例', url: 'https://github.com/vllm-project/vllm-ascend' },
    ],
  },
  runtime: {
    status: 'running', statusLabel: '部署中', elapsed: '07m 42s', phases,
    artifacts: [
      { id: 'weights', name: '模型权重', detail: '三台机器均已复用现有权重', status: 'success' },
      { id: 'image', name: '容器镜像', detail: '3 / 3 节点已就绪', status: 'success' },
      { id: 'scripts', name: '脚本分发', detail: '5 / 6 个脚本已分发', status: 'running', progress: 83 },
    ],
    scriptExecutions: {
      prepare: { distributed: true, status: 'success', exitCode: 0 },
      'prefill-1': { distributed: true, status: 'success', exitCode: 0 },
      'prefill-2': { distributed: true, status: 'success', exitCode: 0 },
      decode: { distributed: true, status: 'running', exitCode: null },
      proxy: { distributed: true, status: 'success', exitCode: 0 },
    },
    componentStatuses: { proxy: 'success', 'prefill-1': 'success', 'prefill-2': 'success', decode: 'warning' },
    connectionStatuses: { 'http-p1': 'success', 'http-p2': 'success', 'http-d': 'pending', 'kv-p1': 'success', 'kv-p2': 'warning' },
    incidents: [{
      componentId: 'decode', machineId: 'node-03', kind: 'KV Cache',
      title: 'KV Connector 初始化超时',
      description: 'Decode 与 Prefill 1 已建立连接，等待 node-02 上的 Prefill 2 响应已超过 90 秒。',
      logIds: ['log-8', 'log-9', 'log-10'],
    }],
    verification: '等待 Decode 服务就绪后检查模型接口。',
  },
  metrics,
  logs: [
    { id: 'log-1', time: '09:47:52.104', machineId: 'node-01', level: 'INFO', source: '脚本执行', scriptId: 'prepare', message: 'Environment check passed: Docker and 8 Ascend 910B devices detected.' },
    { id: 'log-2', time: '09:48:01.015', machineId: 'node-01', level: 'INFO', source: '脚本分发', scriptId: 'prefill-1', componentId: 'prefill-1', message: 'Transferred prefill-1.sh to /opt/deployment/scripts/prefill-1.sh' },
    { id: 'log-12', time: '09:48:01.132', machineId: 'node-02', level: 'INFO', source: '脚本分发', scriptId: 'prefill-2', componentId: 'prefill-2', message: 'Transferred prefill-2.sh to /opt/deployment/scripts/prefill-2.sh' },
    { id: 'log-3', time: '09:48:01.273', machineId: 'node-03', level: 'INFO', source: '脚本分发', scriptId: 'decode', componentId: 'decode', message: 'Transferred decode.sh to /opt/deployment/scripts/decode.sh' },
    { id: 'log-4', time: '09:48:04.821', machineId: 'node-01', level: 'INFO', source: '容器', scriptId: 'proxy', componentId: 'proxy', message: 'Proxy is listening on 0.0.0.0:8000' },
    { id: 'log-5', time: '09:48:06.142', machineId: 'node-03', level: 'INFO', source: '模型服务', scriptId: 'decode', componentId: 'decode', message: 'Starting Mooncake connector. Prefill peers: 10.0.1.11:8100 and 10.0.1.12:8100' },
    { id: 'log-6', time: '09:48:19.932', machineId: 'node-01', level: 'INFO', source: '模型服务', scriptId: 'prefill-1', componentId: 'prefill-1', message: 'Prefill 1 worker ready, tensor_parallel_size=8.' },
    { id: 'log-13', time: '09:48:22.154', machineId: 'node-02', level: 'INFO', source: '模型服务', scriptId: 'prefill-2', componentId: 'prefill-2', message: 'Prefill 2 worker ready, tensor_parallel_size=8.' },
    { id: 'log-7', time: '09:48:33.011', machineId: 'node-03', level: 'DEBUG', source: '模型服务', scriptId: 'decode', componentId: 'decode', message: 'Mooncake handshake established with Prefill 1. Waiting for Prefill 2.' },
    { id: 'log-8', time: '09:49:16.982', machineId: 'node-03', level: 'WARN', source: '模型服务', scriptId: 'decode', componentId: 'decode', message: 'Mooncake peer Prefill 2 is not responding: 10.0.1.12:8100' },
    { id: 'log-9', time: '09:49:36.108', machineId: 'node-03', level: 'ERROR', source: '模型服务', scriptId: 'decode', componentId: 'decode', message: 'KVConnectorInitializationTimeout: handshake with Prefill 2 (10.0.1.12:8100) exceeded 90 seconds' },
    { id: 'log-10', time: '09:49:42.311', machineId: 'node-03', level: 'WARN', source: '服务验证', scriptId: 'decode', componentId: 'decode', message: 'Decode process is active, but readiness check has not passed.' },
  ],
  history: [
    { id: 'history-1', time: '09:42:04.120', machineId: 'node-01', level: 'INFO', source: '脚本执行', scriptId: 'prepare', message: 'Deployment request parsed and 3 targets resolved.' },
    { id: 'history-2', time: '09:44:19.365', machineId: 'node-01', level: 'INFO', source: '权重下载', message: 'Found local model weights. Integrity check passed.' },
    { id: 'history-3', time: '09:47:50.598', machineId: 'node-02', level: 'INFO', source: '镜像拉取', message: 'Target image available in the local registry cache.' },
  ],
}

const singleComponent: Component = {
  id: 'inference', name: 'Inference', role: '模型推理', endpoint: ':8000',
  placements: [{ machineId: 'node-01', devices }],
}

export const scenarios = {
  running: { title: `${sample.plan.mode} · 部署中`, snapshot: sample },
  planned: {
    title: '单实例 · 待确认',
    snapshot: {
      plan: {
        ...sample.plan, id: 'deploy-20261201-02', version: 'v1.0', mode: '单实例', connector: null,
        machines: [machines[0]], components: [singleComponent], connections: [],
        scripts: [makeScript('inference', 'inference.sh', ['node-01'], scriptBody('Inference', 8000, 8), 'inference')],
        parameters: { '模型权重目录': '/models/DeepSeek-V4.1-Flash', '容器镜像': 'vllm-ascend:demo', 'Tensor Parallel': '8' },
      },
      runtime: {
        ...sample.runtime, elapsed: '—', status: 'approval', statusLabel: '待确认', incidents: [],
        scriptExecutions: {}, componentStatuses: {}, connectionStatuses: {},
        phases: phases.map((phase, index): Phase => ({
          ...phase, status: index < 3 ? 'success' : index === 3 ? 'approval' : 'pending',
          detail: index === 3 ? '等待读取并确认脚本' : index < 3 ? phase.detail : undefined,
        })),
        artifacts: sample.runtime.artifacts.map((artifact) => ({ ...artifact, status: 'pending' as const, detail: '等待方案确认', progress: undefined })),
        verification: '方案确认后将检查容器、服务接口及推理响应。',
      },
      metrics: [{ machineId: 'node-01', status: 'unavailable', collectedAt: null, devices: [], details: {} }],
      logs: [], history: [],
    } satisfies Snapshot,
  },
}

export type Scenario = keyof typeof scenarios

export function demoReply(request: AgentRequest, snapshot: Snapshot) {
  const { logs, text } = request
  if (logs?.length) {
    const containsTimeout = logs.some((log) => /timeout|not responding/i.test(log.message))
    return containsTimeout
      ? `选中的 ${logs.length} 条演示日志显示，node-03 上的 Decode 等待 node-02 上的 Prefill 2 响应超时。可以先核对 Prefill 2 的 Mooncake 端点和就绪状态，再检查这两个节点之间的通信。当前证据不足以确定根因。`
      : `收到 ${logs.length} 条演示日志。可以结合对应脚本的退出码与服务就绪状态，检查这些日志是否影响部署。`
  }
  if (/进度|状态/.test(text)) {
    const phase = snapshot.runtime.phases.find((item) => item.status === 'running' || item.status === 'approval')
    return `当前演示任务为「${snapshot.runtime.statusLabel}」。${phase ? `当前阶段为${phase.name}，${phase.detail}。` : ''}`
  }
  return '已收到这条消息。当前为演示会话，你可以在工作台审阅方案、查看 NPU，或选择日志交给 Agent 分析。'
}
