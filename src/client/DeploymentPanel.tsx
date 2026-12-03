import { Fragment, useEffect, useRef, type ReactNode } from 'react'
import { Activity, Braces, LayoutGrid, ScrollText, Server } from 'lucide-react'
import type { AgentRequest, Destination, Snapshot, Tab } from './model'
import { Logs } from './Logs'
import { Monitoring } from './Monitoring'
import { Overview } from './Overview'
import { Scripts } from './Scripts'
import { emptySnapshot } from './model'
import { WorkbenchTabs } from './WorkbenchTabs'
import { DistributionFiles, Machines, type SessionOperationsData } from './SessionOperations'

export const tabs = [
  { id: 'overview', label: '总览', Icon: LayoutGrid },
  { id: 'machines', label: '机器', Icon: Server },
  { id: 'scripts', label: '脚本', Icon: Braces },
  { id: 'monitoring', label: '监控', Icon: Activity },
  { id: 'logs', label: '日志', Icon: ScrollText },
] as const

export function DeploymentPanel({ snapshot, selectedPlan, destination, navigationId, navigate, askAgent, confirm, source, operations }: {
  snapshot?: Snapshot
  selectedPlan?: ReactNode
  destination: Destination
  navigationId: number
  navigate: (destination: Destination) => void
  askAgent: (request: AgentRequest) => void
  confirm?: () => void
  source: string
  operations?: SessionOperationsData
}) {
  const scroll = useRef<HTMLDivElement>(null)
  const view = snapshot ?? emptySnapshot
  const localScripts = operations?.scripts?.map(({ path, body }) => ({
    id: `local:${path}`, name: path.split('/').at(-1) ?? path, localPath: path, machineIds: [],
    versions: [{ id: '本地文件', body }],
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
            navigate={navigate} askAgent={askAgent} confirm={confirm} operations={operations} />
        </div>
        <Fragment key={navigationId}>
          {destination.tab === 'machines' && <Machines operations={operations} snapshot={snapshot} />}
          {destination.tab === 'scripts' && <div className="tab-content">
            <Scripts plan={view.plan} localScripts={localScripts} executions={view.runtime.scriptExecutions} initialScriptId={destination.scriptId} navigate={navigate} />
            <section className="surface" aria-label="分发文件">
              <header className="card-header"><h3>分发文件</h3></header>
              {operations?.delivery ? <DistributionFiles files={operations.delivery.files} /> : <p className="slot-empty">暂无交付记录</p>}
            </section>
          </div>}
          {destination.tab === 'monitoring' && <Monitoring machines={snapshot?.plan.machines ?? []} metrics={snapshot?.metrics ?? []} initialMachineId={destination.machineId} />}
          {destination.tab === 'logs' && <Logs key={operations?.logView?.taskId ?? snapshot?.plan.id} liveView={operations?.logView} snapshot={snapshot} initialFilter={destination.filter} askAgent={askAgent} />}
        </Fragment>
      </div>
    </div>
  </main>
}
