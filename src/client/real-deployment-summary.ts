import type { DeploymentPlan, Status } from './model'

export interface OfficialSelection {
  model: string
  section: string
  version: string
  framework?: string
  deploymentMode?: string
}

export type RealDeploymentStep = 'inspect' | 'plan' | 'prepare' | 'distribute' | 'start' | 'verify'
export type DeploymentRole = 'prefill' | 'decode' | 'colocated' | 'support'

export interface RealDeploymentPlan {
  nodes: {
    target: string
    hostname?: string
    address?: string
    role: DeploymentRole
    devices?: number[]
    npuCount?: number
    npuModel?: string
  }[]
  links?: { source: string; target: string; type: 'http' | 'kv' | 'control'; protocol: string }[]
  image: string
  weights: string
  startup: string
  acceptance: string
  distribution?: { target: string; destination: string; files: { name: string; sha256: string }[] }[]
}

export interface RealDeploymentTask extends OfficialSelection {
  id: string
  status: 'planning' | 'awaiting-approval' | 'running' | 'succeeded' | 'failed' | 'cancelled'
  startedAt: string | null
  finishedAt: string | null
  outcomeEvidence?: string
  planVersion: number
  approvalState?: 'pending' | 'approved' | 'denied'
  plan?: RealDeploymentPlan
  steps?: Partial<Record<RealDeploymentStep, { status: Status; detail?: string }>>
}

const roles: Record<DeploymentRole, string> = {
  prefill: 'Prefill', decode: 'Decode', colocated: '同机部署', support: '辅助组件',
}

/** Only saved task allocations contribute graph components and links; registered machines are not graph data. */
export function realDeploymentPlan(task: RealDeploymentTask | undefined): Partial<DeploymentPlan> {
  if (!task) return {}
  const { plan, planVersion } = task
  if (!plan) return { id: task.id }
  const targets = new Set(plan.nodes.map(({ target }) => target))
  return {
    id: task.id,
    version: planVersion > 0 ? `v${planVersion}` : '',
    machines: plan.nodes.map((node) => ({
      id: node.target, target: node.target, hostname: node.hostname ?? node.target, ip: node.address ?? '',
      npuCount: node.npuCount ?? 0, npuType: node.npuModel ?? '未知', online: false,
    })),
    components: plan.nodes.map((node) => ({
      id: node.target, name: node.hostname ?? node.target, role: roles[node.role],
      placements: [{ machineId: node.target, devices: node.devices ?? [] }],
    })),
    connections: (plan.links ?? []).flatMap((link, index) => targets.has(link.source) && targets.has(link.target)
      ? [{ ...link, id: `link-${index}` }] : []),
    parameters: { '容器镜像': plan.image, '模型权重': plan.weights, '启动顺序与条件': plan.startup, '验收标准': plan.acceptance },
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
