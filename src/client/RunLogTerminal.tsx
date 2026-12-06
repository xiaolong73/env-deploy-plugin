import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Clipboard, Pause, Play, Terminal } from 'lucide-react'
import { orderedRuns, runKindLabel, runLoadMessage, RunStatusBadge } from './DeploymentRuns'
import { terminalRows, terminalText, type LogStream } from './log-terminal'
import type { LogFilter } from './model'
import type { DeploymentRuns } from './use-deployment-runs'
import { copyText } from './ui'
import type { MachineLabel } from './machine-name.js'

export function RunLogTerminal({ view, initialFilter, labelMachine }: { view: DeploymentRuns; initialFilter?: LogFilter; labelMachine: MachineLabel }) {
  const [machineId, setMachineId] = useState(initialFilter?.machineId ?? '')
  const [executionId, setExecutionId] = useState(initialFilter?.componentId ?? '')
  const [stream, setStream] = useState<LogStream | ''>('')
  const [following, setFollowing] = useState(true)
  const [copyStatus, setCopyStatus] = useState('')
  const viewport = useRef<HTMLDivElement>(null)
  const machines = [...new Set(view.runs.map((run) => run.target))]
  const executions = orderedRuns(view.runs.filter((run) => run.target === machineId))
  const execution = executions.find((run) => run.id === executionId)
  const status = runLoadMessage(view)
  const rows = useMemo(() => terminalRows(view.logs, machineId, executionId, stream || undefined), [view.logs, machineId, executionId, stream])
  const visualText = terminalText(rows, true)

  useEffect(() => {
    const element = viewport.current
    if (following && element) element.scrollTop = element.scrollHeight
  }, [rows, following])

  return <div className="tab-content">
    <header className="tab-page-heading">
      <div><h2>部署执行日志</h2>{status && <small role="status">{status}</small>}
        <p className="run-notice">每次执行仅保留最近 60 条记录，不是完整归档，已滚出的日志无法恢复。</p>
      </div>
    </header>
    <section className="surface logs-workspace" aria-label="只读执行日志终端">
      <div className="log-controls">
        <div className="log-filters">
          <select aria-label="选择机器" value={machineId} onChange={(event) => {
            setMachineId(event.target.value)
            setExecutionId('')
            setCopyStatus('')
          }}>
            <option value="">选择机器</option>
            {machineId && !machines.includes(machineId) && <option value={machineId}>{labelMachine(machineId)}</option>}
            {machines.map((machine) => <option key={machine} value={machine}>{labelMachine(machine)}</option>)}
          </select>
          <select aria-label="选择执行 ID" value={executionId} disabled={!machineId} onChange={(event) => {
            setExecutionId(event.target.value)
            setCopyStatus('')
          }}>
            <option value="">选择执行</option>
            {executionId && !execution && <option value={executionId}>{executionId}</option>}
            {executions.map((run) => <option key={run.id} value={run.id}>{`${runKindLabel[run.kind]} · ${run.path} · ${run.id}`}</option>)}
          </select>
          <select aria-label="选择输出流" value={stream} onChange={(event) => {
            setStream(event.target.value as LogStream | '')
            setCopyStatus('')
          }}>
            <option value="">stdout + stderr</option>
            <option value="stdout">stdout</option>
            <option value="stderr">stderr</option>
          </select>
        </div>
        <p className="log-terminal-note">只读；仅显示该次执行捕获的输出。敏感信息会脱敏，控制序列不执行；回车以换行显示。</p>
      </div>
      <div className="log-toolbar">
        <div><Terminal size={16} aria-hidden="true" /><span>{rows.length} 条输出</span>{execution && <>
          <RunStatusBadge run={execution} />{execution.exitCode != null && <span>退出码 <code>{execution.exitCode}</code></span>}
        </>}</div>
        <div className="log-actions">
          <button type="button" className="text-button" aria-pressed={following} onClick={() => setFollowing(!following)}>
            {following ? <Pause size={14} /> : <Play size={14} />}{following ? '暂停滚动' : '恢复滚动'}
          </button>
          <button type="button" className="text-button" disabled={!rows.length} onClick={async () => {
            try { await copyText(terminalText(rows)); setCopyStatus('已复制') } catch { setCopyStatus('复制失败') }
          }}>{copyStatus === '已复制' ? <Check size={14} /> : <Clipboard size={14} />}<span aria-live="polite">{copyStatus || '复制捕获文本'}</span></button>
        </div>
      </div>
      <div className="log-viewport" ref={viewport} tabIndex={0} aria-label="执行输出">
        {rows.length ? <pre className="log-terminal-output">{visualText}</pre>
          : <div className="empty"><Terminal size={22} aria-hidden="true" />{view.state === 'loading' ? '正在读取日志…'
            : view.state === 'error' && view.sampledAt === undefined ? '暂无法显示日志'
              : !machineId ? '请选择一台机器和一次执行'
                : !executionId ? '请选择一次执行'
                  : !execution ? '该执行记录已过期或不可用'
                    : stream ? '所选输出流暂无记录' : '暂无捕获输出'}</div>}
      </div>
    </section>
  </div>
}
