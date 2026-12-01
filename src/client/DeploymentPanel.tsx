import { useEffect, useRef } from 'react'
import { Activity, Braces, LayoutGrid, ScrollText } from 'lucide-react'
import type { AgentRequest, Destination, Snapshot, Tab } from './model'
import { Logs } from './Logs'
import { Monitoring } from './Monitoring'
import { Overview } from './Overview'
import { Scripts } from './Scripts'
import { deploymentApprovalCopy } from './ui'
import { WorkbenchTabs } from './WorkbenchTabs'

export const tabs = [
  { id: 'overview', label: '总览', Icon: LayoutGrid },
  { id: 'scripts', label: '脚本', Icon: Braces },
  { id: 'monitoring', label: '监控', Icon: Activity },
  { id: 'logs', label: '日志', Icon: ScrollText },
] as const

export function DeploymentPanel({ snapshot, destination, navigationId, navigate, askAgent, confirm, demoLabel }: {
  snapshot: Snapshot
  destination: Destination
  navigationId: number
  navigate: (destination: Destination) => void
  askAgent: (request: AgentRequest) => void
  confirm?: () => void
  demoLabel?: string
}) {
  const scroll = useRef<HTMLDivElement>(null)
  const approval = snapshot.runtime.approval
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
  }, [destination, navigationId, snapshot.plan.id])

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
      <div key={`${snapshot.plan.id}-${destination.tab}-${navigationId}`} className="panel-container">
        {demoLabel && <p className="deployment-demo-label"><span className="version-chip">{demoLabel}</span></p>}
        {destination.tab === 'overview' && <Overview snapshot={snapshot} navigate={navigate} askAgent={askAgent} confirm={confirm} />}
        {destination.tab === 'scripts' && <Scripts plan={snapshot.plan} executions={snapshot.runtime.scriptExecutions} initialScriptId={destination.scriptId} navigate={navigate} />}
        {destination.tab === 'monitoring' && <Monitoring machines={snapshot.plan.machines} metrics={snapshot.metrics} initialMachineId={destination.machineId} />}
        {destination.tab === 'logs' && <Logs snapshot={snapshot} initialFilter={destination.filter} askAgent={askAgent} />}
      </div>
    </div>
  </main>
}
