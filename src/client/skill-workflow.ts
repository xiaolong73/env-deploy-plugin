import { scriptLocationLabel } from './model'
import type { Artifact, Connection, DeploymentReviewItem, Log, Phase, ScriptExecution, ScriptLocation, Snapshot, Status } from './model'

const roles = { prefill: 'Prefill', decode: 'Decode', colocated: '共置推理', support: '配套服务' }
const stages = ['inspect', 'save_plan', 'prepare', 'deploy', 'verify'] as const
const names = ['机器探测', '部署方案', '资源准备', '脚本分发与启动', '推理验证']
const phaseLabels = {
  inspected: '模拟探测完成', planned: '待确认资源准备', prepared: '模拟资源已就绪',
  deployed: '模拟启动完成，待验证', verified: '模拟验证通过',
}

interface Image {
  ref: string
  action: 'pull' | 'reuse'
}

interface Weights {
  source: string
  revision: string
  format: string
  path: string
  action: 'download' | 'reuse'
}

export interface SkillTask {
  mode: 'mock'
  jobId: string
  model: string
  phase: keyof typeof phaseLabels
  machines: { hostname: string; address: string; target?: string; role: keyof typeof roles; nic: string; npuModel: string; npuCount: number }[]
  plan?: {
    docsVersion: string
    section: string
    topology: string
    image: Image
    weights: Weights
    allocations?: { hostname: string; devices: number[] }[]
    connections?: Omit<Connection, 'id'>[]
    review?: { hardware?: string; artifacts?: string; network?: string; acceptance?: string }
    scripts: (ScriptLocation & { name: string; hosts: string[]; source: string; preview: string })[]
  }
  times: Partial<Record<typeof stages[number], number>>
  evidence: {
    inspect: { hostname: string; ssh: string; docker: string; npu: string }[]
    save_plan?: { section: string; topology: string; scripts: number }
    prepare?: { hostname: string; image: Image; weights: Weights }[]
    deploy?: (ScriptLocation & { hostname: string; script: string; scriptIndex: number; exitCode: number; stdout: string })[]
    verify?: {
      health: { method: string; path: string; statusCode: number }
      inference: { method: string; path: string; statusCode: number; model: string; output: string }
    }
  }
}

const scriptId = (index: number) => `script-${index + 1}`
const stamp = (time?: number) => time === undefined ? '—' : new Date(time).toLocaleTimeString('zh-CN', { hour12: false })
const npuIds = (count: number) => Array.from({ length: count }, (_, index) => index)
const imageAction = (image: Image) => image.action === 'pull' ? '拉取' : '复用'
const weightAction = (weights: Weights) => weights.action === 'download' ? '下载' : '复用'

function deploymentReview(task: SkillTask, plan: NonNullable<SkillTask['plan']>, allocations: Map<string, number[]>): DeploymentReviewItem[] {
  const { machines, evidence } = task
  const prepared = Boolean(evidence.prepare)
  const verification = evidence.verify
  return [
    {
      id: 'hardware', title: '硬件与并行度', status: 'pending', statusLabel: 'Mock 探测',
      details: machines.map(({ hostname, role, npuModel, npuCount }) => {
        const assigned = allocations.get(hostname)?.length ?? (role === 'support' ? 0 : npuCount)
        return `${hostname} · ${roles[role]} · ${npuModel} · ${npuCount} 个可用设备 / 计划分配 ${assigned} 个`
      }),
      note: plan.review?.hardware,
    },
    {
      id: 'artifacts', title: '镜像与权重', status: prepared ? 'success' : 'pending', statusLabel: prepared ? 'Mock 已就绪' : '待准备',
      details: [`${imageAction(plan.image)}镜像 ${plan.image.ref}`, `${weightAction(plan.weights)}权重 ${plan.weights.format} · ${plan.weights.path}`],
      note: plan.review?.artifacts ?? '实际制品的版本、挂载及权重完整性待核实。',
    },
    {
      id: 'network', title: '网卡与节点互联', status: 'pending', statusLabel: '待实测',
      details: [
        ...machines.map(({ hostname, address, nic }) => `${hostname} · ${address} · ${nic}`),
        ...(plan.connections ?? []).map(({ source, target, protocol }) => `${source} → ${target} · ${protocol}`),
      ],
      note: plan.review?.network ?? '实际网卡选择、端口占用及节点间通信待核实。',
    },
    {
      id: 'acceptance', title: '启动与验收', status: verification ? 'success' : 'pending', statusLabel: verification ? 'Mock 验证完成' : '待验证',
      details: verification ? [
        `${verification.health.method} ${verification.health.path} · HTTP ${verification.health.statusCode}`,
        `${verification.inference.method} ${verification.inference.path} · HTTP ${verification.inference.statusCode}`,
      ] : ['按选定官方章节核对后端就绪，再通过方案指定的入口发起推理请求。'],
      note: plan.review?.acceptance,
    },
  ]
}

export function skillSnapshot(task: SkillTask): Snapshot {
  const { plan, evidence, phase, times } = task
  const inspection = new Map(evidence.inspect.map((row) => [row.hostname, row]))
  const allocations = new Map(plan?.allocations?.map(({ hostname, devices }) => [hostname, devices]))
  const approval = phase === 'planned' ? 'prepare' : phase === 'prepared' ? 'execute' : undefined
  const status = approval ? 'approval' : phase === 'verified' ? 'success' : 'running'
  const machines = task.machines.map(({ hostname, address, target, npuModel, npuCount }) => ({
    id: hostname, hostname, ip: address, npuType: npuModel, npuCount, online: inspection.get(hostname)?.ssh === 'reachable',
    target: target ?? address,
  }))
  const components = task.machines.map(({ hostname, role, npuCount }) => ({
    id: hostname, name: roles[role], role: hostname,
    placements: [{ machineId: hostname, devices: allocations.get(hostname) ?? (plan && role !== 'support' ? npuIds(npuCount) : []) }],
  }))
  const connections = (plan?.connections ?? []).map((connection, index) => ({ ...connection, id: `connection-${index + 1}` }))
  const scripts = (plan?.scripts ?? []).map((script, index) => ({
    id: scriptId(index), name: script.name, machineIds: script.hosts,
    runIn: script.runIn, container: script.container,
    versions: [{ id: 'v1', body: script.preview }],
  }))
  const logs: Log[] = []
  for (const [index, row] of (evidence.prepare ?? []).entries()) {
    const common = { machineId: row.hostname, time: stamp(times.prepare), level: 'INFO' as const }
    logs.push({ ...common, id: `weight-${index}`, source: '权重下载', message: `模拟${weightAction(row.weights)}权重完成 ${row.weights.path}` },
      { ...common, id: `image-${index}`, source: '镜像拉取', message: `模拟${imageAction(row.image)}镜像完成 ${row.image.ref}` })
  }
  for (const [index, row] of (evidence.deploy ?? []).entries()) {
    const common = { machineId: row.hostname, componentId: row.hostname, scriptId: scriptId(row.scriptIndex), time: stamp(times.deploy), level: 'INFO' as const }
    const message = row.runIn ? `[${scriptLocationLabel(row)}] ${row.stdout}` : row.stdout
    logs.push({ ...common, id: `transfer-${index}`, source: '脚本分发', message: `模拟下发 ${row.script}` },
      { ...common, id: `script-${index}`, source: '脚本执行', stream: 'stdout', message })
  }
  const verification = evidence.verify
  if (verification) {
    const { health, inference } = verification
    const common = { machineId: '推理服务', time: stamp(times.verify), source: '服务验证' as const, level: 'INFO' as const }
    logs.push({ ...common, id: 'health', message: `模拟 ${health.method} ${health.path} → HTTP ${health.statusCode}` },
      { ...common, id: 'inference', message: `模拟 ${inference.method} ${inference.path} → HTTP ${inference.statusCode}\n${inference.output}` })
  }
  const scriptExecutions: Record<string, ScriptExecution> = {}
  for (const [index, script] of scripts.entries()) {
    const outcomes = (evidence.deploy ?? []).filter((row) => row.scriptIndex === index)
    if (outcomes.length !== script.machineIds.length) continue
    const exitCode = outcomes.find((row) => row.exitCode !== 0)?.exitCode ?? 0
    scriptExecutions[script.id] = { distributed: true, status: exitCode === 0 ? 'success' : 'failed', exitCode }
  }
  const waitingFor = approval === 'execute' ? 'deploy' : approval
  const phases: Phase[] = stages.map((id, index) => ({
    id, name: names[index], status: evidence[id] ? 'success' : id === waitingFor ? 'approval'
      : phase === 'deployed' && id === 'verify' ? 'running' : 'pending',
  }))
  const artifacts: Artifact[] = plan ? [
    { id: 'weights', name: '模型权重', detail: `${weightAction(plan.weights)} ${plan.weights.path}`, status: evidence.prepare ? 'success' : 'pending' },
    { id: 'image', name: '容器镜像', detail: `${imageAction(plan.image)} ${plan.image.ref}`, status: evidence.prepare ? 'success' : 'pending' },
    { id: 'scripts', name: '脚本分发', detail: scripts.map(({ name }) => name).join('、'), status: evidence.deploy ? 'success' : 'pending' },
  ] : []
  const componentStatuses = Object.fromEntries<Status>(components.map(({ id }) => [
    id, evidence.deploy?.some(({ hostname }) => hostname === id) ? 'success' : 'pending',
  ]))
  const seconds = Math.round((Math.max(...Object.values(times)) - (times.inspect ?? 0)) / 1000)
  return {
    mode: 'skill-mock',
    review: plan && deploymentReview(task, plan, allocations),
    plan: {
      id: task.jobId, model: task.model, version: plan?.docsVersion ?? '待生成', revision: plan?.weights.revision ?? '—',
      framework: 'vLLM Ascend', mode: plan?.topology ?? '待生成', connector: null, machines, components, connections, scripts,
      parameters: plan ? {
        '容器镜像': plan.image.ref, '模型权重目录': plan.weights.path, '权重来源': plan.weights.source, '权重格式': plan.weights.format,
        '机器网卡': task.machines.map(({ hostname, nic }) => `${hostname} ${nic}`).join('、'),
      } : {},
      sources: plan ? [{ name: `vLLM Ascend ${plan.docsVersion}`, section: plan.topology, url: plan.section }] : [],
    },
    runtime: {
      status, statusLabel: phaseLabels[phase], approval, elapsed: `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`,
      phases, artifacts, scriptExecutions, componentStatuses, connectionStatuses: {}, incidents: [],
      verification: verification ? `模拟健康检查 HTTP ${verification.health.statusCode}，推理请求 HTTP ${verification.inference.statusCode}。${verification.inference.output}`
        : '等待模拟验证。',
    },
    metrics: task.machines.map(({ hostname, target, nic, npuCount }) => ({
      machineId: hostname, collectedAt: stamp(times.inspect), status: 'current',
      devices: npuIds(npuCount).map((index) => ({ id: index, health: inspection.get(hostname)?.npu === 'healthy' ? 'healthy' : 'unknown',
        utilization: null, memoryUsed: null, memoryTotal: null, temperature: null, power: null })),
      details: {
        ...(target ? { '连接目标': target } : {}),
        '网卡（模拟）': nic,
        'SSH（模拟）': inspection.get(hostname)?.ssh ?? '未知',
        'Docker（模拟）': inspection.get(hostname)?.docker ?? '未知',
      },
    })),
    logs, history: [],
  }
}
