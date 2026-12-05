import { useEffect, useState } from 'react'
import { ArrowRight, Check, ChevronRight, Clipboard, FileCode2, ScrollText } from 'lucide-react'
import { scriptLocationLabel, type DeploymentPlan, type Destination, type Script, type ScriptExecution } from './model'
import { Badge, copyText } from './ui'
import { orderedRuns, RunList, RunLoadStatus } from './DeploymentRuns'
import type { DeploymentRuns } from './use-deployment-runs'

function HighlightedLine({ line }: { line: string }) {
  const tokens = line.match(/#[^\n]*|"[^"]*"|'[^']*'|\$[a-zA-Z_][\w]*|--[\w-]+|\b(?:set|exec|test|echo|if|then|fi|curl|docker|vllm|npu-smi)\b|\d+|[^ "'#$\w-]+|[\w-]+|./g) ?? []
  return <>{tokens.map((token, index) => {
    let style = ''
    if (token.startsWith('#')) style = 'comment'
    else if (/^["']/.test(token)) style = 'string'
    else if (token.startsWith('--')) style = 'option'
    else if (/^\d+$/.test(token)) style = 'number'
    else if (/^(set|exec|test|echo|if|then|fi|curl|docker|vllm|npu-smi)$/.test(token)) style = 'command'
    return style ? <span key={index} className={`syntax-${style}`}>{token}</span> : token
  })}</>
}

export function Scripts({ plan, localScripts, executions, initialScriptId, navigate, runMonitor, mock, olderScripts }: {
  plan: DeploymentPlan
  localScripts: Script[]
  executions: Record<string, ScriptExecution>
  initialScriptId?: string
  navigate: (destination: Destination) => void
  runMonitor: DeploymentRuns
  mock: boolean
  olderScripts?: boolean
}) {
  const [scriptId, setScriptId] = useState(initialScriptId)
  const [versionId, setVersionId] = useState('')
  const [copyStatus, setCopyStatus] = useState('')
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [historyError, setHistoryError] = useState('')
  const scripts = [...localScripts, ...plan.scripts]
  const script = scripts.find((item) => item.id === scriptId) ?? scripts[0]
  const execution = script ? executions[script.id] : undefined
  const runs = orderedRuns(runMonitor.runs)
  const version = script?.versions.find((item) => item.id === versionId) ?? script?.versions[0]

  useEffect(() => {
    function receive(event: MessageEvent) {
      if (event.origin !== window.location.origin || event.source !== window.parent
        || event.data?.type !== 'model-deployment:older-scripts-result') return
      setLoadingOlder(false)
      setHistoryError(typeof event.data.error === 'string' ? event.data.error : '')
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [])

  return <div className="tab-content">
    <header className="tab-page-heading"><h2>部署脚本</h2></header>
    {(!mock || runMonitor.state !== 'untracked') && <section className="surface" aria-labelledby="script-runs-title">
      <header className="card-header"><h3 id="script-runs-title">脚本执行记录</h3></header>
      <div className="progress-content">
        <RunLoadStatus view={runMonitor} />
        {runs.length ? <RunList runs={runs} sampledAt={runMonitor.sampledAt} navigate={navigate} />
          : runMonitor.sampledAt !== undefined && <p className="run-notice">暂无真实脚本执行记录。</p>}
      </div>
    </section>}
    <section className="surface script-workspace">
      <aside className="script-list" aria-label="脚本列表">
        <div className="list-heading"><FileCode2 size={17} /><strong>脚本文件</strong><span>{scripts.length}</span></div>
        {!scripts.length && <p className="slot-empty">暂无部署脚本</p>}
        {scripts.map((item) => {
          const status = executions[item.id]
          const component = plan.components.find((component) => component.id === item.componentId)
          return <button className={`script-item ${item.id === script?.id ? 'selected' : ''}`} key={item.id} aria-pressed={item.id === script?.id} onClick={() => {
            setScriptId(item.id)
            setVersionId('')
            setCopyStatus('')
          }}>
            <span><FileCode2 size={16} /><b className="mono">{item.name}</b><ChevronRight size={13} /></span>
            {item.localPath ? <small>{item.localPath}</small> : <>
              <small>{component ? `${component.name} · ` : ''}{item.machineIds.join('、')}</small>
              <small>{scriptLocationLabel(item)}</small>
              {mock && <span className="script-item-badges"><Badge status={status?.distributed ? 'success' : 'pending'}>{status?.distributed ? '已分发' : '待分发'}</Badge><Badge status={status?.status ?? 'pending'} /></span>}
            </>}
          </button>
        })}
        {olderScripts && <button className="text-button" disabled={loadingOlder} onClick={() => {
          setLoadingOlder(true)
          setHistoryError('')
          window.parent.postMessage({ type: 'model-deployment:older-scripts' }, window.location.origin)
        }}>{loadingOlder ? '正在加载…' : '加载更早的脚本记录'}</button>}
        {historyError && <p className="slot-empty" role="status">{historyError}</p>}
      </aside>
      <div className="code-workspace">
        <header className="code-header">
          <div><h3 className="mono">{script?.name ?? '脚本预览'}</h3><small>{script?.localPath ?? (script ? `${script.machineIds.join('、')} · ${scriptLocationLabel(script)}` : '暂无选中脚本')}</small></div>
          <div className="code-actions">
            <label className="sr-only" htmlFor="script-version">脚本版本</label>
            <select id="script-version" value={version?.id ?? ''} disabled={!version} onChange={(event) => {
              setVersionId(event.target.value)
              setCopyStatus('')
            }}>
              {!version && <option value="">暂无版本</option>}
              {script?.versions.map((item, index, versions) => <option key={item.id} value={item.id}>
                {script.localPath ? `版本 ${versions.length - index}${index === 0 ? '（最新）' : ''}` : item.id}
              </option>)}
            </select>
            <button className="secondary-button" disabled={!version} onClick={async () => {
              if (!version) return
              try { await copyText(version.body); setCopyStatus('已复制') } catch { setCopyStatus('复制失败') }
            }}>{copyStatus === '已复制' ? <Check size={14} /> : <Clipboard size={14} />}<span aria-live="polite">{copyStatus || '复制脚本'}</span></button>
          </div>
        </header>
        <div className="code-scroll" tabIndex={0} aria-label="脚本内容">
          {version ? <pre><code>{version.body.trimEnd().split('\n').map((line, index) => (
            <span className="code-line" key={index}><span className="line-number" aria-hidden="true">{index + 1}</span><span><HighlightedLine line={line} />{'\n'}</span></span>
          ))}</code></pre> : <p className="slot-empty">暂无脚本内容</p>}
        </div>
        <footer className="code-footer">
          {mock ? <span><Badge status={execution?.status ?? 'pending'} /><span className="muted">最近退出码 <code>{execution?.exitCode ?? '—'}</code></span></span>
            : <span className="muted">脚本预览不代表已执行</span>}
          <span>
            {mock && <button className="text-button" disabled={!script || Boolean(script.localPath)} onClick={() => navigate({ tab: 'logs', filter: { scriptId: script?.id } })}><ScrollText size={15} />演练执行日志<ArrowRight size={13} /></button>}
            <button className="text-button" disabled={!script?.componentId} onClick={() => navigate({ tab: 'logs', filter: { componentId: script?.componentId, source: '模型服务' } })}>服务日志<ArrowRight size={13} /></button>
          </span>
        </footer>
      </div>
    </section>
  </div>
}
