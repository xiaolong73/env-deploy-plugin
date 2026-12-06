import type { ReactNode } from 'react'
import { ArrowRight, ArrowUpRight, Box, CheckCircle2, ChevronDown, ClipboardCheck, Clock3, Layers3, TriangleAlert } from 'lucide-react'
import type { Destination, Snapshot } from './model'
import { Badge, Disclosure } from './ui'
import { DeploymentProgress } from './DeploymentProgress'
import { PlanDistribution, type SessionOperationsData } from './SessionOperations'
import { Topology } from './Topology'
import { realDeploymentApproval, realDeploymentHistory, realDeploymentReview, type DeploymentPlanPreview, type RealDeploymentTask } from './real-deployment-summary'
import { isActiveRun, orderedRuns, runLogDestination, RunList, RunLoadStatus, RunStatusBadge } from './DeploymentRuns'
import type { DeploymentRuns } from './use-deployment-runs'
import type { MachineLabel } from './machine-name.js'

const reviewRows = [
  { id: 'hardware', title: '硬件与并行度' },
  { id: 'artifacts', title: '镜像与权重' },
  { id: 'network', title: '网卡与节点互联' },
  { id: 'acceptance', title: '启动与验收' },
]

function probeStatus(operations?: SessionOperationsData) {
  if (operations?.probeActivity === 'running') return ['running', '正在探测'] as const
  if (operations?.probeActivity === 'failed') return ['failed', '探测调用失败'] as const
  if (operations?.probeActivity === 'interrupted') return ['warning', '探测未完成'] as const
  const machines = operations?.probe
  if (!machines?.length) return ['pending', '待探测'] as const
  if (machines.every(({ reachable }) => !reachable)) return ['failed', `最近一批 · ${machines.length} 台未取得远程结果`] as const
  const followUp = machines.filter((machine) => !machine.reachable || machine.checks?.some(({ exitCode }) => exitCode !== 0)
    || machine.docker === 'unavailable' || machine.docker === 'unknown' || machine.npuCount === 0
    || Object.values(machine.deployment ?? {}).some(({ status }) => status === 'unknown')).length
  if (followUp) return ['warning', `最近一批 · ${followUp}/${machines.length} 台需核对`] as const
  return ['success', `最近一批 · 已采集 ${machines.length} 台`] as const
}

export function Overview({ snapshot, selectedPlan, navigate, operations, realTask, previewPlan, runMonitor, labelMachine }: {
  selectedPlan?: ReactNode
  snapshot: Snapshot
  navigate: (destination: Destination) => void
  operations?: SessionOperationsData
  realTask?: RealDeploymentTask
  previewPlan?: DeploymentPlanPreview
  runMonitor: DeploymentRuns
  labelMachine: MachineLabel
}) {
  const { plan, runtime } = snapshot
  const stats = [
    ['推理框架', plan.framework || (plan.model ? '待选官方方案' : '')],
    ['部署方式', [plan.mode, plan.connector].filter(Boolean).join(' + ') || (plan.model ? (selectedPlan ? '待保存拓扑' : '待选官方方案') : '')],
    ['部署耗时', runtime.elapsed || (plan.model ? (plan.id ? '未开始' : '未创建部署任务') : '')],
    ['任务 ID', plan.id || (plan.model ? '未创建部署任务' : '')],
  ]
  const taskApproval = realDeploymentApproval(realTask, Boolean(realTask && operations?.planApprovalActive))
  const planDetails = realTask?.plan ?? previewPlan
  const reviewItems = realDeploymentReview(planDetails, operations?.machines, operations?.probe)
  const history = realDeploymentHistory(realTask)
  const failedSteps = Object.entries(realTask?.steps ?? {}).filter(([, step]) => step.status === 'failed' || step.status === 'warning')
  const targetNames = plan.machines.length ? plan.machines.map(({ id }) => labelMachine(id))
    : (operations?.machines ?? []).map(({ target }) => labelMachine(target))

  const singlePreview = operations?.scripts?.find(({ singleNode }) => singleNode)?.singleNode
  const reviewScript = () => navigate({ tab: 'scripts', scriptId: singlePreview ? `single:${singlePreview.previewId}` : undefined })
  const [inspectionStatus, inspectionLabel] = probeStatus(operations)
  const tutorial = operations?.tutorial
  const tutorialUrl = tutorial?.url && /^https?:\/\//i.test(tutorial.url) ? tutorial.url : undefined
  const scriptCount = operations?.scripts?.length ?? 0

  // Single-node jobs are already approved before the monitor receives a view. Do not
  // render unrelated task/preview state as the confirmation or outcome for this run.
  const single = runMonitor.runs.find((run) => run.kind === 'deployment')
  if (single) {
    const events = runMonitor.logs.filter((log) => log.componentId === single.id && log.machineId === single.target)
    const latest = single.lastLog?.message ?? events[events.length - 1]?.message
    const needsReview = !isActiveRun(single) && single.status !== 'succeeded'
    return <div className="overview tab-content">
      <section className="deployment-summary surface" aria-label="当前部署任务">
        <div className="summary-heading"><div><p className="eyebrow">单机部署 · 方案已确认</p><h2>{single.path}</h2></div><RunStatusBadge run={single} /></div>
        <dl className="summary-stats"><div><dt>目标机器</dt><dd>{labelMachine(single.target)}</dd></div><div><dt>任务 ID</dt><dd className="mono">{single.id}</dd></div></dl>
        {singlePreview && <button className="secondary-button" onClick={reviewScript}>审阅最新脚本 <ArrowRight size={14} /></button>}
      </section>
      <RunLoadStatus view={runMonitor} />
      <DeploymentProgress single={single} labelMachine={labelMachine} />
      <Disclosure title="阶段记录" id="deployment-run-events">
        <div className="progress-content"><p role="status">{latest ?? '正在等待阶段记录…'}</p>
          <ol className="events-list">{events.map((log) => <li key={log.id}><time dateTime={log.time}>{new Date(log.time).toLocaleTimeString('zh-CN', { hour12: false })}</time>{' '}{log.message}</li>)}</ol>
        </div>
      </Disclosure>
      <section className="surface" aria-label="部署结果"><header className="card-header"><h3>{needsReview ? '异常与排查' : '推理验证'}</h3></header>
        <div className="progress-content"><p>{needsReview ? (latest ?? '暂无可用于判断原因的阶段证据。') : single.status === 'succeeded' ? latest : '以实际推理验证完成为准。'}</p>
          <button type="button" className="text-button" onClick={() => navigate(runLogDestination(single))}>{needsReview ? '查看阶段日志并分析' : '查看阶段日志'} <ArrowRight size={13} /></button>
        </div>
      </section>
    </div>
  }

  return <div className="overview tab-content">
    <section className="deployment-summary surface" aria-label="当前部署任务">
      <div className="summary-heading">
        <span className="summary-icon"><Layers3 size={24} strokeWidth={1.8} /></span>
        <div><p className="eyebrow">当前会话</p><h2>{plan.model || '暂无部署任务'}</h2></div>
        <Badge status={runtime.status}>{runtime.statusLabel}</Badge>
      </div>
      <dl className="summary-stats">
        {stats.map(([label, value], index) => <div key={label}>
          <dt>{index === 2 && <Clock3 size={12} />}{label}</dt><dd className={index > 1 ? 'mono' : undefined}>{value || '—'}</dd>
        </div>)}
      </dl>
    </section>

    <section className="surface" aria-labelledby="deployment-inputs-title">
      <header className="card-header"><h3 id="deployment-inputs-title">部署准备</h3></header>
      <dl className="deployment-intake">
        <div>
          <dt>部署教程</dt>
          <dd>{tutorial ? (tutorialUrl ? <a className="text-button" href={tutorialUrl} target="_blank" rel="noreferrer">{tutorial.title} <ArrowUpRight size={13} /></a>
            : tutorial.title) : selectedPlan ? <button className="text-button" onClick={() => navigate({ tab: 'overview', section: 'official-plan' })}>查看已选官方方案 <ArrowRight size={13} /></button>
            : <span className="muted">在对话中提供教程、附件或官方章节</span>}</dd>
        </div>
        <div>
          <dt>机器探测</dt>
          <dd><Badge status={inspectionStatus}>{inspectionLabel}</Badge>
            <button className="text-button" onClick={() => navigate({ tab: 'machines' })}>查看机器 <ArrowRight size={13} /></button></dd>
        </div>
        <div>
          <dt>部署脚本</dt>
          <dd>{scriptCount || plan.scripts.length ? <>
            <span>{scriptCount ? `会话中已同步 ${scriptCount} 个文件` : '方案已包含脚本'}</span>
            <button className="text-button" onClick={reviewScript}>审阅脚本 <ArrowRight size={13} /></button>
          </> : <span className="muted">待根据教程和机器检查结果编写</span>}</dd>
        </div>
      </dl>
    </section>

    <section className="surface" aria-label="部署确认">
      <header className="card-header"><h3>部署确认</h3>
        <Badge status={taskApproval.status}>{taskApproval.label}</Badge>
      </header>
      <div className="review-banner">
        <div>
          <strong>{previewPlan ? '方案预览' : plan.version ? `方案 ${plan.version} · ${taskApproval.label}` : '审批状态'}</strong>
          <p role="status">{previewPlan ? '已同步当前方案。实际部署前，请在对话中保存任务方案并完成审批。'
            : !realTask?.plan && selectedPlan ? '已选官方章节，尚未同步本次部署方案。' : taskApproval.detail}</p>
        </div>
        <div className="review-actions">
          <button className="secondary-button" disabled={!plan.sources.length && !selectedPlan}
            onClick={() => navigate({ tab: 'overview', section: plan.sources.length ? 'plan-references' : 'official-plan' })}>参考文档</button>
        </div>
      </div>
      {realTask?.plan?.distribution && <PlanDistribution targets={realTask.plan.distribution} labelMachine={labelMachine} />}
    </section>

    <DeploymentProgress task={realTask} runs={runMonitor.runs} operations={operations} planDeliveryProgress={operations?.planDeliveryProgress}
      selected={Boolean(selectedPlan)} preview={Boolean(previewPlan)} labelMachine={labelMachine} />
    <Topology key={`${plan.id}:${plan.version}`} plan={plan} navigate={navigate}
      savedPlan={Boolean(realTask?.plan)} preview={Boolean(previewPlan?.nodes.length)} registered={operations?.machines} labelMachine={labelMachine} />

    <Disclosure title="官方部署方案" id="official-plan" meta={selectedPlan ? '已选章节' : '待选择'}>
      {selectedPlan ?? <p className="muted">{plan.model && !plan.id && !tutorial ? '请在当前对话确认文档版本并选择官方章节。' : '暂无已选官方章节'}</p>}
    </Disclosure>

    <section className="surface" aria-labelledby="deployment-review-title">
      <header className="card-header">
        <div className="card-title"><ClipboardCheck size={18} aria-hidden="true" /><h3 id="deployment-review-title">部署预检</h3></div>
      </header>
      <div className="deployment-review-items">
        {reviewRows.map(({ id, title }) => {
          const review = reviewItems?.find((item) => item.id === id)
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
        {!failedSteps.length && realTask?.status !== 'failed' && <p className="slot-empty">暂无异常记录</p>}
        {realTask?.status === 'failed' && <p className="slot-empty">{realTask.outcomeEvidence || '部署任务失败'}</p>}
        {failedSteps.length > 0 && <ul className="events-list">{failedSteps.map(([id, step]) => (
          <li key={id}><Badge status={step.status} />{step.detail || '请查看部署进度'}</li>
        ))}</ul>}
      </section>

      <section className="surface" aria-labelledby="resources-title">
        <header className="card-header">
          <div className="card-title"><Box size={17} /><h3 id="resources-title">资源准备</h3></div>
        </header>
        <div className="artifact-list">
          <Badge status={realTask?.steps?.prepare?.status ?? 'pending'} />
          <p className="run-notice">{realTask?.steps?.prepare?.detail ?? '暂无任务级资源准备记录。独立脚本执行记录请到脚本页查看。'}</p>
          {(planDetails?.image || planDetails?.weights) && <dl className="detail-grid">
            {planDetails.weights && <div><dt>模型权重</dt><dd className="mono">{planDetails.weights}</dd></div>}
            {planDetails.image && <div><dt>容器镜像</dt><dd className="mono">{planDetails.image}</dd></div>}
          </dl>}
        </div>
      </section>
    </div>
    {runMonitor.state !== 'untracked' && <section className="surface" aria-label="最近脚本执行">
      <header className="card-header"><h3>最近脚本执行</h3>
        <button className="text-button" onClick={() => navigate({ tab: 'scripts' })}>全部执行记录 <ArrowRight size={13} /></button>
      </header>
      <div className="progress-content">
        <RunLoadStatus view={runMonitor} />
        <RunList runs={orderedRuns(runMonitor.runs).slice(0, 3)} sampledAt={runMonitor.sampledAt} navigate={navigate} labelMachine={labelMachine} />
        {runMonitor.state === 'ready' && !runMonitor.runs.length && <p className="run-notice">暂无脚本执行记录。</p>}
      </div>
    </section>}
    <div className="overview-details">
      <Disclosure title="完整部署参数" id="plan-parameters" meta={plan.version}>
        <dl className="detail-grid">
          {plan.revision && <div><dt>模型版本</dt><dd>{plan.revision}</dd></div>}
          {Object.entries(plan.parameters).map(([label, value]) => <div key={label}><dt>{label}</dt><dd className="mono">{value || '—'}</dd></div>)}
          <div><dt>目标机器</dt><dd className="mono">{targetNames.join('、') || '—'}</dd></div>
        </dl>
      </Disclosure>
      <Disclosure title="参考文档与社区资料" id="plan-references" meta={`${plan.sources.length} 项`}>
        {!plan.sources.length && <p className="muted">暂无参考文档</p>}
        {plan.sources.map((source) => <a className="reference" href={source.url} target="_blank" rel="noreferrer" key={source.url}>
          <span>{source.name}<small>{source.section}</small></span><ArrowUpRight size={15} />
        </a>)}
      </Disclosure>
      <Disclosure title="历史执行事件">
        {history.length ? <ul className="events-list">{history.map((log) => <li key={log.id}>
          <span className="mono">{new Date(log.time).toLocaleString('zh-CN', { hour12: false })}</span>{log.message}
        </li>)}</ul> : <p className="muted">暂时没有执行事件</p>}
      </Disclosure>
      <Disclosure title="服务验证结果">
        <p className="verification">{runtime.status === 'success' && <CheckCircle2 size={16} />}{runtime.verification}</p>
        <button className="text-button" onClick={() => navigate({ tab: 'logs', filter: { source: '服务验证' } })}>查看验证日志 <ArrowRight size={13} /></button>
      </Disclosure>
    </div>
  </div>
}
