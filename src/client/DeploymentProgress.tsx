import { ListChecks } from 'lucide-react'
import { Meter, StatusIcon, statusText } from './ui'
import { deploymentStages, type PlanDeliveryProgress } from './deployment-stages'
import type { RealDeploymentTask } from './real-deployment-summary'
import type { SessionOperationsData } from './SessionOperations'
import type { DeploymentRun } from './use-deployment-runs'
import type { MachineLabel } from './machine-name.js'

export function DeploymentProgress({ task, single, runs, operations, planDeliveryProgress, selected, preview, labelMachine, notice, noticeError }: {
  task?: RealDeploymentTask; single?: DeploymentRun; runs?: DeploymentRun[]; operations?: SessionOperationsData
  planDeliveryProgress?: PlanDeliveryProgress; selected?: boolean; preview?: boolean
  labelMachine: MachineLabel
  notice?: string
  noticeError?: boolean
}) {
  const { steps, current, ended } = deploymentStages({
    task, single, runs, operations, planDeliveryProgress, selected, preview, labelMachine, registeredCount: operations?.machines?.length,
  })
  const completed = steps.filter(({ status }) => status === 'success').length
  const skipped = steps.filter(({ status }) => status === 'skipped').length
  const settled = completed + skipped
  const tracked = Boolean(task || single?.deploymentStage)
  const outcome = single ? single.stageEvidence ?? single.lastLog?.message : task?.outcomeEvidence
  const stage = ended ? '任务已结束' : current.length
    ? `${current.some((step) => step.status === 'running' || step.status === 'approval') ? '当前阶段' : '当前关注阶段'}：${current.map((step) => step.id === 'distribute' ? '部署方案 · 脚本分发' : step.name).join('、')}`
    : '已记录各阶段的处理结果。'
  const detail = noticeError ? notice : (ended && outcome) || notice
  const distribution = steps.find(({ id }) => id === 'distribute')
  const visibleSteps = steps.filter(({ id }) => id !== 'distribute')
  const distributing = current.some(({ id }) => id === 'distribute')

  return <section className="surface progress-card" aria-labelledby="progress-title">
    <header className="card-header">
      <div className="card-title"><ListChecks size={18} aria-hidden="true" /><h3 id="progress-title">部署进度</h3></div>
      <span className="completion">{tracked && <>任务 <b>{settled}</b> / {steps.length} 项已处理{skipped ? `（跳过 ${skipped}）` : ''}</>}</span>
    </header>
    <div className="progress-content">
      <Meter value={tracked ? 100 * settled / steps.length : null} label="任务进度" />
      <div role="status" className="progress-status">
        <p className="overview-value" title={stage}>{stage}</p>
        <p className={noticeError ? 'overview-value run-notice-error' : 'overview-value'} title={detail}>{detail}</p>
      </div>
      <ol className="phase-list">
        {visibleSteps.map(({ id, name, status, detail }, index) => <li key={id} aria-current={current.some((step) => step.id === id) || (id === 'plan' && distributing) ? 'step' : undefined} className={`phase phase-${status}`}>
          <StatusIcon status={status} />
          <span>{index + 1}. {name}
            <small title={detail ?? statusText[status]}>
              {detail ?? statusText[status]}
            </small>
            {id === 'plan' && distribution && <small title={distribution.detail ?? statusText[distribution.status]}>
              {distribution.name} · {distribution.detail ?? statusText[distribution.status]}
            </small>}
          </span>
        </li>)}
      </ol>
    </div>
  </section>
}
