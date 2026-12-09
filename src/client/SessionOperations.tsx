import { Server } from 'lucide-react'
import { isWorkbenchTarget } from '../../dsh/domain/ssh-target.js'
import { machineRoleLabels } from './deployment-preparation'
import type { Script, Status } from './model'
import type { DeploymentPlanPreview, DeploymentRole, RealDeploymentPlan, RealDeploymentTask } from './real-deployment-summary'
import type { DeploymentRun } from './use-deployment-runs'
import { Badge } from './ui'
import type { PlanDeliveryProgress } from './deployment-stages'
import type { MachineLabel } from './machine-name.js'
import { workbenchMachineIps } from './machine-inventory.js'

export interface TargetMachine {
  id?: string
  target: string
  address?: string
  publicIp?: string
  privateIp?: string
  privateIps?: string[]
  username?: string
  port?: number
  hostname?: string
  networkInterface?: string
  networkInterfaces?: string[]
  role?: DeploymentRole
  roles?: DeploymentRole[]
  npuModel?: string
  npuCount?: number
  npuCards?: number
  probeStatus?: 'reachable' | 'unreachable'
}

export interface SshConnection extends TargetMachine {
  id: string
  address: string
  username: string
  port: number
}

export interface ProbedMachine extends TargetMachine {
  ssh?: string
  connectionAddress?: string
  reachable: boolean
  docker?: string
  error?: string
  checks?: { exitCode: number | null }[]
  deployment?: Record<string, { status: string }>
}

interface ScriptDelivery {
  status: 'awaiting-transfer' | 'uploaded' | 'verified' | 'failed' | 'cancelled'
  deliveryId: string
  target: string
  destination: string
  files: { name: string; bytes: number; sha256?: string }[]
  verifiedAt?: string
  error?: string
}

interface BatchDelivery {
  deliveryId: string
  taskId?: string
  planVersion?: number
  action?: 'push' | 'reuse'
  recorded?: boolean
  status: 'pending' | 'uploading' | 'checking' | 'uploaded' | 'verified' | 'reused' | 'partial' | 'failed' | 'cancelled'
  trackingError?: string
  error?: string
  targets: {
    target: string
    destination: string
    status: 'pending' | 'uploading' | 'checking' | 'uploaded' | 'verified' | 'reused' | 'partial' | 'failed' | 'cancelled' | 'skipped'
    files: DistributionFile[]
    verifiedAt?: string
    error?: string
  }[]
}

export interface SessionOperationsData {
  sshConnectionRevision?: number
  logView?: import('./use-live-logs').LiveLogView
  runView?: string
  singleDeployment?: { id: string; model: string; topology: DeploymentPlanPreview; run?: DeploymentRun; viewId?: string; sampledAt?: string }
  machines?: TargetMachine[]
  probe?: ProbedMachine[]
  machineProbes?: ProbedMachine[]
  probeActivity?: ProbeActivity
  probeError?: string
  prepareProbeActivity?: ProbeActivity
  tutorial?: { title: string; url?: string }
  delivery?: ScriptDelivery
  batchDelivery?: BatchDelivery
  latestDeliveryStatus?: ScriptDelivery['status'] | BatchDelivery['status']
  planDeliveryProgress?: PlanDeliveryProgress
  scripts?: { path: string; versions: Script['versions']; singleNode?: import('./model').SingleNodeScriptPreview }[]
  olderScripts?: boolean
  progress?: 'transferring'
}

type ProbeActivity = 'running' | 'failed' | 'interrupted' | 'checked'

export function Machines({ targets, source }: { targets: TargetMachine[]; source: string }) {
  return <div className="tab-content">
    <section className="surface" aria-labelledby="target-machines-title">
      <header className="card-header">
        <div className="card-title"><Server size={18} aria-hidden="true" /><h2 id="target-machines-title">目标机器</h2></div>
        <span className="version-chip">{targets.length ? `${targets.length} 台 · ${source}` : '暂无记录'}</span>
      </header>
      {!targets.length && <p className="slot-empty">在对话中登记部署目标后，机器信息会显示在这里。</p>}
      <ul className="operation-content operation-machines">
        {targets.map((machine, index) => {
          const { publicIp, privateIp, privateIps } = workbenchMachineIps(machine)
          const heading = machine.hostname && machine.hostname !== machine.target ? machine.hostname : publicIp ?? privateIp ?? `机器 ${index + 1}`
          const roles = machine.roles ?? (machine.role ? [machine.role] : [])
          return <li key={JSON.stringify([machine.target, machine.username, machine.port])}>
            <div className="card-title"><h3 className="mono">{heading}</h3>
              {isWorkbenchTarget(machine.target) && <Badge status="success">已接入</Badge>}</div>
            <dl className="detail-grid">
              <div><dt>公网 IP</dt><dd className="mono">{publicIp ?? '未登记'}</dd></div>
              <div><dt>内网 IP</dt><dd className="mono">{privateIp ?? (privateIps.length > 1 ? `${privateIps.join('、')}（待确认）` : unknownProbeField(machine))}</dd></div>
              <div><dt>SSH 用户名</dt><dd className="mono">{machine.username ?? '—'}</dd></div>
              <div><dt>SSH 端口</dt><dd className="mono">{machine.port ?? '—'}</dd></div>
              {roles.length > 0 && <div><dt>节点角色</dt><dd>{roles.map((role) => machineRoleLabels[role]).join('、')}</dd></div>}
              <div><dt>网卡</dt><dd className="mono">{[...new Set([machine.networkInterface, ...(machine.networkInterfaces ?? [])].filter(Boolean))].join('、') || unknownProbeField(machine)}</dd></div>
              <div><dt>NPU</dt><dd>{[machine.npuModel, machine.npuCards !== undefined ? `${machine.npuCards} 张卡` : undefined,
                machine.npuCount !== undefined ? `${machine.npuCount} 个设备` : undefined].filter(Boolean).join(' · ') || unknownProbeField(machine)}</dd></div>
            </dl>
          </li>
        })}
      </ul>
    </section>
  </div>
}

function unknownProbeField(machine: TargetMachine) {
  return machine.probeStatus === 'unreachable' ? 'SSH 探测失败' : machine.probeStatus === 'reachable' ? '未采集到' : '待探测'
}

const fileStatuses = {
  reused: ['success', '已核验一致'], missing: ['warning', '缺失'], mismatch: ['failed', '内容不一致'],
  unreadable: ['failed', '无法读取'], skipped: ['skipped', '未核验'],
} as const satisfies Record<string, readonly [Status, string]>
type DistributionFile = { name: string; bytes?: number; sha256?: string; status?: keyof typeof fileStatuses }

export function DistributionFiles({ files }: { files: DistributionFile[] }) {
  return <ul className="delivery-files" aria-label="分发文件">
    {files.map(({ name, bytes, sha256, status }) => <li key={name}>
      <div><strong className="mono">{name}</strong>{bytes !== undefined && <small>{bytes.toLocaleString('zh-CN')} 字节</small>}</div>
      {status && fileStatuses[status] && <Badge status={fileStatuses[status][0]}>{fileStatuses[status][1]}</Badge>}
      {sha256 && <div><span>{status ? '清单 SHA-256' : 'SHA-256'}</span><code>{sha256}</code></div>}
    </li>)}
  </ul>
}
const batchStatuses = {
  pending: ['pending', '待上传'], uploading: ['running', '上传中'], checking: ['running', '核验中'], uploaded: ['success', '已上传'],
  verified: ['success', '已上传并校验'], reused: ['success', '已核验复用'], partial: ['warning', '部分完成'], failed: ['failed', '上传失败'],
  cancelled: ['cancelled', '已取消'], skipped: ['skipped', '已跳过'],
} as const satisfies Record<BatchDelivery['status'] | BatchDelivery['targets'][number]['status'], readonly [Status, string]>

export function BatchDistribution({ batch, task, labelMachine }: { batch: BatchDelivery; task?: RealDeploymentTask; labelMachine: MachineLabel }) {
  const [status, label] = batchStatuses[batch.status]
  const currentPlan = task?.id === batch.taskId && task?.planVersion === batch.planVersion && Boolean(batch.taskId)
  const reuse = batch.action === 'reuse'
  const title = reuse ? '远端脚本复用核验' : '批量分发文件'
  return <section className="surface" aria-label={title}>
    <header className="card-header"><h3>{title}</h3><Badge status={status}>{reuse && batch.status === 'failed' ? '核验失败' : label}</Badge></header>
    <div className="operation-content">
      <p className="run-notice">{batch.taskId ? `${currentPlan ? '当前方案' : '其他任务或方案版本'} · ${batch.taskId}${batch.planVersion === undefined ? '' : ` · 方案 v${batch.planVersion}`} · ` : '独立批次 · '}{batch.deliveryId}</p>
      {batch.error && <p className="delivery-error">{batch.error}</p>}
      {batch.trackingError && <p className="delivery-error">任务进度未同步：{batch.trackingError}</p>}{reuse && batch.recorded === false && !batch.trackingError && <p className="run-notice">只读核验，未计入本次分发进度。</p>}
      <ul className="operation-machines">
        {batch.targets.map((target) => {
          const [targetStatus, targetLabel] = batchStatuses[target.status]
          return <li key={JSON.stringify([target.target, target.destination])}>
            <div className="card-title"><h3 className="mono">{labelMachine(target.target)}</h3><Badge status={targetStatus}>{reuse && target.status === 'failed' ? '核验未通过' : targetLabel}</Badge></div>
            <dl className="detail-grid">
              <div><dt>远端目录</dt><dd className="mono">{target.destination}</dd></div>
              {target.verifiedAt && <div><dt>校验时间</dt><dd className="mono">{target.verifiedAt}</dd></div>}
            </dl>
            {target.error && <p className="delivery-error">{target.error}</p>}
            {target.files.length > 0 && <DistributionFiles files={target.files} />}
          </li>
        })}
      </ul>
    </div>
  </section>
}

export function PlanDistribution({ targets, labelMachine }: { targets: NonNullable<RealDeploymentPlan['distribution']>; labelMachine: MachineLabel }) {
  const count = targets.reduce((sum, target) => sum + target.files.length, 0)
  return <details className="deployment-stage-detail plan-distribution">
    <summary>本版方案分发清单 <span>{targets.length ? `${targets.length} 个目标 · ${count} 项文件` : '无需分发脚本'}</span></summary>
    <ul className="operation-machines">
      {targets.map(({ target, destination, files }) => <li key={JSON.stringify([target, destination])}>
        <h3 className="mono">{labelMachine(target)}</h3>
        <p className="mono">{destination}</p>
        <DistributionFiles files={files} />
      </li>)}
    </ul>
  </details>
}
