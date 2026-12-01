import { scenarios } from './demo'
import type { DeploymentApproval, Log, Phase, ScriptExecution, Snapshot, Status } from './model'

export interface DemoJob {
  key: string
  model: string
  startedAt: number
  preparationApprovedAt?: number
  executionApprovedAt?: number
}

const planningMs = 4_200
const prepareMs = 4_500
const deployMs = 6_500
const verifyMs = 4_000
const executionMs = deployMs + verifyMs
const fixture = scenarios.running.snapshot

function approvalKey(job: DemoJob, approval: DeploymentApproval) {
  const prefix = approval === 'prepare' ? 'model-deployment:approval:' : 'model-deployment:execution-approval:'
  return prefix + job.key
}

function readApproval(job: DemoJob, approval: DeploymentApproval, earliest: number) {
  const saved = Number(sessionStorage.getItem(approvalKey(job, approval)))
  return Number.isFinite(saved) && saved >= earliest ? saved : undefined
}

export function jobFromLocation(search: URLSearchParams): DemoJob | undefined {
  const key = search.get('job')
  const model = search.get('model')
  const startedAt = Number(search.get('startedAt'))
  if (!key || !model || !/^[A-Za-z0-9][A-Za-z0-9._/+\-]{0,95}$/.test(model) || !Number.isFinite(startedAt) || startedAt <= 0) return
  const job: DemoJob = { key, model, startedAt }
  try {
    job.preparationApprovedAt = readApproval(job, 'prepare', startedAt + planningMs)
    if (job.preparationApprovedAt !== undefined) {
      job.executionApprovedAt = readApproval(job, 'execute', job.preparationApprovedAt + prepareMs)
    }
  } catch {
    // A restricted browser can still run the rehearsal in memory.
  }
  return job
}

export function approveJob(job: DemoJob, approval: DeploymentApproval, now: number): DemoJob {
  if (approval === 'prepare') {
    if (job.preparationApprovedAt !== undefined || now < job.startedAt + planningMs) return job
  } else if (job.executionApprovedAt !== undefined || job.preparationApprovedAt === undefined || now < job.preparationApprovedAt + prepareMs) {
    return job
  }
  try {
    sessionStorage.setItem(approvalKey(job, approval), String(now))
  } catch {
    // In-memory state remains sufficient for this rehearsal.
  }
  return approval === 'prepare' ? { ...job, preparationApprovedAt: now } : { ...job, executionApprovedAt: now }
}

function elapsedLabel(milliseconds: number) {
  const seconds = Math.floor(Math.max(0, milliseconds) / 1000)
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}m ${String(seconds % 60).padStart(2, '0')}s`
}

function stamp(at: number) {
  return new Date(at).toLocaleTimeString('en-GB', { hour12: false })
}

interface TimedLog extends Omit<Log, 'time' | 'id'> {
  after: number
}

function executionLogs(job: DemoJob, now: number): Log[] {
  const model = job.model
  const preparation: TimedLog[] = [
    { after: 0, machineId: 'node-01', source: '权重下载', level: 'INFO', message: `Mock artifact check: reused /models/${model} on all three nodes.` },
    { after: 2300, machineId: 'node-02', source: '镜像拉取', level: 'INFO', message: 'Mock artifact check: vllm-ascend:demo is available on all three nodes.' },
  ]
  const execution: TimedLog[] = [
    { after: 0, machineId: 'node-01', source: '脚本分发', level: 'INFO', scriptId: 'prepare', message: 'Mock executor: scripts distributed to node-01, node-02 and node-03.' },
    { after: 1100, machineId: 'node-01', source: '模型服务', componentId: 'prefill-1', stream: 'stdout', level: 'INFO', message: '(EngineCore pid=2841) INFO [core.py:110] Prefill 1 engine ready.' },
    { after: 2600, machineId: 'node-02', source: '模型服务', componentId: 'prefill-2', stream: 'stdout', level: 'INFO', message: '(EngineCore pid=2842) INFO [factory.py:62] Prefill 2 initialized MooncakeConnectorV1.' },
    { after: 4300, machineId: 'node-03', source: '模型服务', componentId: 'decode', stream: 'stdout', level: 'INFO', message: '(APIServer pid=2807) INFO [on.py:62] Application startup complete.' },
    { after: deployMs, machineId: 'node-01', source: '服务验证', componentId: 'proxy', scriptId: 'verify', level: 'INFO', message: 'GET /health → HTTP 200 on the simulated service.' },
    { after: deployMs + 1850, machineId: 'node-03', source: '服务验证', componentId: 'decode', scriptId: 'verify', level: 'INFO', message: 'Mock probes via Prefill 1 and Prefill 2 both completed KV Cache transfer.' },
    { after: executionMs, machineId: 'node-01', source: '服务验证', componentId: 'proxy', scriptId: 'verify', stream: 'stdout', level: 'INFO', message: `POST /v1/chat/completions → HTTP 200\n${JSON.stringify({ model, choices: [{ message: { role: 'assistant', content: '模拟推理成功，服务已就绪。' } }] }, null, 2)}` },
  ]
  const timed = (rows: TimedLog[], startedAt: number | undefined, source: string) => {
    if (startedAt === undefined) return []
    return rows.flatMap(({ after, ...row }) => startedAt + after <= now
      ? [{ ...row, id: `mock-log-${source}-${after}`, time: stamp(startedAt + after) }]
      : [])
  }
  return [
    ...timed(preparation, job.preparationApprovedAt, 'prepare'),
    ...timed(execution, job.executionApprovedAt, 'execute'),
  ]
}

export function workflowSnapshot(job: DemoJob, now: number): Snapshot {
  const plannedFor = now - job.startedAt
  const hasPlan = plannedFor >= planningMs
  const preparation = job.preparationApprovedAt === undefined ? -1 : now - job.preparationApprovedAt
  const prepared = preparation >= prepareMs
  const execution = job.executionApprovedAt === undefined ? -1 : now - job.executionApprovedAt
  const deploying = execution >= 0
  const verifying = execution >= deployMs
  const complete = execution >= executionMs
  const stage = complete ? 7 : verifying ? 6 : prepared ? 5 : preparation >= 0 ? 4
    : hasPlan ? 3 : plannedFor >= 2200 ? 2 : plannedFor >= 1100 ? 1 : 0
  const approval: DeploymentApproval | undefined = stage === 3 ? 'prepare' : stage === 5 && !deploying ? 'execute' : undefined
  const status: Status = complete ? 'success' : approval ? 'approval' : 'running'
  const label = ['规划中', '规划中', '规划中', '待确认准备', '准备资源', approval === 'execute' ? '待确认执行' : '部署中', '验证中', '部署成功'][stage]
  const phaseDetails = [
    `解析模型 ${job.model}`, '匹配 vLLM Ascend 社区部署指南', '检查 node-01、node-02、node-03',
    '审阅 2P1D 方案并确认资源准备', '检查权重与容器镜像',
    approval === 'execute' ? '确认机器、NPU 分配和脚本后开始执行' : '依次启动 Prefill、Decode 和 Proxy',
    '检查健康端点和推理响应',
  ]
  const phases: Phase[] = fixture.runtime.phases.map((phase, index) => ({
    id: phase.id,
    name: phase.name,
    status: index < stage ? 'success' : index !== stage ? 'pending' : approval ? 'approval' : 'running',
    detail: index === stage ? phaseDetails[index] : undefined,
  }))

  const componentStatuses: Record<string, Status> = {}
  const componentStart = { 'prefill-1': 1100, 'prefill-2': 2600, decode: 4300, proxy: 5600 }
  if (deploying) {
    for (const [component, offset] of Object.entries(componentStart)) {
      componentStatuses[component] = execution >= offset ? 'success' : 'running'
    }
  }
  const scripts = hasPlan ? fixture.plan.scripts.map((script) => ({
    ...script,
    versions: script.versions.map((version) => ({
      ...version,
      body: version.body.replaceAll(fixture.plan.model, job.model),
    })),
  })) : []
  const scriptExecutions: Record<string, ScriptExecution> = {}
  if (deploying) {
    for (const script of scripts) {
      const verified = script.id === 'verify' && complete
      const finished = verified || script.id === 'prepare' || (script.id === 'proxy' && verifying)
      const running = script.id !== 'verify' || verifying
      scriptExecutions[script.id] = { distributed: true, status: finished ? 'success' : running ? 'running' : 'pending', exitCode: finished ? 0 : null }
    }
  }
  const artifacts = fixture.runtime.artifacts.map((artifact) => {
    const scriptsArtifact = artifact.id === 'scripts'
    const ready = scriptsArtifact ? deploying : prepared
    const active = !scriptsArtifact && preparation >= 0
    const itemStatus: Status = ready ? 'success' : active ? 'running' : 'pending'
    const progress = itemStatus === 'running' ? Math.min(99, Math.round(preparation / prepareMs * 100)) : undefined
    const detail = ready ? artifact.detail : active ? '正在模拟准备' : scriptsArtifact ? '等待执行确认' : '等待资源准备确认'
    return { ...artifact, status: itemStatus, progress, detail }
  })

  return {
    plan: {
      ...fixture.plan,
      id: `demo-${Math.floor(job.startedAt / 1000)}`,
      model: job.model,
      version: 'v1',
      components: hasPlan ? fixture.plan.components : [],
      connections: hasPlan ? fixture.plan.connections : [],
      scripts,
      parameters: hasPlan ? {
        ...fixture.plan.parameters,
        '模型权重目录': `/models/${job.model}`,
      } : {},
      sources: hasPlan ? fixture.plan.sources : [],
    },
    runtime: {
      status, statusLabel: label, approval, phases, artifacts, componentStatuses, scriptExecutions,
      elapsed: elapsedLabel(complete ? job.executionApprovedAt! + executionMs - job.startedAt : plannedFor),
      connectionStatuses: verifying ? { 'http-p1': 'success', 'http-p2': 'success', 'http-d': 'success', 'kv-p1': 'success', 'kv-p2': 'success' } : {},
      incidents: [],
      verification: complete ? '三台演示机器就绪。健康检查和经两个 Prefill 节点的推理探测均通过，模拟接口返回 HTTP 200。'
        : verifying ? '健康检查通过，正在验证两条推理路径。' : '等待服务就绪。',
    },
    metrics: fixture.metrics.filter((sample) =>
      componentStatuses[sample.machineId === 'node-01' ? 'prefill-1' : sample.machineId === 'node-02' ? 'prefill-2' : 'decode'] === 'success',
    ).map((sample) => ({ ...sample, collectedAt: stamp(complete ? job.executionApprovedAt! + executionMs : now) })),
    logs: executionLogs(job, now),
    history: [],
  }
}

export function jobFinished(job: DemoJob, now: number) {
  return job.executionApprovedAt !== undefined && now - job.executionApprovedAt >= executionMs
}
