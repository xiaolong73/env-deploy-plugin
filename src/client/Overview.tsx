import { ArrowDownRight, ArrowRight, ArrowUpRight, Box, CheckCircle2, ChevronDown, ClipboardCheck, Clock3, FileCode2, HardDrive, Layers3, ListChecks, Sparkles, TriangleAlert } from 'lucide-react'
import type { AgentRequest, Destination, Snapshot } from './model'
import { Badge, deploymentApprovalCopy, Disclosure, Meter, StatusIcon, statusText } from './ui'
import { Topology } from './Topology'

export function Overview({ snapshot, navigate, askAgent, confirm }: {
  snapshot: Snapshot
  navigate: (destination: Destination) => void
  askAgent: (request: AgentRequest) => void
  confirm?: () => void
}) {
  const { plan, runtime } = snapshot
  const skillMode = snapshot.mode === 'skill-mock'
  const completed = runtime.phases.filter((phase) => phase.status === 'success').length
  const stats = [
    ['推理框架', plan.framework],
    ['部署方式', [plan.mode, plan.connector].filter(Boolean).join(' + ')],
    ['部署耗时', runtime.elapsed],
    ['任务 ID', plan.id],
  ]
  const artifactIcons = { weights: HardDrive, image: Box, scripts: FileCode2 }
  const approval = runtime.approval ? deploymentApprovalCopy[runtime.approval] : {
    title: '部署方案待确认',
    detail: '请审阅拓扑中的目标机器、NPU 分配以及部署脚本。',
    action: '确认演示方案',
  }

  return <div className="overview tab-content">
    <section className="deployment-summary surface" aria-label="当前部署任务">
      <div className="summary-heading">
        <span className="summary-icon"><Layers3 size={24} strokeWidth={1.8} /></span>
        <div><p className="eyebrow">当前部署</p><h2>{plan.model}</h2></div>
        <Badge status={runtime.status}>{runtime.statusLabel}</Badge>
      </div>
      <dl className="summary-stats">
        {stats.map(([label, value], index) => <div key={label}>
          <dt>{index === 2 && <Clock3 size={12} />}{label}</dt><dd className={index > 1 ? 'mono' : undefined}>{value}</dd>
        </div>)}
      </dl>
    </section>

    {runtime.status === 'approval' && <div className="review-banner surface">
      <div><strong>{approval.title}</strong><p>{skillMode ? '请在当前对话中完成本阶段确认。' : approval.detail}</p></div>
      <div className="review-actions">
        <button className="secondary-button" onClick={() => navigate({ tab: 'scripts' })}>审阅脚本 <ArrowRight size={14} /></button>
        {runtime.approval === 'prepare' && <button className="secondary-button" onClick={() => navigate({ tab: 'overview', section: 'plan-references' })}>{skillMode ? '官方文档' : '社区资料'}</button>}
        {confirm && <button className="primary-button" onClick={confirm}>{approval.action}</button>}
      </div>
    </div>}

    {runtime.status === 'success' && (skillMode || runtime.statusLabel === '部署成功') && <div className="success-banner surface">
      <CheckCircle2 size={19} />
      <div><strong>模拟推理验证通过</strong><p>{runtime.verification}</p></div>
      <button className="secondary-button" onClick={() => navigate({ tab: 'logs', filter: { source: '服务验证' } })}>查看验证日志 <ArrowRight size={14} /></button>
    </div>}

    {snapshot.review && <section className="surface" aria-labelledby="deployment-review-title">
      <header className="card-header">
        <div className="card-title"><ClipboardCheck size={18} aria-hidden="true" /><h3 id="deployment-review-title">部署预检</h3></div>
      </header>
      <div className="deployment-review-items">
        {snapshot.review.map(({ id, title, status, statusLabel, details, note }) => <details key={id}>
          <summary><strong>{title}</strong><Badge status={status}>{statusLabel}</Badge><ChevronDown size={15} aria-hidden="true" /></summary>
          <div className="deployment-review-detail">
            <ul>{details.map((line, index) => <li key={index}>{line}</li>)}</ul>
            {note && <p>{note}</p>}
          </div>
        </details>)}
      </div>
    </section>}

    <section className="surface progress-card" aria-labelledby="progress-title">
      <header className="card-header">
        <div className="card-title"><ListChecks size={18} /><h3 id="progress-title">部署进度</h3></div>
        <span className="completion"><b>{completed}</b> / {runtime.phases.length} 阶段完成</span>
      </header>
      <div className="progress-content">
        <Meter value={runtime.phases.length ? 100 * completed / runtime.phases.length : null} />
        <ol className="phase-list">
          {runtime.phases.map((phase) => <li key={phase.id} className={`phase phase-${phase.status}`}>
            <StatusIcon status={phase.status} />
            <span>{phase.name}
              <small>{phase.status === 'success' && phase.detail ? phase.detail : statusText[phase.status]}</small>
              {(phase.status === 'running' || phase.status === 'approval') && phase.detail && <small>{phase.detail}</small>}
            </span>
          </li>)}
        </ol>
      </div>
    </section>

    <Topology plan={plan} runtime={runtime} navigate={navigate} />

    <div className="overview-aside">
      {runtime.incidents.map((incident) => {
        const component = plan.components.find((item) => item.id === incident.componentId)
        return <section className="surface incident-card" key={`${incident.componentId}-${incident.kind}`} aria-label="异常摘要">
          <header className="incident-header"><TriangleAlert size={17} /><h3>异常摘要</h3><span>{component?.name ?? incident.componentId} · {incident.machineId}</span></header>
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
        </section>
      })}

      <section className="surface" aria-labelledby="resources-title">
        <header className="card-header">
          <div className="card-title"><Box size={17} /><h3 id="resources-title">资源准备</h3></div>
        </header>
        <div className="artifact-list">
          {runtime.artifacts.map((artifact) => {
            const Icon = artifactIcons[artifact.id as keyof typeof artifactIcons] ?? Box
            return <details key={artifact.id} className="artifact">
              <summary><Icon size={15} /><span>{artifact.name}</span>
                <Badge status={artifact.status}>{artifact.status === 'success' ? '已就绪' : artifact.id === 'scripts' && artifact.status === 'running' ? '分发中' : undefined}</Badge>
                <ArrowDownRight className="artifact-arrow" size={13} />
              </summary>
              <div className="artifact-detail"><p>{artifact.detail}</p>{artifact.progress != null && <Meter value={artifact.progress} color="blue" />}</div>
            </details>
          })}
        </div>
      </section>
    </div>
    <div className="overview-details">
      <Disclosure title="完整部署参数" id="plan-parameters" meta={plan.version}>
        <dl className="detail-grid">
          <div><dt>模型版本</dt><dd>{plan.revision}</dd></div>
          {Object.entries(plan.parameters).map(([label, value]) => <div key={label}><dt>{label}</dt><dd className="mono">{value}</dd></div>)}
          <div><dt>目标机器</dt><dd className="mono">{plan.machines.map((machine) => machine.hostname).join('、')}</dd></div>
        </dl>
      </Disclosure>
      <Disclosure title="参考文档与社区资料" id="plan-references" meta={`${plan.sources.length} 项`}>
        {plan.sources.map((source) => <a className="reference" href={source.url} target="_blank" rel="noreferrer" key={source.url}>
          <span>{source.name}<small>{source.section}</small></span><ArrowUpRight size={15} />
        </a>)}
      </Disclosure>
      <Disclosure title="历史执行事件">
        {snapshot.history.length ? <ul className="events-list">{snapshot.history.map((log) => <li key={log.id}><span className="mono">{log.time}</span>{log.message}</li>)}</ul> : <p className="muted">暂时没有执行事件</p>}
      </Disclosure>
      <Disclosure title="服务验证结果">
        <p className="verification"><CheckCircle2 size={16} />{runtime.verification}</p>
      </Disclosure>
    </div>
  </div>
}
