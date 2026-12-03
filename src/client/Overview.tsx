import type { ReactNode } from 'react'
import { ArrowDownRight, ArrowRight, ArrowUpRight, Box, CheckCircle2, ChevronDown, ClipboardCheck, Clock3, FileCode2, HardDrive, Layers3, Sparkles, TriangleAlert } from 'lucide-react'
import type { AgentRequest, Destination, Snapshot } from './model'
import { Badge, deploymentApprovalCopy, Disclosure, Meter } from './ui'
import { DeploymentProgress } from './DeploymentProgress'
import type { SessionOperationsData } from './SessionOperations'
import { Topology } from './Topology'

const reviewRows = [
  { id: 'hardware', title: '硬件与并行度' },
  { id: 'artifacts', title: '镜像与权重' },
  { id: 'network', title: '网卡与节点互联' },
  { id: 'acceptance', title: '启动与验收' },
]

const artifactRows = [
  { id: 'weights', name: '模型权重', Icon: HardDrive },
  { id: 'image', name: '容器镜像', Icon: Box },
  { id: 'scripts', name: '脚本分发', Icon: FileCode2 },
]

export function Overview({ snapshot, source, selectedPlan, navigate, askAgent, confirm, operations }: {
  source: string
  selectedPlan?: ReactNode
  snapshot: Snapshot
  navigate: (destination: Destination) => void
  askAgent: (request: AgentRequest) => void
  confirm?: () => void
  operations?: SessionOperationsData
}) {
  const { plan, runtime } = snapshot
  const skillMode = snapshot.mode === 'skill-mock'
  const stats = [
    ['推理框架', plan.framework],
    ['部署方式', [plan.mode, plan.connector].filter(Boolean).join(' + ')],
    ['部署耗时', runtime.elapsed],
    ['任务 ID', plan.id],
  ]
  const awaitingApproval = runtime.status === 'approval'
  const approval = runtime.approval ? deploymentApprovalCopy[runtime.approval] : {
    title: '部署方案待确认',
    detail: '请审阅拓扑中的目标机器、NPU 分配以及部署脚本。',
    action: '确认演示方案',
  }

  return <div className="overview tab-content">
    <section className="deployment-summary surface" aria-label="当前部署任务">
      <div className="summary-heading">
        <span className="summary-icon"><Layers3 size={24} strokeWidth={1.8} /></span>
        <div><p className="eyebrow">{source}</p><h2>{plan.model || '暂无部署任务'}</h2></div>
        <Badge status={runtime.status}>{runtime.statusLabel}</Badge>
      </div>
      <dl className="summary-stats">
        {stats.map(([label, value], index) => <div key={label}>
          <dt>{index === 2 && <Clock3 size={12} />}{label}</dt><dd className={index > 1 ? 'mono' : undefined}>{value || '—'}</dd>
        </div>)}
      </dl>
    </section>

    <DeploymentProgress phases={runtime.phases} operations={operations} />
    <Topology plan={plan} runtime={runtime} navigate={navigate} />

    <Disclosure title="官方部署方案" id="official-plan" meta={selectedPlan ? '已选章节' : '待选择'}>
      {selectedPlan ?? <p className="muted">暂无已选官方章节</p>}
    </Disclosure>

    <section className="surface" aria-label="部署确认">
      <header className="card-header"><h3>部署确认</h3>
        <Badge status={awaitingApproval ? 'approval' : 'pending'}>{awaitingApproval ? '待确认' : '暂无待确认事项'}</Badge>
      </header>
      <div className="review-banner">
        <div>
          <strong>{awaitingApproval ? approval.title : '审批状态'}</strong>
          <p>{awaitingApproval ? (skillMode ? '请在当前对话中完成本阶段确认。' : approval.detail) : '当前没有待处理的审批。'}</p>
        </div>
        <div className="review-actions">
          <button className="secondary-button" disabled={!plan.scripts.length && !operations?.scripts?.length} onClick={() => navigate({ tab: 'scripts' })}>审阅脚本 <ArrowRight size={14} /></button>
          <button className="secondary-button" onClick={() => navigate({ tab: 'overview', section: 'plan-references' })}>参考文档</button>
          <button className="primary-button" disabled={!awaitingApproval || !confirm} onClick={confirm}>确认当前阶段</button>
        </div>
      </div>
    </section>
    <section className="surface" aria-labelledby="deployment-review-title">
      <header className="card-header">
        <div className="card-title"><ClipboardCheck size={18} aria-hidden="true" /><h3 id="deployment-review-title">部署预检</h3></div>
      </header>
      <div className="deployment-review-items">
        {reviewRows.map(({ id, title }) => {
          const review = snapshot.review?.find((item) => item.id === id)
          return <details key={id}>
            <summary><strong>{title}</strong><Badge status={review?.status ?? 'pending'}>{review?.statusLabel ?? '暂无记录'}</Badge><ChevronDown size={15} aria-hidden="true" /></summary>
            <div className="deployment-review-detail">
              {review?.details.length ? <ul>{review.details.map((line, index) => <li key={index}>{line}</li>)}</ul> : <p>暂无预检记录</p>}
              {review?.note && <p>{review.note}</p>}
            </div>
          </details>
        })}
      </div>
    </section>

    <div className="overview-aside">
      <section className="surface incident-card" aria-label="异常摘要">
        <header className="card-header"><div className="card-title"><TriangleAlert size={17} /><h3>异常摘要</h3></div></header>
        {!runtime.incidents.length && <p className="slot-empty">暂无异常记录</p>}
      {runtime.incidents.map((incident) => {
        const component = plan.components.find((item) => item.id === incident.componentId)
        return <article key={`${incident.componentId}-${incident.kind}`}>
          <header className="incident-header"><span>{component?.name ?? incident.componentId} · {incident.machineId}</span></header>
          <div className="incident-content">
            <strong>{incident.title}</strong><p>{incident.description}</p>
            <div className="incident-actions">
              <button className="text-button" onClick={() => navigate({ tab: 'logs', filter: { machineId: incident.machineId, componentId: incident.componentId } })}>查看日志 <ArrowRight size={13} /></button>
              <button className="text-button analyze-button" onClick={() => askAgent({
                text: `分析 ${component?.name ?? incident.componentId} 的异常：${incident.title}`,
                logs: snapshot.logs.filter((log) => incident.logIds.includes(log.id)),
              })}><Sparkles size={14} />交给 Agent 分析</button>
            </div>
          </div>
        </article>
      })}
      </section>

      <section className="surface" aria-labelledby="resources-title">
        <header className="card-header">
          <div className="card-title"><Box size={17} /><h3 id="resources-title">资源准备</h3></div>
        </header>
        <div className="artifact-list">
          {artifactRows.map(({ id, name, Icon }) => {
            const artifact = runtime.artifacts.find((item) => item.id === id)
            const status = artifact?.status ?? 'pending'
            return <details key={id} className="artifact">
              <summary><Icon size={15} /><span>{name}</span>
                <Badge status={status}>{!artifact ? '暂无记录' : status === 'success' ? '已就绪' : id === 'scripts' && status === 'running' ? '分发中' : undefined}</Badge>
                <ArrowDownRight className="artifact-arrow" size={13} />
              </summary>
              <div className="artifact-detail"><p>{artifact?.detail || '暂无资源记录'}</p><Meter value={artifact?.progress ?? null} color="blue" /></div>
            </details>
          })}
        </div>
      </section>
    </div>
    <div className="overview-details">
      <Disclosure title="完整部署参数" id="plan-parameters" meta={plan.version}>
        <dl className="detail-grid">
          <div><dt>模型版本</dt><dd>{plan.revision || '—'}</dd></div>
          {Object.entries(plan.parameters).map(([label, value]) => <div key={label}><dt>{label}</dt><dd className="mono">{value || '—'}</dd></div>)}
          <div><dt>目标机器</dt><dd className="mono">{plan.machines.map((machine) => machine.hostname).join('、') || '—'}</dd></div>
        </dl>
      </Disclosure>
      <Disclosure title="参考文档与社区资料" id="plan-references" meta={`${plan.sources.length} 项`}>
        {!plan.sources.length && <p className="muted">暂无参考文档</p>}
        {plan.sources.map((source) => <a className="reference" href={source.url} target="_blank" rel="noreferrer" key={source.url}>
          <span>{source.name}<small>{source.section}</small></span><ArrowUpRight size={15} />
        </a>)}
      </Disclosure>
      <Disclosure title="历史执行事件">
        {snapshot.history.length ? <ul className="events-list">{snapshot.history.map((log) => <li key={log.id}><span className="mono">{log.time}</span>{log.message}</li>)}</ul> : <p className="muted">暂时没有执行事件</p>}
      </Disclosure>
      <Disclosure title="服务验证结果">
        <p className="verification">{runtime.status === 'success' && <CheckCircle2 size={16} />}{runtime.verification}</p>
        <button className="text-button" onClick={() => navigate({ tab: 'logs', filter: { source: '服务验证' } })}>查看验证日志 <ArrowRight size={13} /></button>
      </Disclosure>
    </div>
  </div>
}
