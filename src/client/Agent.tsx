import { useEffect, useRef, useState } from 'react'
import { ArrowRight, ArrowUp, Check, ChevronRight, Command, FileText, Plus, Server, Sparkles, TriangleAlert } from 'lucide-react'
import type { AgentRequest, Destination, Snapshot } from './model'
import { formatLogEvidence } from './model'

export interface Message {
  request: AgentRequest
  response: string
}

export function Agent({ snapshot, messages, initialPrompt, send, reset, navigate, confirm }: {
  snapshot?: Snapshot
  messages: Message[]
  initialPrompt: string | null
  send: (request: AgentRequest) => void
  reset: () => void
  navigate: (destination: Destination) => void
  confirm: () => void
}) {
  const [draft, setDraft] = useState('')
  const chat = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const incident = snapshot?.runtime.incidents[0]

  useEffect(() => {
    if (messages.length) {
      const element = chat.current
      if (element) element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' })
    }
  }, [messages.length])

  function submit() {
    const message = draft.trim()
    if (!message) return
    send({ text: message })
    setDraft('')
  }

  return <aside className="agent-panel" aria-labelledby="agent-title">
    <header className="agent-header">
      <div className="agent-avatar"><Sparkles size={16} /></div>
      <div><h2 id="agent-title">部署助手</h2><p>Deployment Agent</p></div>
      <button aria-label="新建演示对话" title="新建对话" className="icon-button new-chat" onClick={() => {
        reset()
        setDraft('')
        input.current?.focus()
      }}><Plus size={19} /></button>
    </header>
    <div className="chat-scroll" ref={chat} role="log" aria-label="Agent 对话">
      {initialPrompt && snapshot ? <>
        <div className="chat-time"><span />12 月 1 日 09:42<span /></div>
        <div className="user-message">{initialPrompt}</div>
        <div className="assistant-message">
          <div className="speaker"><span className="mini-avatar"><Sparkles size={13} /></span><strong>部署助手</strong></div>
          <p>{snapshot.plan.mode === '单实例'
            ? '单实例方案已生成。请先审阅目标机器、NPU 分配和启动脚本。'
            : `已解析部署需求。我将检查目标机器环境，并按 ${snapshot.plan.mode} + ${snapshot.plan.connector} 生成部署方案。`}</p>
          <div className="tool-events">
            <button onClick={() => navigate({ tab: 'overview', section: 'plan-references' })}><FileText size={15} /><span>检索 vLLM Ascend 部署文档</span><Check size={14} /></button>
            <button onClick={() => navigate({ tab: 'monitoring' })}><Server size={15} /><span>检测 {snapshot.plan.machines.map((machine) => machine.hostname).join(' / ')}</span><Check size={14} /></button>
          </div>
          <button className="chat-plan" onClick={() => navigate({ tab: 'overview', section: 'topology' })}>
            <span className="chat-plan-icon"><FileText size={17} /></span>
            <span><strong>部署方案 {snapshot.plan.version}</strong><small>{snapshot.plan.machines.length} 台机器 · {snapshot.plan.components.length} 个组件</small></span>
            <ChevronRight size={16} />
          </button>
        </div>
        {incident && <div className="assistant-message followup">
          <div className="speaker"><span className="mini-avatar"><Sparkles size={13} /></span><strong>部署助手</strong></div>
          <p>Decode 的健康检查已经通过。推理验证中，来自 Prefill 2 的 KV Cache 传输出现超时。</p>
          <button className="chat-incident" onClick={() => navigate({ tab: 'logs', filter: { componentId: incident.componentId } })}>
            <TriangleAlert size={15} /><span>{incident.title}</span><ArrowRight size={14} />
          </button>
        </div>}
        {snapshot.runtime.status === 'approval' && <button className="secondary-button approval-action" onClick={confirm}><Check size={16} />确认演示方案</button>}
      </> : !messages.length && <div className="chat-empty"><span className="summary-icon"><Sparkles size={22} /></span><strong>新的部署对话</strong><p>输入部署需求，或从右侧工作台提交日志供 Agent 分析。</p></div>}
      {messages.map(({ request, response }, index) => <div className="message-pair" key={index}>
        <div className="user-message">{request.text}
          {!!request.logs?.length && <details className="attached-logs">
            <summary>附带 {request.logs.length} 条日志</summary>
            <pre>{request.logs.map(formatLogEvidence).join('\n\n')}</pre>
          </details>}
        </div>
        <div className="assistant-message"><div className="speaker"><span className="mini-avatar"><Sparkles size={13} /></span><strong>部署助手</strong></div><p>{response}</p></div>
      </div>)}
    </div>
    <div className="composer-dock">
      {snapshot && <div className="quick-actions">
        <button onClick={() => send({ text: '查看当前部署进度' })}>查看部署进度<ArrowRight size={12} /></button>
        <button onClick={() => navigate({ tab: 'scripts' })}>审阅脚本<ArrowRight size={12} /></button>
      </div>}
      <form className="composer" onSubmit={(event) => { event.preventDefault(); submit() }}>
        <textarea ref={input} aria-label="给部署助手发消息" placeholder="描述你的部署需求…" rows={2} value={draft} onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.key !== 'Enter' || event.shiftKey) return
            event.preventDefault()
            submit()
          }} />
        <div className="composer-footer">
          <span><Command size={12} /> Agent 对话</span>
          <button className="send-button" disabled={!draft.trim()} aria-label="发送消息" type="submit"><ArrowUp size={18} strokeWidth={2.5} /></button>
        </div>
      </form>
    </div>
  </aside>
}
