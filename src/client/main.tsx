import { StrictMode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ChevronRight, Clipboard, FlaskConical, Sparkles, Workflow } from 'lucide-react'
import { DeploymentPanel } from './DeploymentPanel'
import { TestingPanel } from './TestingPanel'
import { OfficialPlan } from './OfficialPlan'
import { officialVersions } from '../../dsh/shared/ascend-versions.js'
import { version as pluginVersion } from '../../package.json'
import type { AgentRequest, Destination, Script, Snapshot } from './model'
import { formatLogEvidence, pendingModelSnapshot } from './model'
import { copyText } from './ui'
import type { SessionOperationsData } from './SessionOperations'
import { ascendFramework } from '../../dsh/shared/official-summary.js'
import { realDeploymentElapsed, realDeploymentPlan, realDeploymentStatus, realTerminalStatus, type DeploymentPlanPreview, type OfficialSelection, type RealDeploymentTask } from './real-deployment-summary'
import './styles.css'

const locationParams = new URLSearchParams(window.location.search)
const initialSection = locationParams.get('official')
const initialOfficialModel = locationParams.get('model')
const initialVersion = locationParams.get('version') ?? officialVersions[0]

interface WorkbenchSnapshot extends SessionOperationsData {
  type: 'model-deployment:session'
  schemaVersion?: 1
  sessionId?: string
  revision?: number
  sessionConnected: boolean
  realTask?: RealDeploymentTask
  planPreview?: { seq: number; plan: DeploymentPlanPreview }
  official?: OfficialSelection
  model?: string
}

function App({ embedded }: { embedded: boolean }) {
  const [operations, setOperations] = useState<WorkbenchSnapshot>()
  const [formPreview, setFormPreview] = useState<{ key: string; sessionSeq?: number; plan: DeploymentPlanPreview; scripts: Script[] }>()
  const [now, setNow] = useState(Date.now)
  const [workbench, setWorkbench] = useState<'deployment' | 'testing'>('deployment')
  const [navigation, setNavigation] = useState<{ destination: Destination; id: number }>({ destination: { tab: 'overview' }, id: 0 })
  const [monitoringMachineId, setMonitoringMachineId] = useState<string>()
  const [analysis, setAnalysis] = useState<AgentRequest>()
  const [copyStatus, setCopyStatus] = useState('')
  const analysisDialog = useRef<HTMLDialogElement>(null)

  const { sessionConnected, realTask, planPreview: sessionPreview, model: registeredModel } = operations ?? {}
  const official: OfficialSelection | undefined = !operations && embedded && initialSection && initialOfficialModel
    ? { model: initialOfficialModel, version: initialVersion, section: initialSection } : operations?.official
  const pendingModel = registeredModel ?? realTask?.model ?? official?.model
  const [resolvedOfficial, setResolvedOfficial] = useState<{ key: string; mode: string; source: string }>()
  const officialKey = official ? JSON.stringify([operations?.sessionId, official.model, official.version, official.section]) : ''
  const resolveMode = useCallback((mode: string, source: string) => setResolvedOfficial({ key: officialKey, mode, source }), [officialKey])
  const matchingOfficial = resolvedOfficial?.key === officialKey ? resolvedOfficial : undefined
  const officialSource = official?.source ?? matchingOfficial?.source
  const pending = pendingModel ? pendingModelSnapshot(pendingModel) : undefined
  const currentSessionId = operations?.sessionId
  const [projected, setProjected] = useState<{ sessionId: string; task: RealDeploymentTask }>()
  const onRedeployment = useCallback((task: RealDeploymentTask) => {
    if (currentSessionId) setProjected({ sessionId: currentSessionId, task })
  }, [currentSessionId])
  const local = projected?.sessionId === currentSessionId ? projected?.task : undefined
  const selectedTask = local && (!realTask || (local.id === realTask.id ? (local.revision ?? 0) > (realTask.revision ?? 0)
    : (local.createdAt ?? '') >= (realTask.createdAt ?? ''))) ? local : realTask
  const currentReal = selectedTask?.model === pendingModel ? selectedTask : undefined
  const single = operations?.singleDeployment
  const documentPreview = formPreview?.key === officialKey ? formPreview : undefined
  const previewPlan = !currentReal?.plan && !single?.run
    ? single?.topology ?? (documentPreview && documentPreview.sessionSeq === sessionPreview?.seq ? documentPreview.plan : sessionPreview?.plan)
    : undefined
  const taskPlan = useMemo(() => realDeploymentPlan(currentReal, single?.topology ?? previewPlan, single?.run?.id), [currentReal, previewPlan, single])
  const [realStatus, realLabel] = currentReal?.status === 'awaiting-approval'
    ? ['pending', '方案已保存 · 待执行'] as const
    : previewPlan && (!currentReal || currentReal.status === 'planning') ? ['pending', '方案预览已同步'] as const
      : currentReal ? realDeploymentStatus[currentReal.status] : ['pending', official ? '已选官方方案' : '待制定方案'] as const
  const displaySnapshot: Snapshot | undefined = pending && {
    ...pending,
    plan: { ...pending.plan, ...taskPlan,
      scripts: documentPreview?.scripts ?? pending.plan.scripts,
      sources: official && officialSource ? [{ name: `vLLM Ascend ${official.version}`, section: official.section, url: officialSource }] : [],
      parameters: { ...(official && { '官方文档版本': official.version }), ...taskPlan.parameters },
      framework: currentReal?.framework ?? (official ? official.framework ?? ascendFramework : ''),
      mode: taskPlan.mode || currentReal?.deploymentMode || official?.deploymentMode || matchingOfficial?.mode || '' },
    runtime: { ...pending.runtime, status: realStatus, statusLabel: realLabel,
      elapsed: currentReal ? realDeploymentElapsed(currentReal, now) : '' },
  }

  useEffect(() => {
    if (!embedded) return
    const origin = window.location.origin
    const receive = (event: MessageEvent<WorkbenchSnapshot>) => {
      if (event.origin !== origin || event.source !== window.parent) return
      if (event.data?.type !== 'model-deployment:session') return
      setOperations({ ...event.data, sessionConnected: event.data.sessionConnected !== false })
      setNow(Date.now())
    }
    window.addEventListener('message', receive)
    window.parent.postMessage({ type: 'model-deployment:ready' }, origin)
    return () => window.removeEventListener('message', receive)
  }, [embedded])

  useEffect(() => {
    if (!currentReal || realTerminalStatus.has(currentReal.status)) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [currentReal])

  function navigate(destination: Destination) {
    setWorkbench('deployment')
    if (destination.tab === 'monitoring' && destination.machineId !== undefined) setMonitoringMachineId(destination.machineId)
    setNavigation((current) => ({ destination, id: current.id + 1 }))
  }

  function askAgent(request: AgentRequest) {
    setAnalysis(request)
    setCopyStatus('')
    analysisDialog.current?.showModal()
  }

  const analysisEvidence = analysis?.logs?.map(formatLogEvidence).join('\n\n')
  const version = <span className="workbench-version" title={`模型部署插件 v${pluginVersion}`}>v{pluginVersion}</span>
  const scriptPreparation = official
    ? <OfficialPlan key={officialKey} {...official} onMode={resolveMode}
        onPreview={(plan, scripts) => setFormPreview({ key: officialKey, sessionSeq: sessionPreview?.seq, plan, scripts })} />
    : undefined

  return <div className={`app${embedded ? ' app-embedded' : ''}`}>
    {!embedded && <header className="app-bar">
      <div className="brand">
        <span className="brand-icon"><Workflow size={19} strokeWidth={2.25} /></span>
        <strong>DSH</strong><ChevronRight className="breadcrumb" size={15} /><span>POC测试</span>
      </div>
      {version}
    </header>}
    <div className="app-body">
      <div className="workbench-shell">
        <div className="workbench-header">
          <div className="workbench-heading">
            <nav className="workbench-nav" aria-label="工作台">
              <button type="button" id="deployment-workbench-link" aria-controls="deployment-workbench-view" aria-pressed={workbench === 'deployment'}
                onClick={() => setWorkbench('deployment')}><Workflow size={15} aria-hidden="true" />部署工作台</button>
              <button type="button" id="testing-workbench-link" aria-controls="testing-workbench-view" aria-pressed={workbench === 'testing'}
                onClick={() => setWorkbench('testing')}><FlaskConical size={15} aria-hidden="true" />测试工作台</button>
            </nav>
            {embedded && version}
          </div>
        </div>
        <div className="workbench-view" id="deployment-workbench-view" hidden={workbench !== 'deployment'}>
          {!displaySnapshot && !operations?.machines?.length && !operations?.probe?.length && !operations?.probeActivity && !operations?.scripts?.length && !operations?.delivery && !operations?.batchDelivery && !operations?.runView && !operations?.logView &&
            <p className="session-data-notice" role="status">{!embedded || sessionConnected === false ? '请在 DSH 部署会话中打开此工作台。'
              : sessionConnected === undefined ? '正在同步 DSH 会话数据…'
                : '当前会话暂无部署记录。'}</p>}
          <DeploymentPanel snapshot={displaySnapshot} scriptPreparation={scriptPreparation} destination={navigation.destination} navigationId={navigation.id} navigate={navigate}
            monitoringMachineId={monitoringMachineId} onMonitoringMachineChange={setMonitoringMachineId}
            askAgent={askAgent} operations={operations} realTask={currentReal} onRedeployment={onRedeployment} sessionId={embedded && sessionConnected ? operations?.sessionId : undefined} previewPlan={previewPlan} loadSavedConnections={embedded && sessionConnected === true} />
        </div>
        <div className="workbench-view" id="testing-workbench-view" hidden={workbench !== 'testing'}>
          <TestingPanel />
        </div>
      </div>
    </div>
    <dialog className="surface approval-dialog analysis-dialog" ref={analysisDialog} aria-labelledby="analysis-title">
      <form method="dialog">
        <span className="summary-icon"><Sparkles size={21} /></span>
        <h2 id="analysis-title">部署日志证据</h2>
        <p>复制分析请求，在当前 DSH 对话中让日志诊断 Skill 查看证据。</p>
        {analysisEvidence && <details>
          <summary>查看 {analysis?.logs?.length} 条日志证据</summary>
          <pre>{analysisEvidence}</pre>
        </details>}
        <footer>
          {analysis && <button type="button" className="secondary-button" onClick={async () => {
            const skillRequest = [
              '使用 vllm-ascend-log-diagnosis Skill 分析以下部署日志。',
              analysis.text,
              analysis.realScriptLogs ? '证据来自真实部署脚本的近期输出。'
                : analysis.realTaskId ? `真实日志任务 ${analysis.realTaskId} · 选中记录 ${analysis.logs?.map((row) => row.id).join(', ')}。可用 get_deployment_logs 补查。` : undefined,
              analysisEvidence,
            ].filter(Boolean).join('\n\n')
            try {
              await copyText(skillRequest)
              setCopyStatus('已复制')
            } catch {
              setCopyStatus('复制失败')
            }
          }}><Clipboard size={14} /><span aria-live="polite">{copyStatus || '复制 Skill 分析请求'}</span></button>}
          <button className="primary-button" autoFocus>完成</button>
        </footer>
      </form>
    </dialog>
  </div>
}

const embedded = locationParams.get('embedded') === '1'
createRoot(document.getElementById('root')!).render(<StrictMode><App embedded={embedded} /></StrictMode>)
