import { ArrowRight, ArrowUpRight, Layers3 } from 'lucide-react'
import type { Destination, Snapshot } from './model'
import { Badge } from './ui'
import { DeploymentProgress } from './DeploymentProgress'
import type { SessionOperationsData } from './SessionOperations'
import { Topology } from './Topology'
import { realTerminalStatus, type RealDeploymentTask } from './real-deployment-summary'
import { Redeployment } from './Redeployment'
import { orderedRuns, runDuration, runLogDestination, runLoadMessage, RunStatusBadge } from './DeploymentRuns'
import type { DeploymentRuns } from './use-deployment-runs'
import type { MachineLabel } from './machine-name.js'

function probeStatus(operations?: SessionOperationsData) {
  if (operations?.probeActivity === 'running') return ['running', '正在探测'] as const
  if (operations?.probeActivity === 'failed') return ['failed', '探测调用失败'] as const
  if (operations?.probeActivity === 'interrupted') return ['warning', '探测未完成'] as const
  const machines = operations?.probe
  if (!machines?.length) return ['pending', operations?.probeActivity === 'checked' ? 'SSH 检查已返回 · 待同步结果' : '待探测'] as const
  if (machines.every(({ reachable }) => !reachable)) return ['failed', `最近一批 · ${machines.length} 台未取得远程结果`] as const
  const followUp = machines.filter((machine) => !machine.reachable || machine.checks?.some(({ exitCode }) => exitCode !== 0)
    || machine.docker === 'unavailable' || machine.docker === 'unknown' || machine.npuCount === 0
    || Object.values(machine.deployment ?? {}).some(({ status }) => status === 'unknown')).length
  if (followUp) return ['warning', `最近一批 · ${followUp}/${machines.length} 台需核对`] as const
  return ['success', `最近一批 · 已采集 ${machines.length} 台`] as const
}

export function Overview({ snapshot, hasOfficialSelection, navigate, operations, realTask, sessionId, onRedeployment, hasPlanPreview, runMonitor, labelMachine, active }: {
  snapshot: Snapshot
  hasOfficialSelection: boolean
  navigate: (destination: Destination) => void
  operations?: SessionOperationsData
  realTask?: RealDeploymentTask
  sessionId?: string
  onRedeployment: (task: RealDeploymentTask) => void
  hasPlanPreview: boolean
  runMonitor: DeploymentRuns
  labelMachine: MachineLabel
  active: boolean
}) {
  const { plan, runtime } = snapshot
  const recentRun = orderedRuns(realTask?.sourceTaskId ? runMonitor.runs.filter(({ taskId, planVersion }) =>
    taskId === realTask.id && planVersion === realTask.planVersion) : runMonitor.runs)[0]
  const singleDeployment = operations?.singleDeployment
  const recordedRun = singleDeployment?.run
  const liveRun = recordedRun && runMonitor.runs.find(({ id }) => id === recordedRun.id)
  const single = recordedRun?.finishedAt && !liveRun?.finishedAt ? recordedRun : liveRun ?? recordedRun
  const scripts = operations?.scripts ?? []
  const singlePreview = scripts.find(({ singleNode }) => singleNode?.previewId === singleDeployment?.id)?.singleNode
  const scriptId = singlePreview && `single:${singlePreview.previewId}`
  const scriptCount = scripts.length + plan.scripts.length
  const targets = operations?.machines?.map(({ target }) => target) ?? []
  const targetLabel = targets.length > 1 ? `${targets.length} 台` : targets[0] && labelMachine(targets[0])
  const model = single?.model || plan.model || single?.path || '暂无部署任务'
  const stats = [
    { label: '部署方式', value: singleDeployment ? '单机部署' : [plan.mode, plan.connector].filter(Boolean).join(' + ') },
    { label: '目标机器', value: targetLabel },
    { label: '部署耗时', value: single ? runDuration(single, runMonitor.sampledAt ?? Date.parse(singleDeployment?.sampledAt ?? String(single.startedAt))) : runtime.elapsed || '未开始', mono: true },
    { label: '任务 ID', value: realTask?.id || single?.id || plan.id || '待创建', mono: true },
  ]
  const [inspectionStatus, inspectionLabel] = probeStatus(operations)
  const tutorial = operations?.tutorial
  const tutorialUrl = tutorial?.url && /^https?:\/\//i.test(tutorial.url) ? tutorial.url : undefined
  const monitorNotice = runMonitor.state === 'loading' || runMonitor.state === 'error' ? runLoadMessage(runMonitor) : undefined

  return <div className="overview tab-content">
    <section className="deployment-summary surface" aria-label="当前部署任务">
      <div className="summary-heading">
        <span className="summary-icon"><Layers3 size={24} strokeWidth={1.8} /></span>
        <h2 title={model}>{model}</h2>
        {single ? <RunStatusBadge run={single} /> : <Badge status={runtime.status}>{runtime.statusLabel}</Badge>}
      </div>
      <dl className="summary-stats">
        {stats.map(({ label, value, mono }) => <div key={label}>
          <dt>{label}</dt><dd className={mono ? 'mono' : undefined} title={value || undefined}>{value || '—'}</dd>
        </div>)}
      </dl>
    </section>

    {sessionId && realTask?.plan && !single && (realTask.sourceTaskId || realTerminalStatus.has(realTask.status)) &&
      <Redeployment key={`${sessionId}:${realTask.id}`} task={realTask} sessionId={sessionId} active={active} onTask={onRedeployment} />}

    <DeploymentProgress task={realTask} single={single} runs={runMonitor.runs} operations={operations} planDeliveryProgress={operations?.planDeliveryProgress}
      notice={monitorNotice} noticeError={runMonitor.state === 'error'}
      selected={hasOfficialSelection} preview={hasPlanPreview} labelMachine={labelMachine} />

    <section className="surface" aria-labelledby="deployment-inputs-title">
      <header className="card-header"><h3 id="deployment-inputs-title">部署准备</h3></header>
      <dl className="deployment-intake">
        <div>
          <dt>部署教程</dt>
          <dd>{tutorialUrl && tutorial ? <a className="text-button" href={tutorialUrl} target="_blank" rel="noreferrer" title={tutorial.title}>
            <span className="overview-value">{tutorial.title}</span><ArrowUpRight size={13} />
          </a> : <span className="overview-value" title={tutorial?.title}>{tutorial?.title ?? '—'}</span>}</dd>
        </div>
        <div>
          <dt>机器探测</dt>
          <dd><Badge status={inspectionStatus}><span className="overview-value" title={operations?.probeError ?? inspectionLabel}>{inspectionLabel}</span></Badge></dd>
        </div>
        <div>
          <dt>部署脚本</dt>
          <dd>{scriptCount ? `${scriptCount} 个文件可审阅` : <span className="muted">待生成</span>}</dd>
        </div>
      </dl>
      <div className="overview-links">
        <button className="text-button" disabled={!targets.length} onClick={() => navigate({ tab: 'machines' })}>查看机器 <ArrowRight size={13} /></button>
        <button className="text-button" disabled={!scriptCount} onClick={() => navigate({ tab: 'scripts', scriptId })}>审阅脚本 <ArrowRight size={13} /></button>
        <button className="text-button" disabled={!recentRun}
          onClick={() => recentRun && navigate(runLogDestination(recentRun))}>查看执行日志 <ArrowRight size={13} /></button>
      </div>
    </section>

    {active && <Topology key={JSON.stringify([plan.id, plan.version, plan.components.map(({ id, role }) => [id, role]), plan.connections.map(({ source, target }) => [source, target])])} plan={plan} navigate={navigate}
      preview={hasPlanPreview} labelMachine={labelMachine} />}
  </div>
}
