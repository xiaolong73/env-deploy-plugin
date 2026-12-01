export type Status = 'pending' | 'running' | 'success' | 'warning' | 'failed' | 'approval' | 'skipped' | 'cancelled'
export type Tab = 'overview' | 'scripts' | 'monitoring' | 'logs'

export interface Machine {
  id: string
  hostname: string
  ip: string
  npuType: string
  npuCount: number
  online: boolean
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

export interface Script {
  id: string
  name: string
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
  status: 'current' | 'stale' | 'unavailable'
  devices: NpuMetrics[]
  details: Record<string, string>
}

export type LogLevel = 'INFO' | 'WARN' | 'ERROR' | 'DEBUG'
export type LogSource = '权重下载' | '镜像拉取' | '脚本分发' | '脚本执行' | '容器' | '模型服务' | '服务验证'

export interface Log {
  id: string
  time: string
  machineId: string
  componentId?: string
  scriptId?: string
  level: LogLevel
  source: LogSource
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

export interface DeploymentRuntime {
  status: Status
  statusLabel: string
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
  plan: DeploymentPlan
  runtime: DeploymentRuntime
  metrics: MachineMetrics[]
  logs: Log[]
  history: Log[]
}

export type LogFilter = Partial<{
  machineId: string
  componentId: string
  scriptId: string
  level: LogLevel
}>

export type Destination =
  | { tab: 'overview'; section?: string }
  | { tab: 'scripts'; scriptId?: string }
  | { tab: 'monitoring'; machineId?: string }
  | { tab: 'logs'; filter?: LogFilter }

export interface AgentRequest {
  text: string
  logs?: Log[]
}

export function formatLog(log: Log) {
  return `[${log.time}] [${log.level}] [${log.machineId}] ${log.message}`
}
