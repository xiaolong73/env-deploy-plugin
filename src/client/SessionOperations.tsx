import { Server } from 'lucide-react'
import { isWorkbenchTarget } from '../../dsh/domain/ssh-target.js'
import { machineRoleLabels } from './deployment-preparation'
import type { Script, Snapshot, Status } from './model'
import type { DeploymentPlanPreview, RealDeploymentPlan, RealDeploymentTask } from './real-deployment-summary'
import type { DeploymentRun } from './use-deployment-runs'
import { Badge } from './ui'
import type { PlanDeliveryProgress } from './deployment-stages'
import { machineIp, type MachineLabel } from './machine-name.js'
import { matchingMachine, workbenchMachineIps } from './machine-inventory.js'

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
  role?: 'prefill' | 'decode' | 'colocated' | 'support'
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
  approval?: string
  error?: string
}

interface BatchDelivery {
  deliveryId: string
  taskId?: string
  planVersion?: number
  status: 'pending' | 'uploading' | 'uploaded' | 'verified' | 'partial' | 'failed' | 'cancelled'
  trackingError?: string
  error?: string
  targets: {
    target: string
    destination: string
    status: 'pending' | 'uploading' | 'uploaded' | 'verified' | 'failed' | 'cancelled' | 'skipped'
    files: ScriptDelivery['files']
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
  prepareProbeActivity?: ProbeActivity
  tutorial?: { title: string; url?: string }
  delivery?: ScriptDelivery
  batchDelivery?: BatchDelivery
  latestDeliveryStatus?: ScriptDelivery['status'] | BatchDelivery['status']
  planApprovalActive?: boolean
  planDeliveryProgress?: PlanDeliveryProgress
  scripts?: { path: string; versions: Script['versions']; singleNode?: import('./model').SingleNodeScriptPreview }[]
  olderScripts?: boolean
  progress?: 'approving' | 'transferring' | 'denied'
}

type ProbeActivity = 'running' | 'failed' | 'interrupted' | 'checked'

function MachineList({ targets, source, titleId }: {
  targets: TargetMachine[]; source: string; titleId: string
}) {
  return <section className="surface" aria-labelledby={titleId}>
    <header className="card-header">
      <div className="card-title"><Server size={18} aria-hidden="true" /><h2 id={titleId}>目标机器</h2></div>
      <span className="version-chip">{targets.length ? `${targets.length} 台 · ${source}` : '暂无记录'}</span>
    </header>
    {!targets.length && <p className="slot-empty">当前会话的目标机器将从对话同步到这里。</p>}
    <ul className="operation-content operation-machines">
      {targets.map((machine, index) => {
        const { publicIp, privateIp, privateIps } = workbenchMachineIps(machine)
        const heading = machine.hostname && machine.hostname !== machine.target ? machine.hostname : publicIp ?? privateIp ?? `机器 ${index + 1}`
        return <li key={`${machine.target}-${index}`}>
        <div className="card-title"><h3 className="mono">{heading}</h3>
          {isWorkbenchTarget(machine.target) && <Badge status="success">已接入</Badge>}</div>
        <dl className="detail-grid">
          <div><dt>公网 IP</dt><dd className="mono">{publicIp ?? '未登记'}</dd></div>
          <div><dt>内网 IP</dt><dd className="mono">{privateIp ?? (privateIps.length > 1 ? `${privateIps.join('、')}（待确认）` : unknownProbeField(machine))}</dd></div>
          <div><dt>SSH 用户名</dt><dd className="mono">{machine.username ?? '—'}</dd></div>
          <div><dt>SSH 端口</dt><dd className="mono">{machine.port ?? '—'}</dd></div>
          {machine.role && <div><dt>节点角色</dt><dd>{machineRoleLabels[machine.role]}</dd></div>}
          <div><dt>网卡</dt><dd className="mono">{[...new Set([machine.networkInterface, ...(machine.networkInterfaces ?? [])].filter(Boolean))].join('、') || unknownProbeField(machine)}</dd></div>
          <div><dt>NPU</dt><dd>{[machine.npuModel, machine.npuCards !== undefined ? `${machine.npuCards} 张卡` : undefined,
            machine.npuCount !== undefined ? `${machine.npuCount} 个设备` : undefined].filter(Boolean).join(' · ') || unknownProbeField(machine)}</dd></div>
        </dl>
      </li>})}
    </ul>
  </section>
}

function unknownProbeField(machine: TargetMachine) {
  return machine.probeStatus === 'unreachable' ? 'SSH 探测失败' : machine.probeStatus === 'reachable' ? '未采集到' : '待探测'
}

export function Machines({ operations, snapshot, realPlan, preview }: {
  operations?: SessionOperationsData; snapshot?: Snapshot; realPlan: boolean; preview?: boolean
}) {
  const registered: TargetMachine[] = operations?.machines
    ?? (operations?.delivery ? [{ target: operations.delivery.target }] : [])
  const planned: TargetMachine[] = (snapshot?.plan.machines ?? []).map(({ id, target, hostname, ip, publicIp, privateIp, npuType, npuCount, npuCountKnown, networkInterface, port, role }) => ({
    target: target ?? id, hostname, address: ip || undefined, publicIp, privateIp, npuModel: npuType === '未知' ? undefined : npuType,
    npuCount: npuCountKnown === false ? undefined : npuCount, networkInterface, port, role,
  }))

  const used = new Set<TargetMachine>()
  const merged = registered.map((machine) => {
      const match = matchingMachine(machine, planned)
      if (!match) return machine
      used.add(match)
      return {
        ...match,
        ...machine,
        hostname: machine.hostname ?? match.hostname,
        address: machineIp(machine.address) ?? machineIp(match.address) ?? machine.address ?? match.address,
        publicIp: machine.publicIp ?? match.publicIp,
        privateIp: match.privateIp ?? machine.privateIp,
        npuModel: machine.npuModel ?? match.npuModel,
        npuCount: machine.npuCount ?? match.npuCount,
        networkInterface: machine.networkInterface ?? match.networkInterface,
        port: machine.port ?? match.port,
        role: machine.role ?? match.role,
      }
  })
  const targets = [...merged, ...planned.filter((machine) => !used.has(machine))]

  const source = registered.length
    ? (operations?.machines ? '当前会话' : '交付记录')
    : (realPlan ? '已保存任务方案' : preview ? '方案预览' : '当前会话')

  return <div className="tab-content">
    <MachineList targets={targets} source={source} titleId="target-machines-title" />
  </div>
}

export function DistributionFiles({ files }: { files: { name: string; bytes?: number; sha256?: string }[] }) {
  return <ul className="delivery-files" aria-label="分发文件">
    {files.map(({ name, bytes, sha256 }) => <li key={name}>
      <div><strong className="mono">{name}</strong>{bytes !== undefined && <small>{bytes.toLocaleString('zh-CN')} 字节</small>}</div>
      {sha256 && <div><span>SHA-256</span><code>{sha256}</code></div>}
    </li>)}
  </ul>
}
const batchStatuses = {
  pending: ['pending', '待上传'], uploading: ['running', '上传中'], uploaded: ['success', '已上传'],
  verified: ['success', '已上传并校验'], partial: ['warning', '部分完成'], failed: ['failed', '上传失败'],
  cancelled: ['cancelled', '已取消'], skipped: ['skipped', '已跳过'],
} as const satisfies Record<BatchDelivery['status'] | BatchDelivery['targets'][number]['status'], readonly [Status, string]>

export function BatchDistribution({ batch, task, labelMachine }: { batch: BatchDelivery; task?: RealDeploymentTask; labelMachine: MachineLabel }) {
  const [status, label] = batchStatuses[batch.status]
  const currentPlan = task?.id === batch.taskId && task?.planVersion === batch.planVersion && Boolean(batch.taskId)
  return <section className="surface" aria-label="批量分发文件">
    <header className="card-header"><h3>批量分发文件</h3><Badge status={status}>{label}</Badge></header>
    <div className="operation-content">
      <p className="run-notice">{batch.taskId ? `${currentPlan ? '当前方案' : '其他任务或方案版本'} · ${batch.taskId}${batch.planVersion === undefined ? '' : ` · 方案 v${batch.planVersion}`} · ` : '独立批次 · '}{batch.deliveryId}</p>
      {batch.error && <p className="delivery-error">{batch.error}</p>}
      {batch.trackingError && <p className="delivery-error">任务进度同步失败（不改变实际上传结果）：{batch.trackingError}</p>}
      <ul className="operation-machines">
        {batch.targets.map((target) => {
          const [targetStatus, targetLabel] = batchStatuses[target.status]
          return <li key={JSON.stringify([target.target, target.destination])}>
            <div className="card-title"><h3 className="mono">{labelMachine(target.target)}</h3><Badge status={targetStatus}>{targetLabel}</Badge></div>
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
