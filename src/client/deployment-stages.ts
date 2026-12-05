import type { Phase } from './model'
import type { RealDeploymentStep, RealDeploymentTask } from './real-deployment-summary'

const deliveryStages = {
  approving: { status: 'approval', detail: '脚本分发待审批，请在当前 DSH 对话的审批卡片确认。' },
  transferring: { status: 'running', detail: '当前方案的脚本正在分发。' },
  denied: { status: 'warning', detail: '本次分发未获批准。' },
} as const
export type PlanDeliveryProgress = keyof typeof deliveryStages

const realStages = [
  ['inspect', '目标机器与环境'], ['plan', '部署方案'], ['prepare', '资源准备'],
  ['distribute', '脚本分发'], ['start', '服务启动'], ['verify', '推理验证'],
] as const satisfies ReadonlyArray<readonly [RealDeploymentStep, string]>

const mockStages = [
  { id: 'inspect', name: '目标机器与环境', taskIds: ['inspect', 'environment'] },
  { id: 'plan', name: '部署方案', taskIds: ['save_plan', 'plan'] },
  { id: 'prepare', name: '资源准备', taskIds: ['prepare', 'resources'] },
  { id: 'deploy', name: '分发与启动', taskIds: ['deploy', 'execute'] },
  { id: 'verify', name: '推理验证', taskIds: ['verify'] },
]

export function deploymentStages({ phases = [], task, planDeliveryProgress, registeredCount = 0, selected = false, mock = false, preview = false }: {
  phases?: Phase[]; task?: RealDeploymentTask; planDeliveryProgress?: PlanDeliveryProgress; registeredCount?: number; selected?: boolean; mock?: boolean; preview?: boolean
}) {
  const ended = !mock && Boolean(task && ['succeeded', 'failed', 'cancelled'].includes(task.status))
  const steps = mock ? mockStages.map(({ id, name, taskIds }): Phase => ({
    status: 'pending', ...phases.find((phase) => taskIds.includes(phase.id)), id, name,
  })) : realStages.map(([id, name]): Phase => {
    const reported = task ? task.steps?.[id] : phases.find((phase) => phase.id === id)
    const detail = !task && id === 'inspect' && registeredCount ? `已登记 ${registeredCount} 台，环境待核对`
      : id === 'plan' && preview ? '方案预览已同步，待保存任务方案'
        : !task && id === 'plan' && selected ? '已选官方章节，尚未生成任务方案' : undefined
    const delivery = task && !ended && id === 'distribute' && planDeliveryProgress
      && reported?.status !== 'success' && reported?.status !== 'skipped' ? deliveryStages[planDeliveryProgress] : undefined
    return { status: 'pending', detail, ...reported, ...delivery, id, name }
  })
  const active = steps.filter(({ status }) => status === 'running' || status === 'approval')
  const current = ended ? [] : active.length ? active
    : !mock && task?.status === 'awaiting-approval' && task.approvalState !== 'approved' ? steps.filter(({ id }) => id === 'plan')
    : steps.filter(({ status }) => status !== 'success' && status !== 'skipped').slice(0, 1)
  return { steps, current, ended }
}
