import type { Phase } from './model'
import type { RealDeploymentStep, RealDeploymentTask } from './real-deployment-summary'
import type { SessionOperationsData } from './SessionOperations'
import type { DeploymentRun } from './use-deployment-runs'
import type { MachineLabel } from './machine-name.js'
import { matchingMachine } from './machine-inventory.js'

const deliveryStages = {
  transferring: { status: 'running', detail: '当前方案的脚本正在分发。' },
} as const
export type PlanDeliveryProgress = keyof typeof deliveryStages

const realStages = [
  ['inspect', '目标机器与环境'], ['plan', '部署方案'], ['distribute', '脚本分发'],
  ['prepare', '资源准备'], ['start', '服务启动'], ['verify', '推理验证'],
] as const satisfies ReadonlyArray<readonly [RealDeploymentStep, string]>

type StageState = Pick<Phase, 'status' | 'detail'>

function inspection(task: RealDeploymentTask | undefined, operations?: SessionOperationsData): StageState | undefined {
  if (operations?.probeActivity === 'running') return { status: 'running', detail: '正在通过 SSH 检查目标环境。' }
  if (operations?.probeActivity === 'failed' || operations?.probeActivity === 'interrupted') {
    return { status: 'warning', detail: operations.probeError ?? '本次探测未完成，请在对话中查看工具结果。' }
  }
  const targets = task?.plan?.nodes ?? operations?.machines
  const probe = operations?.machineProbes ?? operations?.probe ?? []
  const matched = targets?.length ? targets.map((target) => matchingMachine(target, probe)) : task ? [] : probe
  const reachable = matched.filter((machine) => machine?.reachable)
  if (!matched.some(Boolean)) return operations?.probeActivity === 'checked'
    ? { status: 'pending', detail: 'SSH 检查已返回，等待同步环境探测结果。' } : undefined
  const partial = reachable.length < matched.length || reachable.some((machine) =>
    machine?.checks?.some(({ exitCode }) => typeof exitCode === 'number' && exitCode !== 0) || machine?.docker === 'unavailable' || machine?.npuCount === 0)
  return partial ? { status: 'warning', detail: `已采集 ${reachable.length}/${matched.length} 台，部分结果待核对。` }
    : { status: 'success', detail: `已采集 ${reachable.length} 台的 SSH 探测结果。` }
}

const preparationProbe = {
  running: { status: 'running', detail: '正在通过 SSH 检查本地镜像和权重。' },
  checked: { status: 'pending', detail: '资源检查已返回，等待核对各节点的结果。' },
  failed: { status: 'warning', detail: '本次资源检查有失败，请查看对话中的工具结果。' },
  interrupted: { status: 'warning', detail: '本次资源检查未完成，请查看对话中的工具结果。' },
} as const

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
    if (id === 'plan') return { ...step, status: 'success', detail: '部署脚本已就绪，开始执行。' }
    if (id === 'inspect') return { ...step, status: 'success', detail: 'SSH 目标与方案一致。' }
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
  // 结束的任务也要展示已采集的环境证据：探测结果属于事实记录，不是实时活动。
  const inspected = task?.sourceTaskId ? undefined : inspection(task, operations)
  const eligibleRuns = ended ? [] : runs.filter((run) => run.kind !== 'deployment' &&
    (task ? task.id === run.taskId && task.planVersion === run.planVersion : run.taskId === undefined))
  const observedStages = new Set<RealDeploymentStep>()
  if (preview || selected || task?.plan || (!task && operations?.scripts?.length)) observedStages.add('plan')
  const steps = realStages.map(([id, name]): Phase & { id: RealDeploymentStep } => {
    const taskStep = task?.steps?.[id]
    const reported = task ? taskStep : phases.find((phase) => phase.id === id)
    const passing = reported?.status === 'success' || reported?.status === 'skipped'
    const invalidatedAt = taskStep?.invalidatedAt ? Date.parse(taskStep.invalidatedAt) : NaN
    const matchingRuns = eligibleRuns.filter((run) => scriptStage(run) === id &&
      (!Number.isFinite(invalidatedAt) || new Date(run.startedAt).getTime() > invalidatedAt))
    const latest = matchingRuns.filter((run, index) => matchingRuns.findIndex((entry) => entry.target === run.target && entry.path === run.path) === index)
    const run = latest.find(({ status }) => status === 'connecting' || status === 'running')
      ?? latest.find(({ status }) => status !== 'succeeded') ?? latest[0]
    const live = run && (!reported || reported.status === 'running' || reported.status === 'pending') ? scriptProgress(run, labelMachine) : undefined
    if (live) observedStages.add(id)
    const detail = !task && id === 'inspect' && registeredCount ? `已登记 ${registeredCount} 台，环境待核对`
      : id === 'plan' && preview ? '已同步方案预览，待确认镜像、权重、节点及执行顺序'
        : id === 'prepare' ? '检查或获取各节点所需的镜像和权重'
        : !task && id === 'plan' && operations?.scripts?.length ? '部署脚本已同步，待审阅'
        : !task && id === 'plan' && selected ? '已选官方章节，尚未生成任务方案' : undefined
    const delivery = !ended && id === 'distribute' && !passing
      ? (task ? planDeliveryProgress && deliveryStages[planDeliveryProgress] : sessionDistribution(operations)) : undefined
    const observedInspection = id === 'inspect' && (!reported || reported.status === 'pending' || reported.status === 'running') && inspected
    const probeActivity = operations?.prepareProbeActivity
    const prepare = id === 'prepare' && task && !ended && probeActivity && (!live || live.status === 'pending')
      && (!reported || reported.status === 'pending' || (reported.status === 'running' && probeActivity !== 'checked'))
      ? preparationProbe[probeActivity] : undefined
    if (prepare) observedStages.add('prepare')
    return { status: 'pending', detail, ...reported, ...observedInspection, ...delivery, ...live, ...prepare, id, name }
  })
  // Later observed work advances the focus without marking earlier stages as complete.
  const lastSuccess = steps.map(({ status }) => status).lastIndexOf('success')
  const unresolved = steps.slice(lastSuccess + 1).filter(({ status }) => status !== 'skipped')
  const observed = unresolved.filter(({ id, status }) => status !== 'pending' || observedStages.has(id)).at(-1)
  const current = ended ? [] : observed ? [observed] : unresolved.slice(0, 1)
  return { steps, current, ended }
}
