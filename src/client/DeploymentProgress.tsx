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

function recordedPhases(operations: SessionOperationsData): Phase[] {
  const { delivery, progress } = operations
  return [
    { id: 'targets', name: '目标机器', status: 'success', detail: operations.machines?.length ? '已登记' : '已指定' },
    { id: 'plan', name: '方案确认', status: 'pending', detail: '暂无确认记录' },
    { id: 'resources', name: '资源准备', status: 'pending', detail: '暂无准备记录' },
    { id: 'scripts', name: '脚本生成与检查', status: delivery ? 'success' : 'pending', detail: delivery ? 'Bash 语法通过' : '待生成' },
    { id: 'distribution', name: '脚本分发', ...(delivery ? distributionStatus(delivery, progress) : { status: 'pending', detail: '待分发' }) },
    { id: 'start', name: '服务启动', status: 'pending', detail: '未执行' },
    { id: 'verify', name: '推理验证', status: 'pending', detail: '未执行' },
  ]
}

const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium', hour12: false })

function DistributionDetails({ delivery, progress, rehearsal }: {
  delivery: NonNullable<SessionOperationsData['delivery']>
  progress: SessionOperationsData['progress']
  rehearsal: boolean
}) {
  const { status, destination, target, files, verifiedAt, deliveryId, error } = delivery
  const distribution = distributionStatus(delivery, progress)
  const approved = status === 'verified' || status === 'failed' || progress === 'transferring'
  const approvalText = approved ? '已批准' : distribution.status === 'cancelled' ? '未批准' : progress === 'approving' ? '等待审批' : '待发起'
  const transferText = status === 'verified' ? 'SHA-256 一致' : status === 'failed' ? '失败' : approved ? '进行中' : '待上传'

  return <details className="deployment-stage-detail" open>
    <summary><strong>{rehearsal ? '本会话真实脚本分发' : '脚本分发详情'}</strong>
      {rehearsal && <span role="status"><Badge status={distribution.status}>{distribution.detail}</Badge></span>}
    </summary>
    <dl className="detail-grid">
      <div><dt>DSH 审批</dt><dd>{approvalText}</dd></div>
      <div><dt>SFTP 上传与回读</dt><dd>{transferText}</dd></div>
      <div><dt>SSH 目标</dt><dd className="mono">{target}</dd></div>
      <div><dt>{status === 'verified' ? '远端目录' : '计划交付目录'}</dt><dd className="mono">{destination}</dd></div>
      <div><dt>交付 ID</dt><dd className="mono">{deliveryId}</dd></div>
      {verifiedAt && <div><dt>校验时间</dt><dd><time dateTime={verifiedAt}>{timeFormat.format(new Date(verifiedAt))}</time></dd></div>}
    </dl>
    {progress === 'approving' && <p className="delivery-note">请在当前对话的 DSH 审批卡片上确认。</p>}
    {error && <p className="delivery-error">{error}</p>}
    <DistributionFiles files={files} />
  </details>
}

export function DeploymentProgress({ phases, operations }: { phases?: Phase[]; operations?: SessionOperationsData }) {
  const steps = phases ?? (operations && (operations.machines?.length || operations.delivery) ? recordedPhases(operations) : undefined)
  if (!steps) return null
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
            <small role={id === 'distribution' ? 'status' : undefined}>
              {!phases || status === 'success' ? detail ?? statusText[status] : statusText[status]}
            </small>
            {phases && (status === 'running' || status === 'approval') && detail && <small>{detail}</small>}
          </span>
        </li>)}
      </ol>
      {operations?.delivery && <DistributionDetails delivery={operations.delivery} progress={operations.progress} rehearsal={Boolean(phases)} />}
    </div>
  </section>
}
