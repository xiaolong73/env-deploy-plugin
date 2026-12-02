import { StrictMode, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Braces, ChevronRight, Clipboard, FlaskConical, PanelLeft, PanelLeftClose, Search, Sparkles, Workflow } from 'lucide-react'
import { Agent, type Message } from './Agent'
import { DeploymentPanel } from './DeploymentPanel'
import { TestingPanel } from './TestingPanel'
import { DocVersionChoice, fetchOfficial, OfficialChoice, OfficialPlan, OfficialRequest, type LookupResult, type OfficialOption } from './OfficialPlan'
import { officialVersions } from '../../dsh/ascend-versions.js'
import { version as pluginVersion } from '../../package.json'
import { demoReply, initialPrompt, scenarios, type Scenario } from './demo'
import type { AgentRequest, Destination, Snapshot } from './model'
import { formatLogEvidence } from './model'
import { copyText } from './ui'
import { deploymentModel, deploymentReply, deploymentTopology, simulationRequested } from '../../dsh/demo-intent.js'
import { kvTimeoutCase } from '../../dsh/demo-log-evidence.js'
import { approveJob, jobFinished, jobFromLocation, workflowSnapshot, type DemoJob } from './workflow'
import { skillSnapshot, type SkillTask } from './skill-workflow'
import './styles.css'

const locationParams = new URLSearchParams(window.location.search)
const initialSection = locationParams.get('official')
const initialOfficialModel = locationParams.get('model')
const initialVersion = locationParams.get('version') ?? officialVersions[0]

function App({ embedded }: { embedded: boolean }) {
  const skillMode = embedded && locationParams.get('skill') === '1'
  const [skillTask, setSkillTask] = useState<SkillTask>()
  const [job, setJob] = useState<DemoJob | undefined>(() => jobFromLocation(new URLSearchParams(window.location.search)))
  const [official, setOfficial] = useState(initialSection && initialOfficialModel ? { model: initialOfficialModel, version: initialVersion, section: initialSection } : undefined)
  const [officialSelection, setOfficialSelection] = useState(0)
  const [scenario, setScenario] = useState<Scenario | 'idle' | 'workflow' | 'official'>(official ? 'official' : job ? 'workflow' : 'idle')
  const [choice, setChoice] = useState<Extract<LookupResult, { status: 'options' }>>()
  const [versionPrompt, setVersionPrompt] = useState<{ request: AgentRequest; model: string }>()
  const [officialRequest, setOfficialRequest] = useState(false)
  const [lookupStatus, setLookupStatus] = useState('')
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
  const lookup = useRef<AbortController>(null)
  const activeJob = scenario === 'workflow' ? job : undefined
  const example = scenario === 'running' || scenario === 'planned' ? scenarios[scenario].snapshot : undefined
  const currentSkillSnapshot = useMemo(() => skillTask && skillSnapshot(skillTask), [skillTask])
  const snapshot = currentSkillSnapshot ?? (activeJob ? workflowSnapshot(activeJob, now) : example && (preview ?? example))
  const approvalStep = snapshot?.runtime.approval
  const executionReview = approvalStep === 'execute'

  useEffect(() => {
    if (!skillMode) return
    const origin = window.location.origin
    const receiveTask = (event: MessageEvent) => {
      if (event.origin === origin && event.source === window.parent && event.data?.type === 'model-deployment:task') {
        setSkillTask(event.data.task)
      }
    }
    window.addEventListener('message', receiveTask)
    window.parent.postMessage({ type: 'model-deployment:ready' }, origin)
    return () => window.removeEventListener('message', receiveTask)
  }, [skillMode])

  useEffect(() => {
    if (!activeJob || jobFinished(activeJob, Date.now())) return
    const timer = window.setInterval(() => {
      const tick = Date.now()
      setNow(tick)
      if (jobFinished(activeJob, tick)) window.clearInterval(timer)
    }, 350)
    return () => window.clearInterval(timer)
  }, [activeJob])

  function navigate(destination: Destination) {
    setWorkbench('deployment')
    setNavigation((current) => ({ destination, id: current.id + 1 }))
    if (!embedded && matchMedia('(max-width: 850px)').matches) setAgentOpen(false)
  }

  function askAgent(request: AgentRequest) {
    const target = !embedded && !request.logs?.length ? deploymentModel(request.text) : null
    if (target && simulationRequested(request.text)) {
      lookup.current?.abort()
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
    if (target) {
      setAgentOpen(true)
      startOfficialLookup(request, target)
      return
    }
    let response = '当前没有部署任务。请先输入部署需求。'
    if (skillMode) response = '复制分析请求，在当前对话中让日志诊断 Skill 查看证据。'
    else if (snapshot) response = demoReply(request, snapshot)
    const message = { request, response }
    if (embedded) {
      const demoCase = snapshot?.plan.id === kvTimeoutCase.taskId && request.logs?.some((log) => log.requestId)
        ? `演示案例 ${kvTimeoutCase.id}` : undefined
      const skillRequest = [
        '使用 vllm-ascend-log-diagnosis Skill 分析以下部署日志。',
        request.text,
        snapshot && `任务 ID ${snapshot.plan.id} · 证据来自工作台的 Mock 日志`,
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

  function startOfficialLookup(request: AgentRequest, model: string) {
    setWorkbench('deployment')
    setScenario('idle')
    setPreview(undefined)
    lookup.current?.abort()
    setLookupStatus('')
    setShowExample(false)
    setMessages([{ request, response: '请先选择 vLLM Ascend 官方中文文档版本。' }])
    setVersionPrompt({ request, model })
  }

  function lookupReply(request: AgentRequest, response: string, status = '') {
    setMessages([{ request, response }])
    setLookupStatus(status)
  }

  function chooseVersion(version: string) {
    if (!versionPrompt) return
    const { request, model } = versionPrompt
    setVersionPrompt(undefined)
    const controller = new AbortController()
    lookup.current = controller
    const loading = `正在查询「${model}」在 vLLM Ascend ${version} 的官方部署文档…`
    lookupReply(request, loading, loading)
    fetchOfficial(model, { version, topology: deploymentTopology(request.text), signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return
      if (result.status === 'options' && result.options.length) {
        setChoice(result)
        lookupReply(request, `找到 ${result.options.length} 个官方部署方案，请在弹框里选择。`)
      } else if (result.status === 'not-found') {
        const variants = result.suggestions.map(({ title }) => title).join('、')
        const message = `未找到「${model}」在 ${version} 的官方模型教程。${variants ? `相关教程：${variants}。` : ''}请核对模型名称或选择其他版本。`
        lookupReply(request, message, message)
      } else {
        const message = '该官方模型教程没有可供选择的启动脚本。'
        lookupReply(request, message, message)
      }
    }).catch((error: Error) => {
      if (!controller.signal.aborted) lookupReply(request, error.message, error.message)
    })
  }

  function chooseOfficial(option: OfficialOption) {
    if (!choice) return
    setOfficial({ model: choice.model, version: choice.version, section: option.id })
    setOfficialSelection((value) => value + 1)
    setScenario('official')
    setChoice(undefined)
    setLookupStatus('')
    setMessages((current) => current.map((message, index) => index === 0
      ? { ...message, response: `已选定「${option.title}」。请在右侧填写目标机器，再分别确认镜像与权重。` } : message))
    if (matchMedia('(max-width: 850px)').matches) setAgentOpen(false)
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
    lookup.current?.abort()
    setScenario('idle')
    setJob(undefined)
    setOfficial(undefined)
    setPreview(undefined)
    setVersionPrompt(undefined)
    setChoice(undefined)
    setLookupStatus('')
    setMessages([])
    setShowExample(false)
  }

  const scenarioSwitch = <label className="demo-switch" title="切换工作台视图">
    <FlaskConical size={14} /><span>视图</span>
    <select aria-label="切换工作台视图" value={scenario} onChange={(event) => {
      lookup.current?.abort()
      setLookupStatus('')
      setScenario(event.target.value as typeof scenario)
      setPreview(undefined)
      setShowExample(event.target.value === 'running' || event.target.value === 'planned')
      setMessages([])
      navigate({ tab: 'overview' })
    }}>
      <option value="idle">等待部署任务</option>
      {official && <option value="official">官方部署方案</option>}
      <optgroup label="演示数据">
        {Object.entries(scenarios).map(([id, item]) => <option key={id} value={id}>{item.title}</option>)}
        {job && <option value="workflow">端到端演示</option>}
      </optgroup>
    </select>
  </label>
  const headerActions = <div className="official-entry">
    <span className="official-entry-version" title={`模型部署插件 v${pluginVersion}`}>v{pluginVersion}</span>
    <button className="primary-button" type="button" onClick={() => setOfficialRequest(true)}><Search size={14} />查询官方方案</button>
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
    {lookupStatus && <div className="official-lookup-status" role="status">{lookupStatus}</div>}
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
            {workbench === 'deployment' && (skillMode ? <span className="version-chip" title={`模型部署插件 v${pluginVersion}`}>Skill 演练 · Mock</span> : embedded && headerActions)}
          </div>
        </div>
        <div className="workbench-view" id="deployment-workbench-view" hidden={workbench !== 'deployment'}>
          {skillMode && !skillTask ? <div className="empty" role="status">正在同步当前会话的部署任务…</div>
            : scenario === 'official' && official ? <OfficialPlan key={officialSelection} {...official} />
              : snapshot ? <DeploymentPanel snapshot={snapshot} destination={navigation.destination} navigationId={navigation.id} navigate={navigate}
                askAgent={askAgent} confirm={!skillMode && (embedded || activeJob) ? openApproval : undefined}
                demoLabel={example ? '演示数据' : activeJob ? '模拟部署任务' : undefined} />
                : <main className="deployment-panel" aria-labelledby="deployment-workbench-link">
                  <div className="panel-container"><div className="surface empty deployment-empty">
                    <Workflow size={22} aria-hidden="true" /><strong>暂无部署任务</strong>
                    <p>{embedded ? '在当前对话中发起部署，或查询官方方案。' : '输入部署需求，或查询官方方案。'}</p>
                  </div></div>
                </main>}
        </div>
        <div className="workbench-view" id="testing-workbench-view" hidden={workbench !== 'testing'}>
          <TestingPanel />
        </div>
      </div>
    </div>
    {officialRequest && <OfficialRequest onClose={() => setOfficialRequest(false)} onSubmit={(model, topology) => {
      setOfficialRequest(false)
      startOfficialLookup({ text: `部署 ${model}${topology ? `，${topology}` : ''}` }, model)
    }} />}
    {versionPrompt && <DocVersionChoice onClose={() => setVersionPrompt(undefined)} onSelect={chooseVersion} />}
    {choice && <OfficialChoice result={choice} onClose={() => setChoice(undefined)} onSelect={chooseOfficial} />}
    {embedded && <dialog className="surface approval-dialog analysis-dialog" ref={analysisDialog} aria-labelledby="analysis-title">
      <form method="dialog">
        <span className="summary-icon"><Sparkles size={21} /></span>
        <h2 id="analysis-title">{skillMode ? '部署日志证据' : '演示日志分析'}</h2>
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
          {executionReview ? <>
            {snapshot.plan.machines.map((machine) => <div key={machine.id}>
              <dt>{machine.hostname} · {machine.ip}</dt><dd>{assignedNpus.get(machine.id)?.size ?? 0} 张 NPU</dd>
            </div>)}
            <div><dt>将分发的脚本</dt><dd>{snapshot.plan.scripts.map((script) => script.name).join('、')}</dd></div>
          </> : <>
            <div><dt>目标机器</dt><dd>{snapshot.plan.machines.map((machine) => machine.hostname).join('、')}</dd></div>
            <div><dt>NPU 分配</dt><dd>{npuCount} 张</dd></div>
            {approvalStep === 'prepare'
              ? <><div><dt>模型权重</dt><dd>{snapshot.plan.parameters['模型权重目录']}</dd></div>
                <div><dt>容器镜像</dt><dd>{snapshot.plan.parameters['容器镜像']}</dd></div></>
              : <div><dt>部署脚本</dt><dd>{snapshot.plan.scripts.map((script) => script.name).join('、')}</dd></div>}
          </>}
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
