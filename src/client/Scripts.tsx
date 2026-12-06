import { useEffect, useState, type ReactNode } from 'react'
import { ArrowRight, ArrowUpRight, Check, ChevronDown, ChevronRight, Clipboard, FileCode2 } from 'lucide-react'
import { scriptLocationLabel, type DeploymentPlan, type Destination, type Script } from './model'
import { copyText } from './ui'
import { orderedRuns, RunList, RunLoadStatus } from './DeploymentRuns'
import type { DeploymentRuns } from './use-deployment-runs'
import type { MachineLabel } from './machine-name.js'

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

export function Scripts({ plan, localScripts, scriptPreparation, initialScriptId, navigate, runMonitor, olderScripts, labelMachine }: {
  plan: DeploymentPlan
  localScripts: Script[]
  scriptPreparation?: ReactNode
  initialScriptId?: string
  navigate: (destination: Destination) => void
  runMonitor: DeploymentRuns
  olderScripts?: boolean
  labelMachine: MachineLabel
}) {
  const [scriptId, setScriptId] = useState(initialScriptId)
  const [versionId, setVersionId] = useState('')
  const [copyStatus, setCopyStatus] = useState('')
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [historyError, setHistoryError] = useState('')
  const [preparationLoaded, setPreparationLoaded] = useState(false)
  const scripts = [...plan.scripts, ...localScripts]
  const script = scripts.find((item) => item.id === scriptId) ?? scripts[0]
  const runs = orderedRuns(runMonitor.runs)
  const version = script?.versions.find((item) => item.id === versionId) ?? script?.versions[0]
  const document = version?.document ?? script?.document
  const targets = (item: Script) => item.singleNode ? item.singleNode.endpoint : item.machineIds.map(labelMachine).join('、')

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
    {scriptPreparation && <details className="disclosure" onToggle={(event) => {
      if (event.target === event.currentTarget && event.currentTarget.open) setPreparationLoaded(true)
    }}>
      <summary>从文档配置脚本 <ChevronDown size={15} aria-hidden="true" /></summary>
      {preparationLoaded && <div className="disclosure-content">{scriptPreparation}</div>}
    </details>}
    <section className="surface" aria-labelledby="script-runs-title">
      <header className="card-header"><h3 id="script-runs-title">脚本执行记录</h3></header>
      <div className="progress-content">
        <RunLoadStatus view={runMonitor} />
        {runs.length ? <RunList runs={runs} sampledAt={runMonitor.sampledAt} navigate={navigate} labelMachine={labelMachine} />
          : runMonitor.sampledAt !== undefined && <p className="run-notice">暂无真实脚本执行记录。</p>}
      </div>
    </section>
    <section className="surface script-workspace" id="script-files" tabIndex={-1}>
      <aside className="script-list" aria-label="脚本列表">
        <div className="list-heading"><FileCode2 size={17} /><strong>脚本文件</strong><span>{scripts.length}</span></div>
        {!scripts.length && <p className="slot-empty">暂无部署脚本</p>}
        {scripts.map((item) => {
          const component = plan.components.find((component) => component.id === item.componentId)
          return <button className={`script-item ${item.id === script?.id ? 'selected' : ''}`} key={item.id} aria-pressed={item.id === script?.id} onClick={() => {
            setScriptId(item.id)
            setVersionId('')
            setCopyStatus('')
          }}>
            <span><FileCode2 size={16} /><b className="mono">{item.name}</b><ChevronRight size={13} /></span>
            {item.versions[0]?.document || item.document ? <small>{(item.versions[0]?.document ?? item.document)?.title}</small> : item.localPath ? <small>{item.localPath}</small> : <>
              <small>{component ? `${component.role} · ` : ''}{targets(item)}</small>
              <small>{item.singleNode ? '单机部署 · 脚本预览' : scriptLocationLabel(item)}</small>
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
          <div><h3 className="mono">{script?.name ?? '脚本预览'}</h3>
            {document && <a className="text-button" href={document.url} target="_blank" rel="noreferrer">查看原文章节 <ArrowUpRight size={13} /></a>}
            {(script?.localPath || !document) && <small>{script?.localPath ?? (script ? `${targets(script)} · ${scriptLocationLabel(script)}` : '暂无选中脚本')}</small>}
            {script?.singleNode && <div className="muted" style={{ overflowWrap: 'anywhere' }}>
              <div>计划写入：<span className="mono">{script.remotePath}</span></div>
              <div>SHA-256：<span className="mono">{script.singleNode.sha256}</span></div>
            </div>}
          </div>
          <div className="code-actions">
            <label className="sr-only" htmlFor="script-version">脚本版本</label>
            <select id="script-version" value={version?.id ?? ''} disabled={!version} onChange={(event) => {
              setVersionId(event.target.value)
              setCopyStatus('')
            }}>
              {!version && <option value="">暂无版本</option>}
              {script?.versions.map((item, index, versions) => <option key={item.id} value={item.id}>
                {script.singleNode ? '生成版本' : item.document ? `官方片段 · 版本 ${versions.length - index}` : script.document ? '配置预览'
                  : script.localPath ? `版本 ${versions.length - index}${index === 0 ? '（最新）' : ''}` : item.id}
              </option>)}
            </select>
            <button className="secondary-button" disabled={!version} onClick={async () => {
              if (!version) return
              try { await copyText(version.body); setCopyStatus('已复制') } catch { setCopyStatus('复制失败') }
            }}>{copyStatus === '已复制' ? <Check size={14} /> : <Clipboard size={14} />}<span aria-live="polite">{copyStatus || '复制脚本'}</span></button>
          </div>
        </header>
        {Boolean(version?.changes?.length) && <details className="disclosure">
          <summary>参数替换（{version?.changes?.length} 处）</summary>
          <ul>{version?.changes?.map(({ line, from, to }, index) => <li key={`${line}:${index}`}>
            第 {line} 行 <code>{from}</code> → <code>{to}</code>
          </li>)}</ul>
        </details>}
        <div className="code-scroll" tabIndex={0} aria-label="脚本内容">
          {version ? <pre><code>{version.body.split(/\n(?!$)/).map((line, index) => (
            <span className="code-line" key={index}><span className="line-number" aria-hidden="true">{index + 1}</span><span><HighlightedLine line={line.replace(/\n$/, '')} />{'\n'}</span></span>
          ))}</code></pre> : <p className="slot-empty">暂无脚本内容</p>}
        </div>
        <footer className="code-footer">
          <span className="muted">{script?.singleNode ? '预览不会上传或执行。部署须在当前对话完成审批。' : '脚本预览'}</span>
          <span>
            <button className="text-button" disabled={!script?.componentId} onClick={() => navigate({ tab: 'logs', filter: { componentId: script?.componentId, source: '模型服务' } })}>服务日志<ArrowRight size={13} /></button>
          </span>
        </footer>
      </div>
    </section>
  </div>
}
