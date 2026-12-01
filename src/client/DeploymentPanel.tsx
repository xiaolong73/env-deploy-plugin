import { useEffect, useRef, type ReactNode } from 'react'
import { Activity, Braces, LayoutGrid, ScrollText } from 'lucide-react'
import type { AgentRequest, Destination, Snapshot, Tab } from './model'
import { Logs } from './Logs'
import { Monitoring } from './Monitoring'
import { Overview } from './Overview'
import { Scripts } from './Scripts'

export const tabs = [
  { id: 'overview', label: '总览', Icon: LayoutGrid },
  { id: 'scripts', label: '脚本', Icon: Braces },
  { id: 'monitoring', label: '监控', Icon: Activity },
  { id: 'logs', label: '日志', Icon: ScrollText },
] as const

export function DeploymentPanel({ snapshot, destination, navigationId, navigate, askAgent, headerActions, confirm }: {
  snapshot: Snapshot
  destination: Destination
  navigationId: number
  navigate: (destination: Destination) => void
  askAgent: (request: AgentRequest) => void
  headerActions?: ReactNode
  confirm?: () => void
}) {
  const scroll = useRef<HTMLDivElement>(null)
  const tabButtons = useRef<Partial<Record<Tab, HTMLButtonElement | null>>>({})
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

  return <main className="deployment-panel" aria-labelledby="workbench-title">
    <div className="panel-header">
      <div className="panel-title"><h1 id="workbench-title">部署工作台</h1>{headerActions}</div>
      <div className="tabs" role="tablist" aria-label="部署工作台页面">
        {tabs.map(({ id, label, Icon }, index) => <button key={id} type="button" id={`tab-${id}`} role="tab"
          ref={(element) => { tabButtons.current[id] = element }}
          aria-selected={destination.tab === id} aria-controls="deployment-tab-panel"
          tabIndex={destination.tab === id ? 0 : -1} onClick={() => {
            if (destination.tab !== id) navigate({ tab: id })
          }}
          onKeyDown={(event) => {
            const length = tabs.length
            const next = event.key === 'ArrowRight' ? (index + 1) % length
              : event.key === 'ArrowLeft' ? (index + length - 1) % length
              : event.key === 'Home' ? 0 : event.key === 'End' ? length - 1 : null
            if (next === null) return
            event.preventDefault()
            const tab = tabs[next].id
            tabButtons.current[tab]?.focus()
            if (tab !== destination.tab) navigate({ tab })
          }}>
          <Icon size={16} />{label}
        </button>)}
      </div>
    </div>
    <div className="panel-scroll" ref={scroll} id="deployment-tab-panel" role="tabpanel" aria-labelledby={`tab-${destination.tab}`}>
      <div key={`${snapshot.plan.id}-${destination.tab}-${navigationId}`} className="panel-container">
        {destination.tab === 'overview' && <Overview snapshot={snapshot} navigate={navigate} askAgent={askAgent} confirm={confirm} />}
        {destination.tab === 'scripts' && <Scripts plan={snapshot.plan} executions={snapshot.runtime.scriptExecutions} initialScriptId={destination.scriptId} navigate={navigate} />}
        {destination.tab === 'monitoring' && <Monitoring machines={snapshot.plan.machines} metrics={snapshot.metrics} initialMachineId={destination.machineId} />}
        {destination.tab === 'logs' && <Logs snapshot={snapshot} initialFilter={destination.filter} askAgent={askAgent} />}
      </div>
    </div>
  </main>
}
