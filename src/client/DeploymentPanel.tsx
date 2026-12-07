import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Activity, Braces, LayoutGrid, ScrollText, Server } from 'lucide-react'
import type { AgentRequest, Destination, Snapshot, Tab } from './model'
import { Logs } from './Logs'
import { Monitoring } from './Monitoring'
import { Overview } from './Overview'
import { Scripts } from './Scripts'
import { emptySnapshot } from './model'
import { WorkbenchTabs } from './WorkbenchTabs'
import { Badge } from './ui'
import { BatchDistribution, DistributionFiles, Machines, PlanDistribution, type SessionOperationsData, type SshConnection } from './SessionOperations'
import { deploymentMachines, monitoringMachines, sessionMachines } from './machine-inventory.js'
import { useDeploymentRuns } from './use-deployment-runs'
import type { DeploymentPlanPreview, RealDeploymentTask } from './real-deployment-summary'
import { machineLabels } from './machine-name.js'

export const tabs = [
  { id: 'overview', label: '总览', Icon: LayoutGrid },
  { id: 'machines', label: '机器', Icon: Server },
  { id: 'scripts', label: '脚本', Icon: Braces },
  { id: 'monitoring', label: '监控', Icon: Activity },
  { id: 'logs', label: '日志', Icon: ScrollText },
] as const

const noConnections: SshConnection[] = []

export function DeploymentPanel({ snapshot, scriptPreparation, destination, navigationId, navigate, askAgent, operations, realTask, previewPlan, loadSavedConnections = false }: {
  snapshot?: Snapshot
  scriptPreparation?: ReactNode
  destination: Destination
  navigationId: number
  navigate: (destination: Destination) => void
  askAgent: (request: AgentRequest) => void
  operations?: SessionOperationsData
  realTask?: RealDeploymentTask
  previewPlan?: DeploymentPlanPreview
  loadSavedConnections?: boolean
}) {
  const scroll = useRef<HTMLDivElement>(null)
  const view = snapshot ?? emptySnapshot
  const singleDeployment = operations?.singleDeployment
  const singleView = singleDeployment?.viewId
  const scriptMonitor = useDeploymentRuns(singleView === operations?.runView ? undefined : operations?.runView)
  const singleMonitor = useDeploymentRuns(singleView)
  const runMonitor = singleDeployment?.run ? singleMonitor : scriptMonitor
  const executionMonitor = singleView && scriptMonitor.state !== 'untracked'
    ? { ...(singleMonitor.state === 'error' && scriptMonitor.state !== 'error' ? singleMonitor : scriptMonitor),
      runs: [...singleMonitor.runs, ...scriptMonitor.runs], logs: [...singleMonitor.logs, ...scriptMonitor.logs] }
    : runMonitor
  const revision = operations?.sshConnectionRevision
  const [saved, setSaved] = useState<{ revision: typeof revision; connections: SshConnection[] }>()
  const connections = saved?.connections ?? noConnections
  const resolvingConnections = loadSavedConnections && (!saved || saved.revision !== revision)
  useEffect(() => {
    if (!loadSavedConnections) return
    const controller = new AbortController()
    async function loadConnections() {
      let machines: SshConnection[] | undefined
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])
        const response = await fetch('./ssh-connections', { signal, credentials: 'same-origin', cache: 'no-store' })
        if (response.ok) {
          const result = await response.json()
          if (Array.isArray(result?.machines)) machines = result.machines
        }
      } catch {
        // A missing connection list still allows explicitly configured SSH targets.
      }
      if (!controller.signal.aborted) {
        setSaved((previous) => ({ revision, connections: machines ?? previous?.connections ?? noConnections }))
      }
    }
    void loadConnections()
    return () => controller.abort()
  }, [loadSavedConnections, revision])
  const availableConnections = loadSavedConnections ? connections : noConnections
  const inventory = useMemo(() => sessionMachines(operations?.machines, operations?.machineProbes ?? operations?.probe, availableConnections),
    [operations?.machines, operations?.machineProbes, operations?.probe, availableConnections])
  const planned = realTask?.plan?.nodes ?? singleDeployment?.topology.nodes ?? previewPlan?.nodes
  const targets = useMemo(() => deploymentMachines(planned, operations?.machines, inventory, availableConnections),
    [planned, operations?.machines, inventory, availableConnections])
  const viewOperations = operations || targets.length ? { ...operations, machines: targets } : undefined
  const source = planned?.length ? realTask?.plan ? '当前部署' : singleDeployment ? '单机部署' : '方案预览' : '已登记目标'
  const machines = useMemo(() => monitoringMachines(inventory, snapshot?.plan.machines), [inventory, snapshot?.plan.machines])
  const labelMachine = machineLabels([...view.plan.machines, ...connections, ...(operations?.probe ?? []), ...inventory, ...machines])
  const standalone = operations?.progress === 'approving' ? ['approval', '待审批'] as const
    : operations?.progress === 'transferring' ? ['running', '上传中'] as const
    : operations?.progress === 'denied' ? ['cancelled', '未批准'] as const : undefined
  const localScripts = operations?.scripts?.map(({ path, versions, singleNode }) => ({
    id: singleNode ? `single:${singleNode.previewId}` : `local:${path}`,
    name: path.split('/').at(-1) ?? path, versions,
    ...(singleNode ? { singleNode, remotePath: path, runIn: 'host' as const, machineIds: [singleNode.endpoint] }
      : { localPath: path, machineIds: [] }),
  })) ?? []
  useEffect(() => {
    if (scroll.current) scroll.current.scrollTop = 0
  }, [navigationId])

  return <main className="deployment-panel" aria-labelledby="deployment-workbench-link">
    <div className="panel-header">
      <WorkbenchTabs<Tab> label="部署工作台页面" idPrefix="tab" panelId="deployment-tab-panel"
        tabs={tabs} active={destination.tab} select={(tab) => navigate({ tab })} />
    </div>
    <div className="panel-scroll" ref={scroll} id="deployment-tab-panel" role="tabpanel" aria-labelledby={`tab-${destination.tab}`}>
      <div className="panel-container">
        <div hidden={destination.tab !== 'overview'}>
          <Overview snapshot={view} hasOfficialSelection={Boolean(scriptPreparation)} active={destination.tab === 'overview'}
            navigate={navigate} operations={viewOperations} realTask={realTask}
            hasPlanPreview={Boolean(previewPlan)} runMonitor={runMonitor} labelMachine={labelMachine} />
        </div>
        <Fragment key={navigationId}>
          {destination.tab === 'machines' && <Machines targets={targets} source={source} />}
          {destination.tab === 'scripts' && <div className="tab-content">
            <Scripts plan={view.plan} localScripts={localScripts} scriptPreparation={scriptPreparation}
              initialScriptId={destination.scriptId} navigate={navigate} runMonitor={executionMonitor} olderScripts={operations?.olderScripts} labelMachine={labelMachine} />
            {realTask?.plan?.distribution?.length ? <PlanDistribution targets={realTask.plan.distribution} labelMachine={labelMachine} /> : null}
            {operations?.batchDelivery && <BatchDistribution batch={operations.batchDelivery} task={realTask} labelMachine={labelMachine} />}
            <section className="surface" aria-label="单机分发文件">
              <header className="card-header"><h3>单机分发文件</h3>{standalone && <Badge status={standalone[0]}>{standalone[1]}</Badge>}</header>
              {operations?.progress === 'approving' && <p className="slot-empty">请在当前 DSH 对话的审批卡片确认单机上传。</p>}
              {operations?.delivery ? <>
                <dl className="detail-grid">
                  <div><dt>上传目标</dt><dd className="mono">{labelMachine(operations.delivery.target)}</dd></div>
                  <div><dt>{['uploaded', 'verified'].includes(operations.delivery.status) ? '上传目录' : '拟上传目录'}</dt>
                    <dd className="mono">{operations.delivery.destination}</dd></div>
                </dl>
                {operations.delivery.error && <p className="delivery-error">{operations.delivery.error}</p>}
                <DistributionFiles files={operations.delivery.files} />
              </> : <p className="slot-empty">暂无上传记录</p>}
            </section>
          </div>}
          {destination.tab === 'monitoring' && <Monitoring machines={machines} initialMachineId={destination.machineId} resolvingConnections={resolvingConnections} />}
          {destination.tab === 'logs' && <Logs key={operations?.runView}
            liveView={operations?.logView} plan={snapshot?.plan} runMonitor={executionMonitor} initialMode={destination.logMode ?? (destination.filter ? 'service' : undefined)}
            initialFilter={destination.filter} askAgent={askAgent} labelMachine={labelMachine} />}
        </Fragment>
      </div>
    </div>
  </main>
}
