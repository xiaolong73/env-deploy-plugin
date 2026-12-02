import { Fragment, useEffect, useRef, type ReactNode } from 'react'
import { Activity, Braces, FileCode2, LayoutGrid, ScrollText, Server } from 'lucide-react'
import type { AgentRequest, Destination, Snapshot, Tab } from './model'
import { Logs } from './Logs'
import { Monitoring } from './Monitoring'
import { Overview } from './Overview'
import { Scripts } from './Scripts'
import { deploymentApprovalCopy } from './ui'
import { WorkbenchTabs } from './WorkbenchTabs'
import { DistributionFiles, Machines, type SessionOperationsData } from './SessionOperations'

export const tabs = [
  { id: 'overview', label: '总览', Icon: LayoutGrid },
  { id: 'machines', label: '机器', Icon: Server },
  { id: 'scripts', label: '脚本', Icon: Braces },
  { id: 'monitoring', label: '监控', Icon: Activity },
  { id: 'logs', label: '日志', Icon: ScrollText },
] as const

export function DeploymentPanel({ snapshot, selectedPlan, overview, destination, navigationId, navigate, askAgent, confirm, demoLabel, operations }: {
  snapshot?: Snapshot
  selectedPlan?: ReactNode
  overview?: ReactNode
  destination: Destination
  navigationId: number
  navigate: (destination: Destination) => void
  askAgent: (request: AgentRequest) => void
  confirm?: () => void
  demoLabel?: string
  operations?: SessionOperationsData
}) {
  const scroll = useRef<HTMLDivElement>(null)
  const approval = snapshot?.runtime.approval
  const planId = snapshot?.plan.id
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
  }, [destination, navigationId, planId])

  return <main className="deployment-panel" aria-labelledby="deployment-workbench-link">
    <div className="panel-header">
      <WorkbenchTabs<Tab> label="部署工作台页面" idPrefix="tab" panelId="deployment-tab-panel"
        tabs={tabs} active={destination.tab} select={(tab) => navigate({ tab })} />
    </div>
    {approval && confirm && destination.tab !== 'overview' && <div className="tab-approval">
      <strong>{deploymentApprovalCopy[approval].title}</strong>
      <button className="primary-button" onClick={confirm}>{deploymentApprovalCopy[approval].action}</button>
    </div>}
    <div className="panel-scroll" ref={scroll} id="deployment-tab-panel" role="tabpanel" aria-labelledby={`tab-${destination.tab}`}>
      <div className="panel-container">
        {selectedPlan && <div hidden={destination.tab !== 'overview'}>{selectedPlan}</div>}
        <Fragment key={`${planId ?? ''}-${destination.tab}-${navigationId}`}>
          {demoLabel && <p className="deployment-demo-label"><span className="version-chip">{demoLabel}</span></p>}
          {destination.tab === 'overview' && !selectedPlan && (overview ?? (snapshot && <Overview snapshot={snapshot}
            navigate={navigate} askAgent={askAgent} confirm={confirm} operations={operations} />))}
          {destination.tab === 'machines' && <Machines operations={operations} snapshot={snapshot} />}
          {destination.tab === 'scripts' && (snapshot
            ? <Scripts plan={snapshot.plan} executions={snapshot.runtime.scriptExecutions} initialScriptId={destination.scriptId} navigate={navigate} />
            : <div className="tab-content">
              <header className="tab-page-heading"><h2>部署脚本</h2></header>
              {operations?.delivery ? <section className="surface operation-content script-file-records" aria-label="分发文件">
                <DistributionFiles files={operations.delivery.files} />
              </section> : <div className="surface empty"><FileCode2 size={24} aria-hidden="true" />暂无部署脚本</div>}
            </div>)}
          {destination.tab === 'monitoring' && <Monitoring machines={snapshot?.plan.machines ?? []} metrics={snapshot?.metrics ?? []} initialMachineId={destination.machineId} />}
          {destination.tab === 'logs' && <Logs snapshot={snapshot} initialFilter={destination.filter} askAgent={askAgent} />}
        </Fragment>
      </div>
    </div>
  </main>
}
