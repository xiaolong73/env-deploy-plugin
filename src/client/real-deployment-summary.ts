import type { DeploymentPlan, DeploymentReviewItem, Status } from './model'
import type { ProbedMachine, TargetMachine } from './SessionOperations'
import { machineName } from './machine-name.js'

export interface OfficialSelection {
  model: string
  section: string
  version: string
  framework?: string
  deploymentMode?: string
  source?: string
}

export type RealDeploymentStep = 'inspect' | 'plan' | 'prepare' | 'distribute' | 'start' | 'verify'
export type DeploymentRole = 'prefill' | 'decode' | 'colocated' | 'support'

export interface RealDeploymentPlan {
  nodes: {
    target: string
    hostname?: string
    address?: string
    publicIp?: string
    privateIp?: string
    port?: number
    role: DeploymentRole
    devices?: number[]
    npuCount?: number
    npuModel?: string
    networkInterface?: string
  }[]
  links?: { source: string; target: string; type: 'http' | 'kv' | 'control'; protocol: string }[]
  image: string
  weights: string
  startup: string
  acceptance: string
  distribution?: { target: string; destination: string; files: { name: string; sha256: string }[] }[]
}

export type DeploymentPlanPreview = Pick<RealDeploymentPlan, 'nodes' | 'links'>
  & Partial<Pick<RealDeploymentPlan, 'image' | 'weights' | 'startup' | 'acceptance'>>

export interface RealDeploymentTask extends OfficialSelection {
  id: string
  status: 'planning' | 'awaiting-approval' | 'running' | 'succeeded' | 'failed' | 'cancelled'
  createdAt?: string
  startedAt: string | null
  finishedAt: string | null
  outcomeEvidence?: string
  planVersion: number
  approvalState?: 'pending' | 'approved' | 'denied'
  plan?: RealDeploymentPlan
  steps?: Partial<Record<RealDeploymentStep, { status: Status; detail?: string; at?: string }>>
}

const roles: Record<DeploymentRole, string> = {
  prefill: 'Prefill', decode: 'Decode', colocated: '同机部署', support: '辅助组件',
}

export function realDeploymentPlan(task: RealDeploymentTask | undefined, preview?: DeploymentPlanPreview, singleTaskId?: string): Partial<DeploymentPlan> {
  const plan = task?.plan ?? preview
  if (!plan) return task ? { id: task.id } : {}
  const targets = new Set(plan.nodes.map(({ target }) => target))
  const prefill = plan.nodes.filter(({ role }) => role === 'prefill').length
  const decode = plan.nodes.filter(({ role }) => role === 'decode').length
  const colocated = plan.nodes.filter(({ role }) => role === 'colocated').length
  const mode = prefill && decode ? `${prefill}P${decode}D` : colocated && !prefill && !decode ? '同机部署' : undefined
  return {
    id: task?.id ?? singleTaskId ?? '',
    version: task?.plan && task.planVersion > 0 ? `v${task.planVersion}` : '',
    ...(mode && { mode }),
    machines: plan.nodes.map((node) => ({
      id: node.target, target: task?.plan || singleTaskId ? node.target : undefined, hostname: node.hostname ?? node.target, ip: node.address ?? '',
      publicIp: node.publicIp, privateIp: node.privateIp,
      port: node.port, networkInterface: node.networkInterface, role: node.role,
      npuCount: node.npuCount ?? 0, npuCountKnown: node.npuCount !== undefined, npuType: node.npuModel ?? '未知', online: false,
    })),
    components: plan.nodes.map((node) => ({
      id: node.target, name: machineName(node), role: roles[node.role], privateIp: node.privateIp,
      placements: [{ machineId: node.target, devices: node.devices ?? [] }],
    })),
    connections: (plan.links ?? []).flatMap((link, index) => targets.has(link.source) && targets.has(link.target)
      ? [{ ...link, id: `link-${index}` }] : []),
    parameters: {
      ...(plan.image && { '容器镜像': plan.image }),
      ...(plan.weights && { '模型权重': plan.weights }),
      ...(plan.startup && { '启动顺序与条件': plan.startup }),
      ...(plan.acceptance && { '验收标准': plan.acceptance }),
    },
  }
}

export function realDeploymentApproval(task?: RealDeploymentTask, cardActive = false) {
  if (cardActive) return { status: 'approval', label: '待审批', detail: '请在当前 DSH 对话的审批卡片确认。' } as const
  if (task?.approvalState === 'approved') return { status: 'success', label: '已批准', detail: '当前方案版本已获批准。' } as const
  if (task?.approvalState === 'denied') return { status: 'cancelled', label: '未批准', detail: '当前方案版本未获批准。' } as const
  if (task?.status === 'awaiting-approval' || task?.approvalState === 'pending') {
    return { status: 'approval', label: '待送审', detail: '方案已保存。请在当前 DSH 对话中让部署助手发起本版方案的审批。' } as const
  }
  return { status: 'pending', label: '暂无待审批事项', detail: '当前没有待审批的部署方案。' } as const
}

export function realDeploymentElapsed(task: RealDeploymentTask, now: number) {
  if (!task.startedAt) return '未开始'
  const start = Date.parse(task.startedAt)
  const end = task.finishedAt ? Date.parse(task.finishedAt) : task.status === 'running' ? now : NaN
  if (!Number.isFinite(start) || !Number.isFinite(end)) return '无计时记录'
  const seconds = Math.floor(Math.max(0, end - start) / 1000)
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor(seconds / 60) % 60
  return `${hours ? `${hours} 小时 ` : ''}${hours || minutes ? `${minutes} 分 ` : ''}${seconds % 60} 秒`
}

export const realDeploymentStatus = {
  planning: ['pending', '任务已创建 · 未开始'],
  'awaiting-approval': ['approval', '方案待审批'],
  running: ['running', '部署中'],
  succeeded: ['success', '推理验证通过'],
  failed: ['failed', '部署失败'],
  cancelled: ['cancelled', '部署已取消'],
} as const

export function realDeploymentReview(plan?: DeploymentPlanPreview, machines: TargetMachine[] = [], probe: ProbedMachine[] = []): DeploymentReviewItem[] {
  const planNodes = plan?.nodes.length ? plan.nodes : undefined
  const matched = probe.filter((row) => (planNodes ?? machines).some(({ target }) =>
    target === row.target || target === row.ssh))
  const failed = matched.filter((row) => !row.reachable)
  const review = (id: string, title: string, details: string[], warning = false): DeploymentReviewItem => ({
    id, title, details, status: warning ? 'warning' : 'pending', statusLabel: warning ? '探测有异常' : details.length ? '已记录' : '暂无记录',
  })
  const hardware = planNodes?.map((node) =>
    [machineName(node), node.npuModel, node.npuCount !== undefined && `${node.npuCount} 个 NPU 设备`,
      node.devices?.length && `已分配设备 ${node.devices.join('、')}`].filter(Boolean).join(' · '))
    ?? machines.filter((machine) => machine.npuModel || machine.npuCount !== undefined).map((machine) =>
      [machineName(machine), machine.npuModel,
        machine.npuCount === undefined ? undefined : `${machine.npuCount} 个 NPU 设备`].filter(Boolean).join(' · '))
  return [
    review('hardware', '硬件与并行度', [...hardware, ...failed.map((machine) => `${machineName(machine)} · ${machine.error || 'SSH 探测失败'}`)], failed.length > 0),
    review('artifacts', '镜像与权重', [
      ...(plan?.image ? [`镜像 ${plan.image}`] : []), ...(plan?.weights ? [`权重 ${plan.weights}`] : []),
    ]),
    review('network', '网卡与节点互联', [
      ...new Set([...machines, ...(plan?.nodes ?? [])].flatMap((machine) =>
        machine.networkInterface || machine.privateIp
          ? [[machineName(machine), machine.networkInterface, machine.privateIp && `内网 ${machine.privateIp}`].filter(Boolean).join(' · ')] : [])),
      ...(plan?.links ?? []).map(({ source, target, protocol }) => `${source} → ${target} · ${protocol}`),
    ]),
    review('acceptance', '启动与验收', [plan?.startup, plan?.acceptance].filter((value): value is string => Boolean(value))),
  ]
}

const stepNames: Record<RealDeploymentStep, string> = {
  inspect: '目标机器与环境', plan: '部署方案', prepare: '资源准备', distribute: '脚本分发', start: '服务启动', verify: '推理验证',
}

export function realDeploymentHistory(task?: RealDeploymentTask) {
  if (!task) return []
  const events: { id: string; time: string; message: string }[] = []
  if (task.createdAt) events.push({ id: 'created', time: task.createdAt, message: '创建部署任务' })
  if (task.startedAt) events.push({ id: 'started', time: task.startedAt, message: '开始执行部署' })
  for (const [id, step] of Object.entries(task.steps ?? {})) {
    if (step.at && step.detail && !(id === 'verify' && step.at === task.finishedAt && step.detail === task.outcomeEvidence)) {
      events.push({ id, time: step.at, message: `${stepNames[id as RealDeploymentStep]} · ${step.detail}` })
    }
  }
  if (task.finishedAt) events.push({ id: 'finished', time: task.finishedAt,
    message: [realDeploymentStatus[task.status][1], task.outcomeEvidence].filter(Boolean).join(' · ') })
  return events.sort((left, right) => Date.parse(right.time) - Date.parse(left.time))
}
