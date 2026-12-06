import { ListChecks } from 'lucide-react'
import { Meter, StatusIcon, statusText } from './ui'
import { deploymentStages, type PlanDeliveryProgress } from './deployment-stages'
import type { RealDeploymentTask } from './real-deployment-summary'
import type { SessionOperationsData } from './SessionOperations'
import type { DeploymentRun } from './use-deployment-runs'
import type { MachineLabel } from './machine-name.js'

export function DeploymentProgress({ task, single, runs, operations, planDeliveryProgress, selected, preview, labelMachine }: {
  task?: RealDeploymentTask; single?: DeploymentRun; runs?: DeploymentRun[]; operations?: SessionOperationsData
  planDeliveryProgress?: PlanDeliveryProgress; selected?: boolean; preview?: boolean
  labelMachine: MachineLabel
}) {
  const { steps, current, ended } = deploymentStages({
    task, single, runs, operations, planDeliveryProgress, selected, preview, labelMachine, registeredCount: operations?.machines?.length,
  })
  const completed = steps.filter(({ status }) => status === 'success').length
  const skipped = steps.filter(({ status }) => status === 'skipped').length
  const settled = completed + skipped
  const tracked = Boolean(task || single?.deploymentStage)

  return <section className="surface progress-card" aria-labelledby="progress-title">
    <header className="card-header">
      <div className="card-title"><ListChecks size={18} aria-hidden="true" /><h3 id="progress-title">部署进度</h3></div>
      {tracked && <span className="completion">任务 <b>{settled}</b> / {steps.length} 阶段已处理{skipped ? `（跳过 ${skipped}）` : ''}</span>}
    </header>
    <div className="progress-content">
      {tracked && <Meter value={100 * settled / steps.length} label="任务进度" />}
      <p className="run-notice" role="status">{ended ? '任务已结束，以下为任务记录。'
        : current.length ? `${current.some((step) => step.status === 'running' || step.status === 'approval') ? '当前阶段' : '当前关注阶段'}：${current.map((step) => step.name).join('、')}`
        : '已记录各阶段的处理结果。'}</p>
      {ended && task?.outcomeEvidence && <p className="run-notice">任务结果：{task.outcomeEvidence}</p>}
      <ol className="phase-list">
        {steps.map(({ id, name, status, detail }, index) => <li key={id} aria-current={current.some((step) => step.id === id) ? 'step' : undefined} className={`phase phase-${status}`}>
          <StatusIcon status={status} />
          <span>{index + 1}. {name}
            <small title={detail ?? statusText[status]}>
              {detail ?? statusText[status]}
            </small>
          </span>
        </li>)}
      </ol>
    </div>
  </section>
}
