import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Clipboard, History, Pause, Play, ScrollText, Search, Sparkles, X } from 'lucide-react'
import type { AgentRequest, Log, LogFilter, Snapshot } from './model'
import { formatLogEvidence } from './model'
import { copyText } from './ui'
import { useLiveLogs, type LiveLogView } from './use-live-logs'

function Match({ text, query }: { text: string; query: string }) {
  if (!query) return text
  const index = text.toLowerCase().indexOf(query.toLowerCase())
  if (index < 0) return text
  return <>{text.slice(0, index)}<mark>{text.slice(index, index + query.length)}</mark>{text.slice(index + query.length)}</>
}

const emptyLogs: Log[] = []

export function Logs({ snapshot, initialFilter, askAgent, liveView }: {
  liveView?: LiveLogView
  snapshot?: Snapshot
  initialFilter?: LogFilter
  askAgent: (request: AgentRequest) => void
}) {
  const [filters, setFilters] = useState({
    machineId: '', componentId: '', level: '', scriptId: '', source: '', ...initialFilter,
  })
  const [query, setQuery] = useState('')
  const [history, setHistory] = useState(false)
  const [following, setFollowing] = useState(true)
  const [selected, setSelected] = useState<string[]>([])
  const [copyStatus, setCopyStatus] = useState('')
  const viewport = useRef<HTMLDivElement>(null)
  const live = useLiveLogs(liveView, history, filters.machineId)
  const plan = liveView ? undefined : snapshot?.plan
  const currentLogs = liveView ? live.logs : snapshot?.logs ?? emptyLogs
  const pastLogs = liveView ? emptyLogs : snapshot?.history ?? emptyLogs
  const machines = new Map(plan?.machines.map((m) => [m.id, m.hostname]))
  const components = new Map(plan?.components.map((c) => [c.id, c.name]))
  for (const entry of [...(liveView?.sources ?? []), ...pastLogs, ...currentLogs]) {
    if (!machines.has(entry.machineId)) machines.set(entry.machineId, entry.machineId)
    if (entry.componentId && !components.has(entry.componentId)) components.set(entry.componentId, entry.componentId)
  }
  const search = query.trim().toLowerCase()
  const filtered = useMemo(() => {
    const logs = history ? [...pastLogs, ...currentLogs] : currentLogs
    return logs.filter((log) =>
      (!filters.machineId || filters.machineId === log.machineId)
      && (!filters.componentId || filters.componentId === log.componentId)
      && (!filters.level || filters.level === (log.level ?? 'unknown'))
      && (!filters.scriptId || filters.scriptId === log.scriptId)
      && (!filters.source || filters.source === log.source)
      && (!search || formatLogEvidence(log).toLowerCase().includes(search)),
    ).sort((a, b) => a.time.localeCompare(b.time))
  }, [filters, history, search, pastLogs, currentLogs])
  const selectedLogs = filtered.filter((log) => selected.includes(log.id))

  useEffect(() => {
    const element = viewport.current
    if (following && !history && element) element.scrollTop = element.scrollHeight
  }, [filtered, following, history])

  function updateFilter(key: keyof LogFilter, value: string) {
    setFilters((previous) => ({ ...previous, [key]: value }))
    setSelected([])
    setCopyStatus('')
  }

  function rowLabel(log: Log) {
    return `选中 ${log.time} 的日志`
  }

  return <div className="tab-content">
    <header className="tab-page-heading">
      <div><h2>运行日志</h2>{liveView && <small role="status">{live.status} · {liveView.taskId}</small>}</div>
      <button className={`secondary-button ${history ? 'button-active' : ''}`} aria-pressed={history} onClick={() => {
        setHistory(!history)
        setSelected([])
        setCopyStatus('')
        if (viewport.current) viewport.current.scrollTop = 0
      }}><History size={16} />{history ? '返回近期日志' : '查看历史日志'}</button>
    </header>
    <section className="surface logs-workspace" aria-label="日志查看器">
      <div className="log-controls">
        <div className="log-filters">
          <label className="search-input"><Search size={16} /><input type="search" aria-label="搜索日志" placeholder="搜索日志关键词…" value={query} onChange={(event) => { setQuery(event.target.value); setSelected([]); setCopyStatus('') }} /></label>
          <select aria-label="按机器筛选" value={filters.machineId} onChange={(event) => updateFilter('machineId', event.target.value)}>
            <option value="">全部机器</option>
            {[...machines].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
          <select aria-label="按组件筛选" value={filters.componentId} onChange={(event) => updateFilter('componentId', event.target.value)}>
            <option value="">全部组件</option>
            {[...components].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
          <select aria-label="按级别筛选" value={filters.level} onChange={(event) => updateFilter('level', event.target.value)}>
            <option value="">全部级别</option>
            {['INFO', 'WARN', 'ERROR', 'DEBUG', 'CRITICAL'].map((level) => <option key={level}>{level}</option>)}
            <option value="unknown">未标级别</option>
          </select>
          <select aria-label="按日志来源筛选" value={filters.source} onChange={(event) => updateFilter('source', event.target.value)}>
            <option value="">全部来源</option>
            {['权重下载', '镜像拉取', '脚本分发', '脚本执行', '容器', '模型服务', '服务验证', ...(liveView ? ['日志采集'] : [])].map((item) => <option key={item}>{item}</option>)}
          </select>
        </div>
        {filters.scriptId && <button className="filter-tag" onClick={() => updateFilter('scriptId', '')}>
          {plan?.scripts.find((script) => script.id === filters.scriptId)?.name ?? filters.scriptId}<X size={13} />
        </button>}
      </div>
      {liveView && history && live.older !== undefined && <button className="text-button" disabled={live.loading} onClick={live.more}>加载更早日志</button>}
      <div className="log-toolbar">
        <div><ScrollText size={16} /><span>{filtered.length} 条日志{selectedLogs.length > 0 && ` · 已选 ${selectedLogs.length} 条`}</span></div>
        <div className="log-actions">
          <button className="text-button" aria-pressed={following} disabled={history} onClick={() => setFollowing(!following)}>{following ? <Pause size={14} /> : <Play size={14} />}{following ? '暂停滚动' : '恢复滚动'}</button>
          <button className="text-button" disabled={!filtered.length} onClick={async () => {
            try {
              await copyText((selectedLogs.length ? selectedLogs : filtered).map((log) => log.message).join('\n'))
              setCopyStatus('已复制')
            } catch { setCopyStatus('复制失败') }
          }}>{copyStatus === '已复制' ? <Check size={14} /> : <Clipboard size={14} />}<span aria-live="polite">{copyStatus || '复制原文'}</span></button>
          <button className="secondary-button analyze-button" disabled={!selectedLogs.length} onClick={() => askAgent({
            text: `分析选中的 ${selectedLogs.length} 条部署日志`, logs: selectedLogs, realTaskId: liveView?.taskId,
          })}><Sparkles size={14} />交给 Agent 分析</button>
        </div>
      </div>
      <div className="log-viewport" ref={viewport} tabIndex={0} aria-label="日志记录">
        {filtered.length ? <table className="log-table">
          <thead><tr><th><span className="sr-only">选择</span></th><th>时间</th><th>级别</th><th>机器</th><th>组件</th><th>来源</th><th>原始输出</th></tr></thead>
          <tbody>{filtered.map((log) => <tr key={log.id} className={`log-${log.level?.toLowerCase() ?? 'unknown'} ${selected.includes(log.id) ? 'selected' : ''}`}>
            <td><input type="checkbox" aria-label={rowLabel(log)} checked={selected.includes(log.id)} onChange={(event) => {
              setSelected((items) => event.target.checked ? [...items, log.id] : items.filter((id) => id !== log.id))
              setCopyStatus('')
            }} /></td>
            <td title={log.time}>{liveView ? log.time.slice(11, 23) + 'Z' : log.time}</td><td><span className="log-level">{log.level ?? '—'}</span></td>
            <td className="log-machine"><Match text={machines.get(log.machineId) ?? log.machineId} query={search} /></td>
            <td>{components.get(log.componentId ?? '') ?? '—'}</td>
            <td>{log.source}<small>{log.stream}</small></td>
            <td><pre className="log-output"><Match text={log.message} query={search} /></pre></td>
          </tr>)}</tbody>
        </table> : <div className="empty"><Search size={22} />{currentLogs.length || history ? '没有符合条件的日志' : '暂无部署日志'}</div>}
      </div>
    </section>
  </div>
}
