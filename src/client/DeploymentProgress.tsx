import { ListChecks } from 'lucide-react'
import type { Phase } from './model'
import { Meter, StatusIcon, statusText } from './ui'
import { deploymentStages, type PlanDeliveryProgress } from './deployment-stages'
import type { RealDeploymentTask } from './real-deployment-summary'

export function DeploymentProgress({ phases, task, planDeliveryProgress, registeredCount, mock, selected, preview }: {
  phases: Phase[]; task?: RealDeploymentTask; planDeliveryProgress?: PlanDeliveryProgress; registeredCount: number; mock: boolean; selected: boolean; preview?: boolean
}) {
  const { steps, current, ended } = deploymentStages({ phases, task, planDeliveryProgress, registeredCount, selected, mock, preview })
  const completed = steps.filter(({ status }) => status === 'success').length
  const skipped = steps.filter(({ status }) => status === 'skipped').length
  const settled = completed + skipped
  const tracked = mock || Boolean(task)

  return <section className="surface progress-card" aria-labelledby="progress-title">
    <header className="card-header">
      <div className="card-title"><ListChecks size={18} aria-hidden="true" /><h3 id="progress-title">部署进度</h3></div>
      {tracked && <span className="completion">{mock ? '演练' : '任务'} <b>{settled}</b> / {steps.length} 阶段已处理{skipped ? `（跳过 ${skipped}）` : ''}</span>}
    </header>
    <div className="progress-content">
      {tracked && <Meter value={100 * settled / steps.length} label={mock ? '演练进度' : '任务进度'} />}
      <p className="run-notice">{ended ? '任务已结束，以下为任务记录。'
        : !tracked ? '尚未创建真实部署任务。'
        : current.length ? `${current.some((step) => step.status === 'running' || step.status === 'approval') ? '当前阶段' : '当前关注阶段'}：${current.map((step) => step.name).join('、')}`
        : '没有待处理阶段。'}</p>
      {ended && task?.outcomeEvidence && <p className="run-notice">任务结果：{task.outcomeEvidence}</p>}
      <ol className={`phase-list${mock ? '' : ' phase-list-real'}`}>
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
