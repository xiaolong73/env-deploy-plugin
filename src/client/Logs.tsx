import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Clipboard, History, Pause, Play, ScrollText, Search, Sparkles, X } from 'lucide-react'
import type { AgentRequest, DeploymentPlan, Log, LogFilter } from './model'
import { formatLogEvidence } from './model'
import { copyText } from './ui'
import { useLiveLogs, type LiveLogView } from './use-live-logs'
import { runKindLabel, runLoadMessage } from './DeploymentRuns'
import type { DeploymentRuns } from './use-deployment-runs'
import { RunLogTerminal } from './RunLogTerminal'
import type { MachineLabel } from './machine-name.js'

function Match({ text, query }: { text: string; query: string }) {
  if (!query) return text
  const index = text.toLowerCase().indexOf(query.toLowerCase())
  if (index < 0) return text
  return <>{text.slice(0, index)}<mark>{text.slice(index, index + query.length)}</mark>{text.slice(index + query.length)}</>
}

type LogMode = 'runs' | 'service'

interface LogsProps {
  liveView?: LiveLogView
  plan?: DeploymentPlan
  initialFilter?: LogFilter
  askAgent: (request: AgentRequest) => void
  labelMachine: MachineLabel
}

export function Logs({ initialMode, runMonitor, ...props }: LogsProps & {
  initialMode?: LogMode
  runMonitor: DeploymentRuns
}) {
  const [choice, setChoice] = useState<LogMode>()
  const mode = choice ?? initialMode ?? (runMonitor.state !== 'untracked' ? 'runs' : 'service')
  const { initialFilter, liveView, plan, askAgent, labelMachine } = props
  const directRun = initialMode === 'runs' ? initialFilter?.componentId : undefined
  const eventOnly = runMonitor.runs.length > 0 && runMonitor.runs.every((run) => run.kind === 'deployment')
  const [preferredView, setRunView] = useState<'list' | 'terminal'>()
  const runView = eventOnly ? 'list' : preferredView ?? (directRun ? 'terminal' : 'list')
  return <div className="tab-content">
    <div className="log-mode-switch" role="group" aria-label="选择日志类型">
      <button type="button" className="secondary-button" aria-pressed={mode === 'runs'} onClick={() => setChoice('runs')}>部署执行日志</button>
      <button type="button" className="secondary-button" aria-pressed={mode === 'service'} onClick={() => setChoice('service')}>服务日志</button>
    </div>
    {mode === 'runs' && !eventOnly && <div className="log-mode-switch" role="group" aria-label="执行日志视图">
      <button type="button" className="secondary-button" aria-pressed={runView === 'list'} onClick={() => setRunView('list')}>列表</button>
      <button type="button" className="secondary-button" aria-pressed={runView === 'terminal'} onClick={() => setRunView('terminal')}>终端原文</button>
    </div>}
    {mode === 'runs' && runView === 'terminal' ? <RunLogTerminal view={runMonitor} initialFilter={initialMode === 'runs' ? initialFilter : undefined} labelMachine={labelMachine} />
      : <LogViewer key={`${mode}:${mode === 'service' ? liveView?.taskId ?? plan?.id ?? '' : ''}`}
      askAgent={askAgent} plan={mode === 'service' && !liveView ? plan : undefined} liveView={mode === 'service' ? liveView : undefined}
      runMonitor={mode === 'runs' ? runMonitor : undefined} initialFilter={mode === (initialMode ?? mode) ? initialFilter : undefined}
      labelMachine={labelMachine} />}
  </div>
}

function LogViewer({ plan, initialFilter, askAgent, liveView, runMonitor, labelMachine }: LogsProps & { runMonitor?: DeploymentRuns }) {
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
  const currentLogs = runMonitor?.logs ?? live.logs
  const machines = useMemo(() => {
    const names = new Map(plan?.machines.map(({ id }) => [id, labelMachine(id)]))
    for (const { target } of runMonitor?.runs ?? []) names.set(target, labelMachine(target))
    for (const { machineId, target } of liveView?.sources ?? []) names.set(machineId, labelMachine(target ?? machineId))
    for (const { machineId } of currentLogs) {
      if (!names.has(machineId)) names.set(machineId, labelMachine(machineId))
    }
    return names
  }, [plan, labelMachine, runMonitor, liveView, currentLogs])
  const components = new Map(plan?.components.map((c) => [c.id, c.name]))
  const status = runMonitor ? runLoadMessage(runMonitor) : liveView ? `${live.status} · ${liveView.taskId}` : ''
  for (const run of runMonitor?.runs ?? []) {
    components.set(run.id, run.id)
  }
  if (filters.componentId && !components.has(filters.componentId)) components.set(filters.componentId, filters.componentId)
  for (const entry of [...(liveView?.sources ?? []), ...currentLogs]) {
    if (entry.componentId && !components.has(entry.componentId)) components.set(entry.componentId, entry.componentId)
  }
  const search = query.trim().toLowerCase()
  const filtered = useMemo(() => currentLogs.filter((log) =>
      (!filters.machineId || filters.machineId === log.machineId)
      && (!filters.componentId || filters.componentId === log.componentId)
      && (!filters.level || filters.level === (log.level ?? 'unknown'))
      && (!filters.scriptId || filters.scriptId === log.scriptId)
      && (!filters.source || filters.source === log.source)
      && (!search || formatLogEvidence(log).toLowerCase().includes(search) || machines.get(log.machineId)?.toLowerCase().includes(search)),
    ).sort((a, b) => a.time.localeCompare(b.time)), [filters, search, currentLogs, machines])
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
      <div><h2>{runMonitor ? '部署执行日志' : '服务日志'}</h2>{status && <small role="status">{status}</small>}
        {runMonitor && <p className="run-notice">{runMonitor.runs.some((run) => run.kind === 'deployment') ? '这里显示部署阶段事件。选中相关记录后，可交给 Agent 分析。' : '每次执行仅显示最近 60 条输出，不是完整归档。'}</p>}</div>
      {!runMonitor && <button className={`secondary-button ${history ? 'button-active' : ''}`} aria-pressed={history} onClick={() => {
        setHistory(!history)
        setSelected([])
        setCopyStatus('')
        if (viewport.current) viewport.current.scrollTop = 0
      }}><History size={16} />{history ? '返回近期日志' : '查看历史日志'}</button>}
    </header>
    <section className="surface logs-workspace" aria-label="日志查看器">
      <div className="log-controls">
        <div className="log-filters">
          <label className="search-input"><Search size={16} /><input type="search" aria-label="搜索日志" placeholder="搜索日志关键词…" value={query} onChange={(event) => { setQuery(event.target.value); setSelected([]); setCopyStatus('') }} /></label>
          <select aria-label="按机器筛选" value={filters.machineId} onChange={(event) => updateFilter('machineId', event.target.value)}>
            <option value="">全部机器</option>
            {[...machines].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
          <select aria-label={runMonitor ? '按执行 ID 筛选' : '按组件筛选'} value={filters.componentId} onChange={(event) => updateFilter('componentId', event.target.value)}>
            <option value="">{runMonitor ? '全部执行' : '全部组件'}</option>
            {[...components].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
          <select aria-label="按级别筛选" value={filters.level} onChange={(event) => updateFilter('level', event.target.value)}>
            <option value="">全部级别</option>
            {['INFO', 'WARN', 'ERROR', 'DEBUG', 'CRITICAL'].map((level) => <option key={level}>{level}</option>)}
            <option value="unknown">未标级别</option>
          </select>
          <select aria-label="按日志来源筛选" value={filters.source} onChange={(event) => updateFilter('source', event.target.value)}>
            <option value="">全部来源</option>
            {(runMonitor ? Object.values(runKindLabel) : ['权重下载', '镜像拉取', '脚本分发', '脚本执行', '容器', '模型服务', '服务验证', ...(liveView ? ['日志采集'] : [])]).map((item) => <option key={item}>{item}</option>)}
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
            text: `分析选中的 ${selectedLogs.length} 条部署日志`, logs: selectedLogs, realTaskId: liveView?.taskId, realScriptLogs: Boolean(runMonitor),
          })}><Sparkles size={14} />交给 Agent 分析</button>
        </div>
      </div>
      <div className="log-viewport" ref={viewport} tabIndex={0} aria-label="日志记录">
        {filtered.length ? <table className="log-table">
          <thead><tr><th><span className="sr-only">选择</span></th><th>时间</th><th>级别</th><th>机器</th><th>{runMonitor ? '执行 ID' : '组件'}</th><th>来源</th><th>原始输出</th></tr></thead>
          <tbody>{filtered.map((log) => <tr key={log.id} className={`log-${log.level?.toLowerCase() ?? 'unknown'} ${selected.includes(log.id) ? 'selected' : ''}`}>
            <td><input type="checkbox" aria-label={rowLabel(log)} checked={selected.includes(log.id)} onChange={(event) => {
              setSelected((items) => event.target.checked ? [...items, log.id] : items.filter((id) => id !== log.id))
              setCopyStatus('')
            }} /></td>
            <td title={log.time}>{log.time.slice(11, 23) + 'Z'}</td><td><span className="log-level">{log.level ?? '—'}</span></td>
            <td className="log-machine"><Match text={machines.get(log.machineId) ?? log.machineId} query={search} /></td>
            <td>{components.get(log.componentId ?? '') ?? '—'}</td>
            <td>{log.source}<small>{log.stream}</small></td>
            <td><pre className="log-output"><Match text={log.message} query={search} /></pre></td>
          </tr>)}</tbody>
        </table> : <div className="empty"><Search size={22} />{runMonitor?.state === 'loading' ? '正在读取日志…'
          : runMonitor?.state === 'error' && runMonitor.sampledAt === undefined ? '暂无法显示日志'
            : currentLogs.length || history ? '没有符合条件的日志' : runMonitor ? '暂无执行输出' : '暂无服务日志'}</div>}
      </div>
    </section>
  </div>
}
