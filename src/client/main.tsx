import { StrictMode, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Braces, ChevronRight, Clipboard, FlaskConical, PanelLeft, PanelLeftClose, Sparkles, Workflow } from 'lucide-react'
import { Agent, type Message } from './Agent'
import { DeploymentPanel } from './DeploymentPanel'
import { demoReply, initialPrompt, scenarios, type Scenario } from './demo'
import type { AgentRequest, Destination, Snapshot } from './model'
import { formatLog } from './model'
import { copyText } from './ui'
import './styles.css'

function App({ embedded }: { embedded: boolean }) {
  const [scenario, setScenario] = useState<Scenario>('running')
  const [preview, setPreview] = useState<Snapshot>()
  const [messages, setMessages] = useState<Message[]>([])
  const [showExample, setShowExample] = useState(true)
  const [agentOpen, setAgentOpen] = useState(() => !embedded && !matchMedia('(max-width: 850px)').matches)
  const [navigation, setNavigation] = useState<{ destination: Destination; id: number }>({ destination: { tab: 'overview' }, id: 0 })
  const [analysis, setAnalysis] = useState<Message>()
  const [copyStatus, setCopyStatus] = useState('')
  const approval = useRef<HTMLDialogElement>(null)
  const analysisDialog = useRef<HTMLDialogElement>(null)
  const snapshot = preview ?? scenarios[scenario].snapshot

  function navigate(destination: Destination) {
    setNavigation((current) => ({ destination, id: current.id + 1 }))
    if (!embedded && matchMedia('(max-width: 850px)').matches) setAgentOpen(false)
  }

  function askAgent(request: AgentRequest) {
    const message = { request, response: demoReply(request, snapshot) }
    if (embedded) {
      setAnalysis(message)
      setCopyStatus('')
      analysisDialog.current?.showModal()
    } else {
      setMessages((current) => [...current, message])
      setAgentOpen(true)
    }
  }

  function confirmPlan() {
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

  const scenarioSwitch = <label className="demo-switch" title="切换演示部署方案">
    <FlaskConical size={14} /><span>演示模式</span>
    <select aria-label="切换演示场景" value={scenario} onChange={(event) => {
      setScenario(event.target.value as Scenario)
      setPreview(undefined)
      setShowExample(true)
      setMessages([])
      navigate({ tab: 'overview' })
    }}>
      {Object.entries(scenarios).map(([id, item]) => <option key={id} value={id}>{item.title}</option>)}
    </select>
  </label>
  const openApproval = () => approval.current?.showModal()
  const analysisEvidence = analysis?.request.logs?.map(formatLog).join('\n')

  return <div className={`app ${embedded ? 'app-embedded' : agentOpen ? 'with-agent' : 'without-agent'}`}>
    {!embedded && <header className="app-bar">
      <div className="brand">
        <span className="brand-icon"><Workflow size={19} strokeWidth={2.25} /></span>
        <strong>DSH</strong><ChevronRight className="breadcrumb" size={15} /><span>模型部署</span>
      </div>
      <div className="app-actions">
        {scenarioSwitch}
        <button type="button" className="icon-button panel-toggle" aria-label={agentOpen ? '收起部署助手' : '打开部署助手'} aria-expanded={agentOpen} title={agentOpen ? '收起部署助手' : '打开部署助手'} onClick={() => setAgentOpen(!agentOpen)}>
          {agentOpen ? <PanelLeftClose size={18} /> : <PanelLeft size={18} />}
        </button>
      </div>
    </header>}
    <div className="app-body">
      {agentOpen && <Agent key={scenario} snapshot={snapshot} messages={messages} initialPrompt={showExample
        ? scenario === 'running' ? initialPrompt : '帮我在 node-01 上部署 DeepSeek-V4.1-Flash，使用 vLLM Ascend 单实例部署。'
        : null} send={askAgent} reset={() => { setMessages([]); setShowExample(false) }}
        navigate={navigate} confirm={openApproval} />}
      <DeploymentPanel snapshot={snapshot} destination={navigation.destination} navigationId={navigation.id} navigate={navigate}
        askAgent={askAgent} headerActions={embedded ? scenarioSwitch : undefined} confirm={embedded ? openApproval : undefined} />
    </div>
    {embedded && <dialog className="surface approval-dialog analysis-dialog" ref={analysisDialog} aria-labelledby="analysis-title">
      <form method="dialog">
        <span className="summary-icon"><Sparkles size={21} /></span>
        <h2 id="analysis-title">演示日志分析</h2>
        <p>{analysis?.response}</p>
        {analysisEvidence && <details>
          <summary>查看 {analysis?.request.logs?.length} 条日志证据</summary>
          <pre>{analysisEvidence}</pre>
        </details>}
        <footer>
          {analysis && <button type="button" className="secondary-button" onClick={async () => {
            try {
              await copyText([analysis.request.text, analysisEvidence].filter(Boolean).join('\n\n'))
              setCopyStatus('已复制')
            } catch {
              setCopyStatus('复制失败')
            }
          }}><Clipboard size={14} /><span aria-live="polite">{copyStatus || '复制分析请求'}</span></button>}
          <button className="primary-button" autoFocus>完成</button>
        </footer>
      </form>
    </dialog>}
    <dialog className="surface approval-dialog" ref={approval} aria-labelledby="approval-title">
      <form method="dialog" onSubmit={(event) => {
        const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null
        if (submitter?.value === 'confirm') confirmPlan()
      }}>
        <span className="summary-icon"><Braces size={23} /></span>
        <h2 id="approval-title">确认演示部署方案</h2>
        <p>{snapshot.plan.model} · {snapshot.plan.version}</p>
        <dl className="detail-grid">
          <div><dt>目标机器</dt><dd>{snapshot.plan.machines.map((machine) => machine.hostname).join('、')}</dd></div>
          <div><dt>NPU 分配</dt><dd>{Object.values(snapshot.plan.components.reduce<Record<string, Set<number>>>((byMachine, component) => {
            for (const placement of component.placements) {
              const deviceIds = byMachine[placement.machineId] ??= new Set()
              for (const device of placement.devices) deviceIds.add(device)
            }
            return byMachine
          }, {})).reduce((count, devices) => count + devices.size, 0)} 张</dd></div>
          <div><dt>部署脚本</dt><dd>{snapshot.plan.scripts.map((script) => script.name).join('、')}</dd></div>
        </dl>
        <p>此操作仅记录演示方案的确认状态。</p>
        <footer><button className="secondary-button" value="cancel">取消</button><button className="primary-button" value="confirm">确认方案</button></footer>
      </form>
    </dialog>
  </div>
}

const embedded = new URLSearchParams(window.location.search).get('embedded') === '1'
createRoot(document.getElementById('root')!).render(<StrictMode><App embedded={embedded} /></StrictMode>)
