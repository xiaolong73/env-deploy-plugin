import type { Phase } from './model'
import type { RealDeploymentStep, RealDeploymentTask } from './real-deployment-summary'
import type { SessionOperationsData } from './SessionOperations'
import type { DeploymentRun } from './use-deployment-runs'
import type { MachineLabel } from './machine-name.js'
import { matchingMachine } from './machine-inventory.js'

const deliveryStages = {
  approving: { status: 'approval', detail: '脚本分发待审批，请在当前 DSH 对话的审批卡片确认。' },
  transferring: { status: 'running', detail: '当前方案的脚本正在分发。' },
  denied: { status: 'warning', detail: '本次分发未获批准。' },
} as const
export type PlanDeliveryProgress = keyof typeof deliveryStages

const realStages = [
  ['inspect', '目标机器与环境'], ['plan', '部署方案'], ['distribute', '脚本分发'],
  ['prepare', '资源准备'], ['start', '服务启动'], ['verify', '推理验证'],
] as const satisfies ReadonlyArray<readonly [RealDeploymentStep, string]>

type StageState = Pick<Phase, 'status' | 'detail'>

function inspection(task: RealDeploymentTask | undefined, operations?: SessionOperationsData): StageState | undefined {
  if (!task && operations?.probeActivity === 'running') return { status: 'running', detail: '正在通过 SSH 检查目标环境。' }
  if (!task && operations?.probeActivity) return { status: 'warning', detail: '本次探测未完成，请在对话中查看工具结果。' }
  const targets = task ? task.plan?.nodes : operations?.machines
  const probe = operations?.machineProbes ?? operations?.probe
  if (!probe?.length || (task && !targets?.length)) return
  const matched = targets?.length ? targets.map((target) => matchingMachine(target, probe)) : probe
  const reachable = matched.filter((machine) => machine?.reachable)
  if (!matched.some(Boolean)) return
  const partial = reachable.length < matched.length || reachable.some((machine) =>
    machine?.checks?.some(({ exitCode }) => exitCode !== 0) || machine?.docker === 'unavailable' || machine?.npuCount === 0)
  return partial ? { status: 'warning', detail: `已采集 ${reachable.length}/${matched.length} 台，部分结果待核对。` }
    : { status: 'success', detail: `已采集 ${reachable.length} 台的 SSH 探测结果。` }
}

function sessionDistribution(operations?: SessionOperationsData): StageState | undefined {
  const live = operations?.progress
  if (live) return deliveryStages[live]
  const status = operations?.latestDeliveryStatus ?? operations?.batchDelivery?.status ?? operations?.delivery?.status
  switch (status) {
    case 'uploaded': case 'verified': return { status: 'success', detail: '最近一批脚本已分发。' }
    case 'failed': return { status: 'failed', detail: '脚本分发失败，请查看脚本页。' }
    case 'partial': case 'cancelled': return { status: 'warning', detail: '本批分发未全部完成，请查看脚本页。' }
  }
}

function scriptStage(run: DeploymentRun): RealDeploymentStep | undefined {
  return run.kind === 'weights' || run.kind === 'image' ? 'prepare' : run.stage
}

function scriptProgress(run: DeploymentRun, labelMachine?: MachineLabel): StageState {
  const target = labelMachine?.(run.target) ?? run.target
  if (run.status === 'connecting') return { status: 'running', detail: `正在建立 SSH 连接 · ${target}` }
  if (run.status === 'running') return { status: 'running', detail: `正在执行 ${run.path} · ${target}` }
  if (run.status === 'succeeded') return { status: 'pending', detail: '脚本已退出（退出码 0），等待阶段验收。' }
  if (run.status === 'failed') return { status: 'failed', detail: `脚本执行失败${run.exitCode === undefined ? '' : `（退出码 ${run.exitCode}）`}。` }
  return { status: 'warning', detail: '脚本跟踪已中断，请核对远端状态。' }
}

function singleNodeStages(run: DeploymentRun) {
  const stage = run.deploymentStage
  const finished = !['connecting', 'running'].includes(run.status)
  const success = run.status === 'succeeded'
  const currentId = stage === 'approved' ? 'inspect' : stage === 'upload' ? 'distribute'
    : stage === 'prepare' ? 'prepare' : stage === 'verify' ? 'verify' : 'start'
  const currentStatus = success ? 'success' : run.status === 'failed' ? 'failed'
    : run.status === 'cancelled' ? 'cancelled' : finished ? 'warning' : 'running'
  const steps = realStages.map(([id, name]): Phase => {
    const step: Phase = { id, name, status: 'pending' }
    if (id === currentId) return { ...step, status: currentStatus, detail: run.stageEvidence ?? run.lastLog?.message }
    if (id === 'plan') return { ...step, status: 'success', detail: '部署脚本已获一次性批准。' }
    if (id === 'inspect') return { ...step, status: 'success', detail: 'SSH 目标与审批一致。' }
    if (id === 'distribute' && stage !== 'approved') return { ...step, status: 'success', detail: '脚本已上传并通过回读校验。' }
    if (id === 'prepare') {
      if (run.resourcesPrepared || stage === 'readiness' || stage === 'verify') return { ...step, status: 'success', detail: '已核对并复用本地镜像和权重。' }
    }
    if (id === 'start' && stage === 'verify') return { ...step, status: 'success', detail: '容器已启动，就绪接口已返回预期模型。' }
    return step
  })
  return { steps, current: finished ? [] : steps.filter(({ id }) => id === currentId), ended: finished }
}

export function deploymentStages({ phases = [], task, single, runs = [], operations, planDeliveryProgress, registeredCount = 0, selected = false, preview = false, labelMachine }: {
  phases?: Phase[]; task?: RealDeploymentTask; single?: DeploymentRun; runs?: DeploymentRun[]; operations?: SessionOperationsData
  planDeliveryProgress?: PlanDeliveryProgress; registeredCount?: number; selected?: boolean; preview?: boolean
  labelMachine?: MachineLabel
}) {
  if (single?.deploymentStage) return singleNodeStages(single)
  const ended = Boolean(task && ['succeeded', 'failed', 'cancelled'].includes(task.status))
  const inspected = !ended && inspection(task, operations)
  const eligibleRuns = ended ? [] : runs.filter((run) => run.kind !== 'deployment' &&
    (task ? task.id === run.taskId && task.planVersion === run.planVersion : run.taskId === undefined))
  const observedScripts = new Set<string>()
  const liveStages = new Set<string>()
  const steps = realStages.map(([id, name]): Phase => {
    const reported = task ? task.steps?.[id] : phases.find((phase) => phase.id === id)
    const passing = reported?.status === 'success' || reported?.status === 'skipped'
    const matchingRuns = eligibleRuns.filter((run) => scriptStage(run) === id)
    const latest = matchingRuns.filter((run, index) => matchingRuns.findIndex((entry) => entry.target === run.target && entry.path === run.path) === index)
    const run = latest.find(({ status }) => status === 'connecting' || status === 'running')
      ?? latest.find(({ status }) => status !== 'succeeded') ?? latest[0]
    const live = run && (!reported || reported.status === 'running' || reported.status === 'pending') ? scriptProgress(run, labelMachine) : undefined
    if (live) observedScripts.add(id)
    const detail = !task && id === 'inspect' && registeredCount ? `已登记 ${registeredCount} 台，环境待核对`
      : id === 'plan' && preview ? '已同步方案预览，待确认镜像、权重、节点及执行顺序'
        : id === 'prepare' ? '检查或获取各节点所需的镜像和权重'
        : !task && id === 'plan' && operations?.scripts?.length ? '部署脚本已同步，待审阅'
        : !task && id === 'plan' && selected ? '已选官方章节，尚未生成任务方案' : undefined
    const delivery = !ended && id === 'distribute' && !passing
      ? (task ? planDeliveryProgress && deliveryStages[planDeliveryProgress] : sessionDistribution(operations)) : undefined
    const observedInspection = id === 'inspect' && (!reported || reported.status === 'pending' || reported.status === 'running') && inspected
    if (live?.status === 'running' || delivery || (observedInspection && observedInspection.status === 'running')) liveStages.add(id)
    return { status: 'pending', detail, ...reported, ...observedInspection, ...delivery, ...live, id, name }
  })
  // A later recorded milestone supersedes earlier missing evidence. Planned skips don't move the focus.
  const lastSuccess = steps.map(({ status }) => status).lastIndexOf('success')
  const active = steps.filter(({ id, status }, index) =>
    (index > lastSuccess || liveStages.has(id)) && (status === 'running' || status === 'approval'))
  const unresolved = steps.slice(lastSuccess + 1).filter(({ status }) => status !== 'skipped')
  const observed = unresolved.filter(({ id, status }) => status !== 'pending' || observedScripts.has(id)).at(-1)
  const current = ended ? [] : active.length ? active
    : task?.status === 'awaiting-approval' && task.approvalState !== 'approved' ? steps.filter(({ id }) => id === 'plan')
    : observed ? [observed] : unresolved.slice(0, 1)
  return { steps, current, ended }
}
