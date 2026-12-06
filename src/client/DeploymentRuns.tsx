import { ArrowRight, ScrollText } from 'lucide-react'
import type { Destination, Status } from './model'
import type { DeploymentRun, DeploymentRuns } from './use-deployment-runs'
import { Badge } from './ui'
import type { MachineLabel } from './machine-name.js'

export const runKindLabel: Record<DeploymentRun['kind'], string> = {
  weights: '权重下载', image: '镜像拉取', script: '脚本执行', deployment: '单机部署',
}

const runStatus: Record<DeploymentRun['status'], [Status, string]> = {
  connecting: ['running', '连接中'], running: ['running', '执行中'],
  succeeded: ['success', '已成功'], failed: ['failed', '失败'], disconnected: ['warning', '连接断开'], 'timed-out': ['warning', '等待超时'], cancelled: ['cancelled', '已取消跟踪'],
}

export const isActiveRun = (run: DeploymentRun) => run.status === 'connecting' || run.status === 'running'

function epoch(time: string | number) {
  return typeof time === 'number' ? time : Date.parse(time)
}

export function orderedRuns(runs: DeploymentRun[]) {
  return [...runs].sort((a, b) => Number(isActiveRun(b)) - Number(isActiveRun(a))
    || epoch(b.finishedAt ?? b.startedAt) - epoch(a.finishedAt ?? a.startedAt))
}

export function runDuration(run: DeploymentRun, sampledAt: number | undefined) {
  const end = run.finishedAt ?? (isActiveRun(run) ? sampledAt : undefined)
  if (end == null) return '—'
  const seconds = Math.floor(Math.max(0, epoch(end) - epoch(run.startedAt)) / 1000)
  if (!Number.isFinite(seconds)) return '—'
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor(seconds / 60) % 60
  return `${hours ? `${hours} 小时 ` : ''}${hours || minutes ? `${minutes} 分 ` : ''}${seconds % 60} 秒`
}

export function runLogDestination(run: DeploymentRun): Destination {
  return { tab: 'logs', logMode: 'runs', filter: { machineId: run.target, componentId: run.id } }
}

export function RunStatusBadge({ run }: { run: DeploymentRun }) {
  const [tone, text] = runStatus[run.status]
  return <Badge status={tone}>{text}</Badge>
}

export function runLoadMessage(view: DeploymentRuns) {
  if (view.state === 'untracked') return '未跟踪 · 暂未收到执行监控信号'
  if (view.state === 'loading') return '正在读取执行记录…'
  if (view.state === 'error') return `${view.error}，正在重试。${view.sampledAt === undefined ? '' : '下方显示上次成功读取的记录。'}`
  return ''
}

export function RunLoadStatus({ view }: { view: DeploymentRuns }) {
  const message = runLoadMessage(view)
  return message && <p className={view.state === 'error' ? 'run-notice run-notice-error' : 'run-notice'} role="status">{message}</p>
}

export function RunList({ runs, sampledAt, navigate, labelMachine, showOutput = false }: {
  runs: DeploymentRun[]
  sampledAt?: number
  navigate: (destination: Destination) => void
  labelMachine: MachineLabel
  showOutput?: boolean
}) {
  if (!runs.length) return null
  return <ul className="run-list">
    {runs.map((run) => <li className="run-row" key={run.id}>
      <div className="run-row-heading">
        <strong>{runKindLabel[run.kind]}</strong><RunStatusBadge run={run} />
        <button className="text-button" type="button" aria-label={`查看 ${labelMachine(run.target)} ${run.path}（${run.id}）的日志`}
          onClick={() => navigate(runLogDestination(run))}><ScrollText size={14} aria-hidden="true" />查看日志<ArrowRight size={13} aria-hidden="true" /></button>
      </div>
      <dl className="run-metadata">
        <div><dt>机器</dt><dd className="mono">{labelMachine(run.target)}</dd></div>
        <div><dt>运行时长</dt><dd>{runDuration(run, sampledAt)}</dd></div>
        <div><dt>退出码</dt><dd className="mono">{run.exitCode ?? '—'}</dd></div>
        <div className="run-path"><dt>{run.kind === 'deployment' ? '任务阶段' : '脚本路径'}</dt><dd className="mono">{run.path || '—'}</dd></div>
      </dl>
      {showOutput && <div className="run-output">
        <span>最近输出{run.lastLog && <> · <time dateTime={run.lastLog.time}>{run.lastLog.time}</time></>}</span>
        {run.lastLog ? <pre>{run.lastLog.message || '（空行）'}</pre> : <p>暂无输出</p>}
      </div>}
    </li>)}
  </ul>
}
