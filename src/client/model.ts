export type Status = 'pending' | 'running' | 'success' | 'warning' | 'failed' | 'approval' | 'skipped' | 'cancelled'

export interface Machine {
  id: string
  hostname: string
  ip: string
  npuType: string
  npuCount: number
  online: boolean
  /** 登记过的 SSH 目标；缺失时监控页只能展示快照数据，无法真采样。 */
  target?: string
}

export interface Component {
  id: string
  name: string
  role: string
  endpoint?: string
  placements: { machineId: string; devices: number[] }[]
}

export interface Connection {
  id: string
  source: string
  target: string
  type: 'http' | 'kv' | 'control'
  protocol: string
}

export interface ScriptLocation {
  // Historical task snapshots can omit their execution location.
  runIn?: 'host' | 'container'
  container?: string
}

export function scriptLocationLabel({ runIn, container }: ScriptLocation) {
  if (runIn === 'host') return '宿主机'
  if (runIn === 'container') return container ? `容器 ${container}` : '容器（名称未记录）'
  return '执行位置未记录'
}

export interface Script extends ScriptLocation {
  id: string
  name: string
  localPath?: string
  componentId?: string
  machineIds: string[]
  versions: { id: string; body: string }[]
}

export interface ScriptExecution {
  status: Status
  distributed: boolean
  exitCode: number | null
}

export interface Phase {
  id: string
  name: string
  status: Status
  detail?: string
}

export interface Artifact {
  id: string
  name: string
  detail: string
  status: Status
  progress?: number
}

export interface DeploymentPlan {
  id: string
  version: string
  model: string
  revision: string
  framework: string
  mode: string
  connector: string | null
  machines: Machine[]
  components: Component[]
  connections: Connection[]
  scripts: Script[]
  parameters: Record<string, string>
  sources: { name: string; section: string; url: string }[]
}

export interface NpuMetrics {
  id: number
  health: 'healthy' | 'warning' | 'unknown'
  utilization: number | null
  memoryUsed: number | null
  memoryTotal: number | null
  temperature: number | null
  power: number | null
}

export interface MachineMetrics {
  machineId: string
  collectedAt: string | null
  sampledAt?: number
  status: 'current' | 'stale' | 'unavailable'
  devices: NpuMetrics[]
  details: Record<string, string>
  /** sampled 表示真机采集，缺失表示演示或快照数据。 */
  source?: 'sampled' | 'mock'
  /** 采集失败原因；有值时不展示空指标。 */
  error?: string
}

export type LogLevel = 'INFO' | 'WARN' | 'ERROR' | 'DEBUG' | 'CRITICAL'
export type LogSource = '权重下载' | '镜像拉取' | '脚本分发' | '脚本执行' | '容器' | '模型服务' | '服务验证' | '日志采集'

export interface Log {
  id: string
  time: string
  machineId: string
  componentId?: string
  scriptId?: string
  requestId?: string
  level?: LogLevel
  source: LogSource
  stream?: 'stdout' | 'stderr'
  /** Original delimiter when retained; empty means an unterminated final line. */
  lineEnding?: '' | '\n' | '\r' | '\r\n'
  /** Output as received, including process prefixes and continuation lines. */
  message: string
}

export interface Incident {
  componentId: string
  machineId: string
  kind: string
  title: string
  description: string
  logIds: string[]
}

export type DeploymentApproval = 'prepare' | 'execute'

export interface DeploymentRuntime {
  status: Status
  statusLabel: string
  approval?: DeploymentApproval
  elapsed: string
  phases: Phase[]
  artifacts: Artifact[]
  scriptExecutions: Record<string, ScriptExecution>
  componentStatuses: Record<string, Status>
  connectionStatuses: Record<string, Status>
  incidents: Incident[]
  verification: string
}

export interface Snapshot {
  mode?: 'skill-mock'
  plan: DeploymentPlan
  runtime: DeploymentRuntime
  review?: DeploymentReviewItem[]
  metrics: MachineMetrics[]
  logs: Log[]
  history: Log[]
}

// Display values for a session that has not received a deployment snapshot yet.
export const emptySnapshot: Snapshot = {
  plan: {
    id: '', model: '', version: '', revision: '', framework: '', mode: '', connector: null,
    machines: [], components: [], connections: [], scripts: [], parameters: {}, sources: [],
  },
  runtime: {
    status: 'pending', statusLabel: '待部署', elapsed: '', phases: [], artifacts: [],
    scriptExecutions: {}, componentStatuses: {}, connectionStatuses: {}, incidents: [],
    verification: '暂无验证结果',
  },
  metrics: [], logs: [], history: [],
}

export function pendingModelSnapshot(model: string): Snapshot {
  return {
    ...emptySnapshot,
    plan: { ...emptySnapshot.plan, model },
    runtime: { ...emptySnapshot.runtime, statusLabel: '待制定方案' },
  }
}

export interface DeploymentReviewItem {
  id: string
  title: string
  status: Status
  statusLabel: string
  details: string[]
  note?: string
}

export type LogFilter = Partial<{
  machineId: string
  componentId: string
  scriptId: string
  level: LogLevel | 'unknown'
  source: LogSource
}>

export type Destination =
  | { tab: 'overview'; section?: string }
  | { tab: 'machines' }
  | { tab: 'scripts'; scriptId?: string }
  | { tab: 'monitoring'; machineId?: string }
  | { tab: 'logs'; logMode?: 'runs' | 'service'; filter?: LogFilter }

export type Tab = Destination['tab']

export interface AgentRequest {
  realTaskId?: string
  realScriptLogs?: boolean
  text: string
  logs?: Log[]
}

export function formatLogEvidence(log: Log) {
  const context = [log.time, log.machineId, log.componentId, log.scriptId, log.source, log.stream, log.level,
    log.requestId && `请求 ${log.requestId}`].filter(Boolean)
  return `[${context.join(' · ')}]\n${log.message}`
}
