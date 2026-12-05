import { Fragment, useEffect, useMemo, useRef, type ReactNode } from 'react'
import { Activity, Braces, LayoutGrid, ScrollText, Server } from 'lucide-react'
import type { AgentRequest, Destination, Snapshot, Tab } from './model'
import { Logs } from './Logs'
import { Monitoring } from './Monitoring'
import { Overview } from './Overview'
import { Scripts } from './Scripts'
import { emptySnapshot } from './model'
import { WorkbenchTabs } from './WorkbenchTabs'
import { Badge } from './ui'
import { BatchDistribution, DistributionFiles, Machines, sessionMachines, type SessionOperationsData } from './SessionOperations'
import { useDeploymentRuns } from './use-deployment-runs'
import type { DeploymentPlanPreview, RealDeploymentTask } from './real-deployment-summary'

export const tabs = [
  { id: 'overview', label: '总览', Icon: LayoutGrid },
  { id: 'machines', label: '机器', Icon: Server },
  { id: 'scripts', label: '脚本', Icon: Braces },
  { id: 'monitoring', label: '监控', Icon: Activity },
  { id: 'logs', label: '日志', Icon: ScrollText },
] as const

export function DeploymentPanel({ snapshot, selectedPlan, destination, navigationId, navigate, askAgent, confirm, source, operations, realTask, previewPlan }: {
  snapshot?: Snapshot
  selectedPlan?: ReactNode
  destination: Destination
  navigationId: number
  navigate: (destination: Destination) => void
  askAgent: (request: AgentRequest) => void
  confirm?: () => void
  source: string
  operations?: SessionOperationsData
  realTask?: RealDeploymentTask
  previewPlan?: DeploymentPlanPreview
}) {
  const scroll = useRef<HTMLDivElement>(null)
  const view = snapshot ?? emptySnapshot
  const runMonitor = useDeploymentRuns(operations?.runView)
  const mock = source !== '当前会话'
  const registered = useMemo(() => sessionMachines(operations?.machines, operations?.probe), [operations?.machines, operations?.probe])
  const viewOperations = operations && { ...operations, machines: registered.length ? registered : undefined }
  // 登记过的机器就是可见机器：没有方案时监控页也按它采样，有方案时用真实信息覆盖方案里的占位值。
  const machines = useMemo(() => {
    const inventory = registered.map((item) => ({
      id: item.id ?? item.target,
      hostname: item.hostname ?? item.target,
      ip: item.address ?? item.target,
      npuType: item.npuModel ?? '未知',
      npuCount: item.npuCount ?? 0,
      online: true,
      target: item.username && !item.target.includes('@') ? `${item.username}@${item.target}` : item.target,
    }))
    const represented = new Set<string>()
    const planned = (snapshot?.plan.machines ?? []).map((machine) => {
      const match = inventory.find((item) => item.target === machine.target
        || (!machine.target?.includes('@') && (item.target.split('@').at(-1) === machine.target
          || (machine.ip && item.ip === machine.ip) || item.hostname === machine.hostname)))
      if (!match) return machine
      represented.add(match.id)
      return {
        ...machine,
        hostname: match.hostname,
        ip: match.ip,
        npuType: match.npuType === '未知' ? machine.npuType : match.npuType,
        npuCount: match.npuCount || machine.npuCount,
        target: match.target,
      }
    })
    return [...planned, ...inventory.filter((item) => !represented.has(item.id) && !planned.some((machine) => machine.id === item.id))]
  }, [registered, snapshot?.plan.machines])
  const standalone = operations?.progress === 'approving' ? ['approval', '待审批'] as const
    : operations?.progress === 'transferring' ? ['running', '上传中'] as const
    : operations?.progress === 'denied' ? ['cancelled', '未批准'] as const : undefined
  const localScripts = operations?.scripts?.map(({ path, versions }) => ({
    id: `local:${path}`, name: path.split('/').at(-1) ?? path, localPath: path, machineIds: [],
    versions,
  })) ?? []
  useEffect(() => {
    const element = scroll.current
    if (!element) return
    const section = destination.tab === 'overview' && destination.section
      ? element.querySelector<HTMLElement>(`#${CSS.escape(destination.section)}`)
      : null
    if (section) {
      if (section instanceof HTMLDetailsElement) section.open = true
      section.scrollIntoView({ block: 'start', behavior: 'smooth' })
    } else element.scrollTop = 0
  }, [destination, navigationId])

  return <main className="deployment-panel" aria-labelledby="deployment-workbench-link">
    <div className="panel-header">
      <WorkbenchTabs<Tab> label="部署工作台页面" idPrefix="tab" panelId="deployment-tab-panel"
        tabs={tabs} active={destination.tab} select={(tab) => navigate({ tab })} />
    </div>
    <div className="panel-scroll" ref={scroll} id="deployment-tab-panel" role="tabpanel" aria-labelledby={`tab-${destination.tab}`}>
      <div className="panel-container">
        <div hidden={destination.tab !== 'overview'}>
          <Overview snapshot={view} source={source} selectedPlan={selectedPlan}
            navigate={navigate} askAgent={askAgent} confirm={confirm} operations={viewOperations} mock={mock} realTask={realTask}
            previewPlan={previewPlan} runMonitor={runMonitor} />
        </div>
        <Fragment key={navigationId}>
          {destination.tab === 'machines' && <Machines operations={viewOperations} snapshot={snapshot} realPlan={Boolean(realTask?.plan)} preview={Boolean(previewPlan)} />}
          {destination.tab === 'scripts' && <div className="tab-content">
            <Scripts plan={view.plan} localScripts={localScripts} executions={view.runtime.scriptExecutions}
              initialScriptId={destination.scriptId} navigate={navigate} runMonitor={runMonitor} mock={mock} olderScripts={operations?.olderScripts} />
            {operations?.batchDelivery && <BatchDistribution batch={operations.batchDelivery} task={realTask} />}
            <section className="surface" aria-label="单机分发文件">
              <header className="card-header"><h3>单机分发文件</h3>{standalone && <Badge status={standalone[0]}>{standalone[1]}</Badge>}</header>
              {operations?.progress === 'approving' && <p className="slot-empty">请在当前 DSH 对话的审批卡片确认单机上传。</p>}
              {operations?.delivery ? <>
                <dl className="detail-grid">
                  <div><dt>上传目标</dt><dd className="mono">{operations.delivery.target}</dd></div>
                  <div><dt>{['uploaded', 'verified'].includes(operations.delivery.status) ? '上传目录' : '拟上传目录'}</dt>
                    <dd className="mono">{operations.delivery.destination}</dd></div>
                </dl>
                {operations.delivery.error && <p className="delivery-error">{operations.delivery.error}</p>}
                <DistributionFiles files={operations.delivery.files} />
              </> : <p className="slot-empty">暂无上传记录</p>}
            </section>
          </div>}
          {destination.tab === 'monitoring' && <Monitoring machines={machines} metrics={snapshot?.metrics ?? []} initialMachineId={destination.machineId} registered={registered} />}
          {destination.tab === 'logs' && <Logs key={operations?.runView}
            liveView={operations?.logView} snapshot={snapshot} runMonitor={runMonitor} initialMode={destination.logMode ?? (destination.filter ? 'service' : undefined)}
            initialFilter={destination.filter} askAgent={askAgent} />}
        </Fragment>
      </div>
    </div>
  </main>
}
