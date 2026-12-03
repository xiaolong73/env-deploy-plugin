import { ListChecks } from 'lucide-react'
import type { Phase } from './model'
import { DistributionFiles, type SessionOperationsData } from './SessionOperations'
import { Badge, Meter, StatusIcon, statusText } from './ui'

function distributionStatus(delivery: NonNullable<SessionOperationsData['delivery']>, progress: SessionOperationsData['progress']) {
  if (delivery.status === 'verified') return { status: 'success', detail: '校验通过' } as const
  if (delivery.status === 'failed') return { status: 'failed', detail: '交付失败' } as const
  if (progress === 'transferring') return { status: 'running', detail: '上传校验中' } as const
  if (progress === 'approving') return { status: 'approval', detail: '待审批' } as const
  if (progress === 'denied' || delivery.approval) return { status: 'cancelled', detail: '未批准' } as const
  return { status: 'pending', detail: '待分发' } as const
}

// Keep the same rows for an empty session, a rehearsal and a real file delivery.
const stages = [
  { id: 'inspect', name: '目标机器与环境', taskIds: ['inspect', 'environment'] },
  { id: 'plan', name: '部署方案', taskIds: ['save_plan', 'plan'] },
  { id: 'prepare', name: '资源准备', taskIds: ['prepare', 'resources'] },
  { id: 'deploy', name: '分发与启动', taskIds: ['deploy', 'execute'] },
  { id: 'verify', name: '推理验证', taskIds: ['verify'] },
]

function displayPhases(phases: Phase[], operations: SessionOperationsData): Phase[] {
  return stages.map(({ id, name, taskIds }) => {
    const task = phases.find((phase) => taskIds.includes(phase.id))
    if (task) return { ...task, id, name }
    const targetKnown = operations.machines?.length || operations.delivery
    const detail = id === 'inspect' && targetKnown ? '已指定目标，待探测' : '暂无记录'
    return { id, name, status: 'pending', detail }
  })
}

const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium', hour12: false })

function DistributionDetails({ delivery, progress }: {
  delivery?: SessionOperationsData['delivery']
  progress: SessionOperationsData['progress']
}) {
  const { status, destination, target, files = [], verifiedAt, deliveryId, error } = delivery ?? {}
  const distribution = delivery && distributionStatus(delivery, progress)
  const approved = status === 'verified' || status === 'failed' || progress === 'transferring'
  const approvalText = approved ? '已批准' : distribution?.status === 'cancelled' ? '未批准' : progress === 'approving' ? '等待审批' : '待发起'
  const transferText = status === 'verified' ? 'SHA-256 一致' : status === 'failed' ? '失败' : approved ? '进行中' : '待上传'

  return <>
    <dl className="detail-grid">
      <div><dt>Bash 语法检查</dt><dd>{delivery ? '已通过' : '—'}</dd></div>
      <div><dt>DSH 审批</dt><dd>{delivery ? approvalText : '—'}</dd></div>
      <div><dt>SFTP 上传与回读</dt><dd>{delivery ? transferText : '—'}</dd></div>
      <div><dt>SSH 目标</dt><dd className="mono">{target ?? '—'}</dd></div>
      <div><dt>交付目录</dt><dd className="mono">{destination ?? '—'}</dd></div>
      <div><dt>交付 ID</dt><dd className="mono">{deliveryId ?? '—'}</dd></div>
      <div><dt>校验时间</dt><dd>{verifiedAt ? <time dateTime={verifiedAt}>{timeFormat.format(new Date(verifiedAt))}</time> : '—'}</dd></div>
    </dl>
    {progress === 'approving' && <p className="delivery-note">请在当前对话的 DSH 审批卡片上确认。</p>}
    {error && <p className="delivery-error">{error}</p>}
    <DistributionFiles files={files} />
  </>
}

export function DeploymentProgress({ phases = [], operations = {} }: {
  phases?: Phase[]; operations?: SessionOperationsData
}) {
  const steps = displayPhases(phases, operations)
  const deliveryState = operations.delivery && distributionStatus(operations.delivery, operations.progress)
  const completed = steps.filter(({ status }) => status === 'success').length

  return <section className="surface progress-card" aria-labelledby="progress-title">
    <header className="card-header">
      <div className="card-title"><ListChecks size={18} aria-hidden="true" /><h3 id="progress-title">部署进度</h3></div>
      <span className="completion"><b>{completed}</b> / {steps.length} 阶段完成</span>
    </header>
    <div className="progress-content">
      <Meter value={steps.length ? 100 * completed / steps.length : null} label="部署进度" />
      <ol className="phase-list">
        {steps.map(({ id, name, status, detail }) => <li key={id} className={`phase phase-${status}`}>
          <StatusIcon status={status} />
          <span>{name}
            <small title={detail ?? statusText[status]}>
              {detail ?? statusText[status]}
            </small>
          </span>
        </li>)}
      </ol>
      <details className="deployment-stage-detail">
        <summary><strong>真实脚本交付</strong>
          <Badge status={deliveryState?.status ?? 'pending'}>{deliveryState?.detail ?? '暂无记录'}</Badge>
        </summary>
        <DistributionDetails delivery={operations.delivery} progress={operations.progress} />
      </details>
    </div>
  </section>
}
