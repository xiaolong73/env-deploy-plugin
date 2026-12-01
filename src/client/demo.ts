import type { AgentRequest, Component, Log, LogLevel, Machine, MachineMetrics, Phase, Script, Snapshot } from './model'
import { communitySources } from '../../dsh/community-sources.js'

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

function scriptBody(name: string, port: number, parallel: number, kvRole?: 'kv_producer' | 'kv_consumer') {
  const transferConfig = {
    kv_connector: 'MooncakeConnectorV1',
    kv_buffer_device: 'npu',
    kv_role: kvRole,
    kv_port: kvRole === 'kv_producer' ? 30300 : 30400,
  }
  const transferArg = kvRole ? ` \\\n  --kv-transfer-config '${JSON.stringify(transferConfig)}'` : ''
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
  --tensor-parallel-size "$TP_SIZE"${transferArg}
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
  makeScript('prefill-1', 'prefill-1.sh', ['node-01'], scriptBody('Prefill 1', 8100, 8, 'kv_producer'), 'prefill-1'),
  makeScript('prefill-2', 'prefill-2.sh', ['node-02'], scriptBody('Prefill 2', 8100, 8, 'kv_producer'), 'prefill-2'),
  makeScript('decode', 'decode.sh', ['node-03'], scriptBody('Decode', 8200, 8, 'kv_consumer'), 'decode', scriptBody('Decode', 8200, 4, 'kv_consumer')),
  makeScript('proxy', 'proxy.sh', ['node-01'], '#!/usr/bin/env bash\n# 输出 2P1D 演示路由\nset -euo pipefail\n\necho "Proxy endpoint: http://127.0.0.1:8000"\necho "Prefill endpoints: http://10.0.1.11:8100, http://10.0.1.12:8100"\necho "Decode endpoint: http://10.0.1.13:8200"\n', 'proxy'),
  makeScript('verify', 'verify.sh', ['node-01'], `#!/usr/bin/env bash
# 确认服务就绪并发起演示推理请求
set -euo pipefail

curl --fail --silent --show-error --max-time 10 http://127.0.0.1:8000/health
for probe in 1 2; do
  curl --fail --silent --show-error --max-time 30 http://127.0.0.1:8000/v1/chat/completions -H 'Content-Type: application/json' -d '{"model":"DeepSeek-V4.1-Flash","messages":[{"role":"user","content":"ping"}],"max_tokens":8}'
done
`, 'proxy'),
]

const phases: Phase[] = [
  { id: 'request', name: '需求解析', status: 'success', detail: '4 秒' },
  { id: 'docs', name: '文档检索', status: 'success', detail: '12 秒' },
  { id: 'environment', name: '环境检查', status: 'success', detail: '19 秒' },
  { id: 'plan', name: '方案生成及确认', status: 'success', detail: '48 秒' },
  { id: 'resources', name: '资源准备', status: 'success', detail: '4 分 31 秒' },
  { id: 'execute', name: '脚本分发及执行', status: 'success', detail: '服务已启动' },
  { id: 'verify', name: '服务验证', status: 'running', detail: '健康检查通过，等待排查推理探测超时' },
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

function vllmLog(
  log: Omit<Log, 'source' | 'stream'> & { level: LogLevel },
  process: string,
  location: string,
): Log {
  const severity = log.level === 'WARN' ? 'WARNING' : log.level
  const prefix = `(${process}) ${severity} 12-01 ${log.time.slice(0, 8)} [${location}]`
  return { ...log, source: '模型服务', stream: 'stdout', message: log.message.split('\n').map((line) => `${prefix} ${line}`).join('\n') }
}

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
    sources: communitySources,
  },
  runtime: {
    status: 'running', statusLabel: '验证中', elapsed: '07m 42s', phases,
    artifacts: [
      { id: 'weights', name: '模型权重', detail: '三台机器均已复用现有权重', status: 'success' },
      { id: 'image', name: '容器镜像', detail: '3 / 3 节点已就绪', status: 'success' },
      { id: 'scripts', name: '脚本分发', detail: '6 / 6 个脚本已分发', status: 'success' },
    ],
    scriptExecutions: {
      prepare: { distributed: true, status: 'success', exitCode: 0 },
      'prefill-1': { distributed: true, status: 'running', exitCode: null },
      'prefill-2': { distributed: true, status: 'running', exitCode: null },
      decode: { distributed: true, status: 'running', exitCode: null },
      proxy: { distributed: true, status: 'success', exitCode: 0 },
      verify: { distributed: true, status: 'failed', exitCode: 28 },
    },
    componentStatuses: { proxy: 'success', 'prefill-1': 'success', 'prefill-2': 'success', decode: 'warning' },
    connectionStatuses: { 'http-p1': 'success', 'http-p2': 'success', 'http-d': 'success', 'kv-p1': 'success', 'kv-p2': 'warning' },
    incidents: [{
      componentId: 'decode', machineId: 'node-03', kind: 'KV Cache',
      title: '推理验证中的 KV Cache 传输超时',
      description: 'Decode 的健康检查通过，但从 node-02 的 Prefill 2 读取 KV Cache 时超时。',
      logIds: ['log-health', 'log-kv-error', 'log-probe-error'],
    }],
    verification: '健康检查通过。经 Prefill 1 的推理探测成功，经 Prefill 2 的探测超时。',
  },
  metrics,
  logs: [
    { id: 'log-1', time: '09:47:52.104', machineId: 'node-01', level: 'INFO', source: '脚本执行', scriptId: 'prepare', stream: 'stdout', message: 'Environment check passed: Docker and 8 Ascend 910B devices detected.' },
    { id: 'log-2', time: '09:48:01.015', machineId: 'node-01', level: 'INFO', source: '脚本分发', scriptId: 'prefill-1', componentId: 'prefill-1', message: 'Transferred prefill-1.sh to /opt/deployment/scripts/prefill-1.sh' },
    { id: 'log-12', time: '09:48:01.132', machineId: 'node-02', level: 'INFO', source: '脚本分发', scriptId: 'prefill-2', componentId: 'prefill-2', message: 'Transferred prefill-2.sh to /opt/deployment/scripts/prefill-2.sh' },
    { id: 'log-3', time: '09:48:01.273', machineId: 'node-03', level: 'INFO', source: '脚本分发', scriptId: 'decode', componentId: 'decode', message: 'Transferred decode.sh to /opt/deployment/scripts/decode.sh' },
    { id: 'log-launch', time: '09:48:02.502', machineId: 'node-03', level: 'INFO', source: '脚本执行', scriptId: 'decode', componentId: 'decode', message: 'Started decode.sh on node-03.' },
    { id: 'log-proxy', time: '09:48:04.821', machineId: 'node-01', level: 'INFO', source: '模型服务', componentId: 'proxy', stream: 'stderr', message: 'INFO:     Uvicorn running on http://0.0.0.0:8000 (Press CTRL+C to quit)' },
    vllmLog({
      id: 'log-engine', time: '09:48:06.142', machineId: 'node-03', level: 'INFO', componentId: 'decode',
      message: "Initializing a V1 LLM engine with config: model='/models/DeepSeek-V4.1-Flash', tensor_parallel_size=8, device_config=npu",
    }, 'EngineCore pid=2846', 'core.py:110'),
    { id: 'log-load', time: '09:48:19.932', machineId: 'node-01', source: '模型服务', componentId: 'prefill-1', stream: 'stderr', message: 'Loading safetensors checkpoint shards: 100% | 16/16 [00:14<00:00, 1.14it/s]' },
    vllmLog({
      id: 'log-connector', time: '09:48:22.154', machineId: 'node-02', level: 'INFO', componentId: 'prefill-2',
      message: 'Creating v1 connector with name: MooncakeConnectorV1 and engine_id: demo-prefill-2',
    }, 'EngineCore pid=2751', 'factory.py:62'),
    vllmLog({
      id: 'log-api', time: '09:49:03.011', machineId: 'node-03', level: 'INFO', componentId: 'decode',
      message: 'Application startup complete.',
    }, 'APIServer pid=2807', 'on.py:62'),
    vllmLog({
      id: 'log-health', time: '09:49:06.238', machineId: 'node-03', level: 'INFO', componentId: 'decode',
      message: '10.0.1.11:55218 - "GET /health HTTP/1.1" 200 OK',
    }, 'APIServer pid=2807', 'httptools_impl.py:485'),
    { id: 'log-probe-ok', time: '09:49:11.150', machineId: 'node-01', source: '服务验证', level: 'INFO', scriptId: 'verify', componentId: 'proxy', message: 'Inference probe via Prefill 1 returned HTTP 200.' },
    vllmLog({
      id: 'log-kv-error', time: '09:49:36.108', machineId: 'node-03', level: 'ERROR', componentId: 'decode',
      message: [
        'Failed to transfer KV cache for request cmpl-check-02: timeout waiting for 10.0.1.12:30300',
        'Traceback (most recent call last):',
        '  File "/vllm-workspace/vllm-ascend/vllm_ascend/distributed/kv_transfer/kv_p2p/mooncake_connector.py", line 751, in _handle_request',
        '    self._transfer_kv_cache_all_groups(req_meta)',
        'TimeoutError: timed out waiting for remote KV metadata',
      ].join('\n'),
    }, 'Worker_TP0 pid=2861', 'mooncake_connector.py:760'),
    { id: 'log-probe-error', time: '09:49:42.311', machineId: 'node-01', level: 'ERROR', source: '服务验证', scriptId: 'verify', componentId: 'proxy', stream: 'stderr', message: 'curl: (28) Operation timed out after 30001 milliseconds with 0 bytes received' },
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
  running: { title: `${sample.plan.mode} · ${sample.runtime.statusLabel}`, snapshot: sample },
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
    const containsTimeout = logs.some((log) => log.source === '模型服务' && /failed to transfer kv cache/i.test(log.message))
    return containsTimeout
      ? `选中的 ${logs.length} 条演示日志显示，node-03 上的 Decode 在推理验证中读取 node-02 的 KV Cache 超时。可以先核对两端同一请求的日志和 Mooncake 端口。当前证据不足以确定根因。`
      : `收到 ${logs.length} 条演示日志。可以结合对应脚本的退出码与服务就绪状态，检查这些日志是否影响部署。`
  }
  if (/进度|状态/.test(text)) {
    const phase = snapshot.runtime.phases.find((item) => item.status === 'running' || item.status === 'approval')
    return `当前演示任务为「${snapshot.runtime.statusLabel}」。${phase ? `当前阶段为${phase.name}，${phase.detail}。` : ''}`
  }
  if (/社区|文档|资料/i.test(text)) return '在右侧总览展开「参考文档与社区资料」，可以打开官方 Mooncake 指南、版本说明和社区问题。'
  return '已收到这条消息。当前为演示会话，你可以在工作台审阅方案、查看 NPU，或选择日志交给 Agent 分析。'
}
