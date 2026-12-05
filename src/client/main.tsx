import { StrictMode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Braces, ChevronRight, Clipboard, FlaskConical, PanelLeft, PanelLeftClose, Sparkles, Workflow } from 'lucide-react'
import { Agent, type Message } from './Agent'
import { DeploymentPanel } from './DeploymentPanel'
import { TestingPanel } from './TestingPanel'
import { OfficialPlan } from './OfficialPlan'
import { officialVersions } from '../../dsh/shared/ascend-versions.js'
import { version as pluginVersion } from '../../package.json'
import { demoReply, initialPrompt, scenarios, type Scenario } from './demo'
import type { AgentRequest, Destination, Snapshot } from './model'
import { formatLogEvidence, pendingModelSnapshot, scriptLocationLabel } from './model'
import { copyText } from './ui'
import { deploymentModel, deploymentReply, simulationRequested } from '../../dsh/shared/demo-intent.js'
import { kvTimeoutCase } from '../../dsh/shared/demo-log-evidence.js'
import { approveJob, jobFinished, jobFromLocation, workflowSnapshot, type DemoJob } from './workflow'
import { skillSnapshot, type SkillTask } from './skill-workflow'
import type { SessionOperationsData } from './SessionOperations'
import { ascendFramework } from '../../dsh/shared/official-summary.js'
import { realDeploymentElapsed, realDeploymentPlan, realDeploymentStatus, type DeploymentPlanPreview, type OfficialSelection, type RealDeploymentTask } from './real-deployment-summary'
import './styles.css'

const locationParams = new URLSearchParams(window.location.search)
const initialSection = locationParams.get('official')
const initialOfficialModel = locationParams.get('model')
const initialVersion = locationParams.get('version') ?? officialVersions[0]

function App({ embedded }: { embedded: boolean }) {
  const [skillTask, setSkillTask] = useState<SkillTask>()
  const [sessionConnected, setSessionConnected] = useState<boolean>()
  const [operations, setOperations] = useState<SessionOperationsData>()
  const [job, setJob] = useState<DemoJob | undefined>(() => jobFromLocation(new URLSearchParams(window.location.search)))
  const [realTask, setRealTask] = useState<RealDeploymentTask>()
  const [sessionPreview, setSessionPreview] = useState<{ seq: number; plan: DeploymentPlanPreview }>()
  const [formPreview, setFormPreview] = useState<{ key: string; sessionSeq?: number; plan: DeploymentPlanPreview }>()
  const [official, setOfficial] = useState<OfficialSelection | undefined>(() => embedded && initialSection && initialOfficialModel

    ? { model: initialOfficialModel, version: initialVersion, section: initialSection } : undefined)
  const [registeredModel, setRegisteredModel] = useState<string>()
  const [scenario, setScenario] = useState<Scenario | 'idle' | 'workflow'>(!embedded && job ? 'workflow' : 'idle')
  const [now, setNow] = useState(Date.now)
  const [preview, setPreview] = useState<Snapshot>()
  const [messages, setMessages] = useState<Message[]>([])
  const [showExample, setShowExample] = useState(false)
  const [agentOpen, setAgentOpen] = useState(() => !embedded && !matchMedia('(max-width: 850px)').matches)
  const [workbench, setWorkbench] = useState<'deployment' | 'testing'>('deployment')
  const [navigation, setNavigation] = useState<{ destination: Destination; id: number }>({ destination: { tab: 'overview' }, id: 0 })
  const [analysis, setAnalysis] = useState<Message & { skillRequest: string }>()
  const [copyStatus, setCopyStatus] = useState('')
  const approval = useRef<HTMLDialogElement>(null)
  const analysisDialog = useRef<HTMLDialogElement>(null)
  const sessionView = embedded && scenario === 'idle'
  const skillMode = sessionView && Boolean(skillTask)
  const activeJob = scenario === 'workflow' || (sessionView && !skillMode) ? job : undefined
  const example = scenario === 'running' || scenario === 'planned' ? scenarios[scenario].snapshot : undefined
  const currentSkillSnapshot = useMemo(() => skillTask && skillSnapshot(skillTask), [skillTask])
  const snapshot = skillMode ? currentSkillSnapshot : (activeJob ? workflowSnapshot(activeJob, now) : example && (preview ?? example))
  const pendingModel = sessionView && (registeredModel ?? realTask?.model ?? official?.model)
  const [resolvedOfficial, setResolvedOfficial] = useState<{ key: string; mode: string; source: string }>()
  const officialKey = official ? JSON.stringify([official.model, official.version, official.section]) : ''
  const resolveMode = useCallback((mode: string, source: string) => setResolvedOfficial({ key: officialKey, mode, source }), [officialKey])
  const matchingOfficial = resolvedOfficial?.key === officialKey ? resolvedOfficial : undefined
  const officialSource = official?.source ?? matchingOfficial?.source
  const pending = pendingModel ? pendingModelSnapshot(pendingModel) : undefined
  const currentReal = sessionView && !snapshot && realTask?.model === pendingModel ? realTask : undefined
  const previewPlan = sessionView && !snapshot && !currentReal?.plan
    ? (formPreview?.key === officialKey && formPreview.sessionSeq === sessionPreview?.seq ? formPreview.plan : sessionPreview?.plan)
    : undefined
  const taskPlan = useMemo(() => realDeploymentPlan(currentReal, previewPlan), [currentReal, previewPlan])
  const [realStatus, realLabel] = currentReal?.status === 'awaiting-approval' && currentReal.approvalState === 'approved'
    ? ['success', '方案已批准 · 待开始'] as const
    : currentReal?.status === 'awaiting-approval' && currentReal.approvalState === 'denied' && !operations?.planApprovalActive
      ? ['warning', '方案未获批准'] as const
      : previewPlan && (!currentReal || currentReal.status === 'planning') ? ['pending', '方案预览已同步'] as const
        : currentReal ? realDeploymentStatus[currentReal.status] : ['pending', official ? '已选官方方案' : '待制定方案'] as const
  const displaySnapshot: Snapshot | undefined = snapshot ?? (pending && {
    ...pending,
    plan: { ...pending.plan, ...taskPlan,
      sources: official && officialSource ? [{ name: `vLLM Ascend ${official.version}`, section: official.section, url: officialSource }] : [],
      parameters: { ...(official && { '官方文档版本': official.version }), ...taskPlan.parameters },
      framework: currentReal?.framework ?? (official ? official.framework ?? ascendFramework : ''),
      mode: taskPlan.mode || currentReal?.deploymentMode || official?.deploymentMode || matchingOfficial?.mode || '' },
    runtime: { ...pending.runtime, status: realStatus, statusLabel: realLabel,
      elapsed: currentReal ? realDeploymentElapsed(currentReal, now) : '',
      verification: currentReal?.steps?.verify?.detail ?? (currentReal?.status === 'succeeded'
        ? currentReal.outcomeEvidence ?? '真实部署任务已记录推理验证通过。' : pending.runtime.verification) },
  })
  const approvalStep = snapshot?.runtime.approval
  const executionReview = approvalStep === 'execute'

  useEffect(() => {
    if (!embedded) return
    const origin = window.location.origin
    const receive = (event: MessageEvent) => {
      if (event.origin !== origin || event.source !== window.parent) return
      if (event.data?.type !== 'model-deployment:session') return
      const { task, realTask, planPreview, official, model, demo, machines, probe, delivery, batchDelivery, scripts, olderScripts, progress, logView, runView, planApprovalActive, planDeliveryProgress } = event.data
      setSessionConnected(event.data.sessionConnected !== false)
      setSkillTask(task)
      setRealTask(realTask)
      setSessionPreview(planPreview)
      setNow(Date.now())
      setOfficial(official)
      setRegisteredModel(model)
      setOperations({ machines, probe, delivery, batchDelivery, scripts, olderScripts, progress, logView, planDeliveryProgress, planApprovalActive: planApprovalActive === true, runView: typeof runView === 'string' ? runView : undefined })
      setJob((previous) => {
        if (!demo || previous?.key === demo.key) return demo ? previous : undefined
        return jobFromLocation(new URLSearchParams({ job: demo.key, model: demo.model, startedAt: String(demo.startedAt) }))
      })
    }
    window.addEventListener('message', receive)
    window.parent.postMessage({ type: 'model-deployment:ready' }, origin)
    return () => window.removeEventListener('message', receive)
  }, [embedded])

  useEffect(() => {
    if (!activeJob) return
    setNow(Date.now())
    if (jobFinished(activeJob, Date.now())) return
    const timer = window.setInterval(() => {
      const tick = Date.now()
      setNow(tick)
      if (jobFinished(activeJob, tick)) window.clearInterval(timer)
    }, 350)
    return () => window.clearInterval(timer)
  }, [activeJob])

  useEffect(() => {
    if (currentReal?.status !== 'running') return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [currentReal])

  function navigate(destination: Destination) {
    setWorkbench('deployment')
    setNavigation((current) => ({ destination, id: current.id + 1 }))
    if (!embedded && matchMedia('(max-width: 850px)').matches) setAgentOpen(false)
  }

  function askAgent(request: AgentRequest) {
    const target = !embedded && !request.logs?.length ? deploymentModel(request.text) : null
    if (target && simulationRequested(request.text)) {
      const startedAt = Date.now()
      setJob({ key: crypto.randomUUID(), model: target, startedAt })
      setNow(startedAt)
      setScenario('workflow')
      setShowExample(false)
      setMessages([{ request, response: deploymentReply(target) }])
      navigate({ tab: 'overview' })
      setAgentOpen(true)
      return
    }
    let response = '当前没有部署任务。请先输入部署需求。'
    if (target) response = '此预览支持模拟部署。可在 DSH 对话中使用部署 Skill 查阅官方文档。'
    else if (skillMode || request.realTaskId || request.realScriptLogs) response = '复制分析请求，在当前对话中让日志诊断 Skill 查看证据。'
    else if (snapshot) response = demoReply(request, snapshot)
    const message = { request, response }
    if (embedded) {
      const demoCase = !request.realTaskId && !request.realScriptLogs && snapshot?.plan.id === kvTimeoutCase.taskId && request.logs?.some((log) => log.requestId)
        ? `演示案例 ${kvTimeoutCase.id}` : undefined
      const skillRequest = [
        '使用 vllm-ascend-log-diagnosis Skill 分析以下部署日志。',
        request.text,
        request.realScriptLogs ? '证据来自真实部署脚本的输出，为选中的近期日志，不是完整归档。'
          : request.realTaskId ? `真实日志任务 ${request.realTaskId} · 选中记录 ${request.logs?.map((row) => row.id).join(", ")}。可用 get_deployment_logs 补查。`
            : snapshot && `任务 ID ${snapshot.plan.id} · 证据来自工作台的 Mock 日志`,
        demoCase,
        request.logs?.map(formatLogEvidence).join('\n\n'),
      ].filter(Boolean).join('\n\n')
      setAnalysis({ ...message, skillRequest })
      setCopyStatus('')
      analysisDialog.current?.showModal()
    } else {
      setMessages((current) => [...current, message])
      setAgentOpen(true)
    }
  }

  function confirmPlan() {
    if (!snapshot) return
    if (activeJob) {
      if (!approvalStep) return
      const confirmedAt = Date.now()
      setJob(approveJob(activeJob, approvalStep, confirmedAt))
      setNow(confirmedAt)
      return
    }
    setPreview({
      ...snapshot,
      runtime: {
        ...snapshot.runtime, status: 'pending', statusLabel: '方案已确认',
        phases: snapshot.runtime.phases.map((phase) => phase.id === 'plan' ? { ...phase, status: 'success', detail: '已确认' } : phase),
        artifacts: snapshot.runtime.artifacts.map((artifact) => ({ ...artifact, detail: '等待部署服务接入' })),
        verification: '演示方案已确认，暂无服务验证记录。',
      },
    })
    if (!embedded) setMessages((current) => [...current, {
      request: { text: '确认当前演示方案' },
      response: `已记录方案 ${snapshot.plan.version} 的演示确认。资源准备将由部署服务接管。`,
    }])
  }

  function resetAgent() {
    setScenario('idle')
    setJob(undefined)
    setPreview(undefined)
    setMessages([])
    setShowExample(false)
  }

  const scenarioSwitch = <label className="demo-switch" title="切换工作台视图">
    <FlaskConical size={14} /><span>视图</span>
    <select aria-label="切换工作台视图" value={scenario} onChange={(event) => {
      setScenario(event.target.value as typeof scenario)
      setPreview(undefined)
      setShowExample(event.target.value === 'running' || event.target.value === 'planned')
      setMessages([])
      navigate({ tab: 'overview' })
    }}>
      <option value="idle">{embedded ? '当前会话' : '等待部署任务'}</option>
      <optgroup label="演示数据">
        {Object.entries(scenarios).map(([id, item]) => <option key={id} value={id}>{item.title}</option>)}
        {!embedded && <option value="workflow" disabled={!job}>端到端演示</option>}
      </optgroup>
    </select>
  </label>
  const headerActions = <div className="workbench-actions">
    <span className="workbench-version" title={`模型部署插件 v${pluginVersion}`}>v{pluginVersion}</span>
    {scenarioSwitch}
  </div>
  const openApproval = () => approval.current?.showModal()
  const analysisEvidence = analysis?.request.logs?.map(formatLogEvidence).join('\n\n')
  const assignedNpus = new Map<string, Set<number>>()
  for (const component of snapshot?.plan.components ?? []) {
    for (const placement of component.placements) {
      const devices = assignedNpus.get(placement.machineId) ?? new Set<number>()
      for (const device of placement.devices) devices.add(device)
      assignedNpus.set(placement.machineId, devices)
    }
  }
  const npuCount = [...assignedNpus.values()].reduce((count, devices) => count + devices.size, 0)
  const selectedPlan = sessionView && official
    ? <OfficialPlan key={officialKey} {...official} onMode={resolveMode}
        onPreview={currentReal?.plan ? undefined : (plan) => setFormPreview({ key: officialKey, sessionSeq: sessionPreview?.seq, plan })} />
    : undefined

  return <div className={`app ${embedded ? 'app-embedded' : agentOpen ? 'with-agent' : 'without-agent'}`}>
    {!embedded && <header className="app-bar">
      <div className="brand">
        <span className="brand-icon"><Workflow size={19} strokeWidth={2.25} /></span>
        <strong>DSH</strong><ChevronRight className="breadcrumb" size={15} /><span>模型部署</span>
      </div>
      <div className="app-actions">
        {headerActions}
        <button type="button" className="icon-button panel-toggle" aria-label={agentOpen ? '收起部署助手' : '打开部署助手'} aria-expanded={agentOpen} title={agentOpen ? '收起部署助手' : '打开部署助手'} onClick={() => setAgentOpen(!agentOpen)}>
          {agentOpen ? <PanelLeftClose size={18} /> : <PanelLeft size={18} />}
        </button>
      </div>
    </header>}
    <div className="app-body">
      {agentOpen && <Agent key={scenario} snapshot={snapshot} messages={messages} initialPrompt={showExample
        ? scenario === 'running' ? initialPrompt : '帮我在 node-01 上部署 DeepSeek-V4.1-Flash，使用 vLLM Ascend 单实例部署。'
        : null} send={askAgent} reset={resetAgent}
        navigate={navigate} confirm={openApproval} />}
      <div className="workbench-shell">
        <div className="workbench-header">
          <div className="workbench-heading">
            <nav className="workbench-nav" aria-label="工作台">
              <button type="button" id="deployment-workbench-link" aria-controls="deployment-workbench-view" aria-pressed={workbench === 'deployment'}
                onClick={() => setWorkbench('deployment')}><Workflow size={15} aria-hidden="true" />部署工作台</button>
              <button type="button" id="testing-workbench-link" aria-controls="testing-workbench-view" aria-pressed={workbench === 'testing'}
                onClick={() => setWorkbench('testing')}><FlaskConical size={15} aria-hidden="true" />测试工作台</button>
            </nav>
            {embedded && headerActions}
          </div>
        </div>
        <div className="workbench-view" id="deployment-workbench-view" hidden={workbench !== 'deployment'}>
          {sessionView && !displaySnapshot && !operations?.machines?.length && !operations?.probe?.length && !operations?.scripts?.length && !operations?.delivery && !operations?.batchDelivery && !operations?.runView && !operations?.logView &&
            <p className="session-data-notice" role="status">{sessionConnected === undefined ? '正在同步 DSH 会话数据…'
              : !sessionConnected ? '请先打开有部署操作的 DSH 会话。'
                : '此会话当前没有同步到部署记录。请打开原部署会话；如为长会话，可向 Agent 查询原任务 ID，或重新同步已登记的机器与脚本。'}</p>}
          <DeploymentPanel snapshot={displaySnapshot} selectedPlan={selectedPlan} destination={navigation.destination} navigationId={navigation.id} navigate={navigate}
            askAgent={askAgent} confirm={snapshot && !skillMode && (embedded || activeJob) ? openApproval : undefined}
            source={skillMode ? 'Skill 演练 · Mock' : example || activeJob ? '演示数据' : '当前会话'} operations={sessionView ? operations : undefined}
            realTask={currentReal} previewPlan={previewPlan} manageConnections={embedded && sessionView && sessionConnected === true} />
        </div>
        <div className="workbench-view" id="testing-workbench-view" hidden={workbench !== 'testing'}>
          <TestingPanel />
        </div>
      </div>
    </div>
    {embedded && <dialog className="surface approval-dialog analysis-dialog" ref={analysisDialog} aria-labelledby="analysis-title">
      <form method="dialog">
        <span className="summary-icon"><Sparkles size={21} /></span>
        <h2 id="analysis-title">{skillMode || analysis?.request.realTaskId || analysis?.request.realScriptLogs ? '部署日志证据' : '演示日志分析'}</h2>
        <p>{analysis?.response}</p>
        {analysisEvidence && <details>
          <summary>查看 {analysis?.request.logs?.length} 条日志证据</summary>
          <pre>{analysisEvidence}</pre>
        </details>}
        <footer>
          {analysis && <button type="button" className="secondary-button" onClick={async () => {
            try {
              await copyText(analysis.skillRequest)
              setCopyStatus('已复制')
            } catch {
              setCopyStatus('复制失败')
            }
          }}><Clipboard size={14} /><span aria-live="polite">{copyStatus || '复制 Skill 分析请求'}</span></button>}
          <button className="primary-button" autoFocus>完成</button>
        </footer>
      </form>
    </dialog>}
    {snapshot && !skillMode && <dialog className="surface approval-dialog" ref={approval} aria-labelledby="approval-title">
      <form method="dialog" onSubmit={(event) => {
        const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null
        if (submitter?.value === 'confirm') confirmPlan()
      }}>
        <span className="summary-icon"><Braces size={23} /></span>
        <h2 id="approval-title">{executionReview ? '确认执行部署' : approvalStep === 'prepare' ? '确认方案与资源准备' : '确认演示部署方案'}</h2>
        <p>{snapshot.plan.model} · {snapshot.plan.version}</p>
        <dl className="detail-grid">
          {executionReview ? snapshot.plan.machines.map((machine) => <div key={machine.id}>
            <dt>{machine.hostname} · {machine.ip}</dt><dd>{assignedNpus.get(machine.id)?.size ?? 0} 张 NPU</dd>
          </div>) : <>
            <div><dt>目标机器</dt><dd>{snapshot.plan.machines.map((machine) => machine.hostname).join('、')}</dd></div>
            <div><dt>NPU 分配</dt><dd>{npuCount} 张</dd></div>
          </>}
          {approvalStep === 'prepare' ? <>
            <div><dt>模型权重</dt><dd>{snapshot.plan.parameters['模型权重目录']}</dd></div>
            <div><dt>容器镜像</dt><dd>{snapshot.plan.parameters['容器镜像']}</dd></div>
          </> : snapshot.plan.scripts.map((script) => <div key={script.id}>
            <dt>{script.name}</dt><dd>{script.machineIds.join('、')} · {scriptLocationLabel(script)}</dd>
          </div>)}
        </dl>
        <p>{executionReview ? '确认后模拟下发脚本、启动服务，并自动进行健康检查和推理验证。'
          : approvalStep === 'prepare' ? '确认后准备模型权重和容器镜像。资源就绪后，工作台会等待执行确认。'
            : '此操作仅记录演示方案的确认状态。'}</p>
        <footer>
          <button className="secondary-button" value="cancel">{approvalStep ? '稍后确认' : '取消'}</button>
          <button className="primary-button" value="confirm">{executionReview ? '确认并启动部署' : approvalStep === 'prepare' ? '确认并准备资源' : '确认方案'}</button>
        </footer>
      </form>
    </dialog>}
  </div>
}

const embedded = locationParams.get('embedded') === '1'
createRoot(document.getElementById('root')!).render(<StrictMode><App embedded={embedded} /></StrictMode>)
