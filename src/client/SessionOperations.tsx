import { Server } from 'lucide-react'
import { isWorkbenchTarget } from '../../dsh/domain/ssh-target.js'
import { machineRoleLabels } from './deployment-preparation'
import type { Snapshot, Status } from './model'
import type { RealDeploymentPlan, RealDeploymentTask } from './real-deployment-summary'
import { Badge } from './ui'
import type { PlanDeliveryProgress } from './deployment-stages'
import { machineIp, machineName, type MachineLabel } from './machine-name.js'

export interface TargetMachine {
  id?: string
  target: string
  address?: string
  username?: string
  port?: number
  hostname?: string
  networkInterface?: string
  role?: 'prefill' | 'decode' | 'colocated' | 'support'
  npuModel?: string
  npuCount?: number
}

export interface SshConnection extends TargetMachine {
  id: string
  address: string
  username: string
  port: number
}

export interface ProbedMachine extends TargetMachine {
  ssh?: string
  reachable: boolean
  docker?: string
  error?: string
  checks?: { exitCode: number | null }[]
  deployment?: Record<string, { status: string }>
}

export function sessionMachines(registered?: TargetMachine[], probe?: ProbedMachine[]): TargetMachine[] {
  if (!registered?.length) return probe ?? []
  return registered.map((machine) => {
    const detected = probe?.find((row) => row.target === machine.target
      && (!machine.username || row.username === machine.username)
      && (machine.port === undefined || row.port === machine.port))
    if (!detected) return machine
    const { hostname, address, username, port, networkInterface, npuModel, npuCount } = detected
    return {
      ...machine,
      hostname: machine.hostname ?? hostname,
      address: machineIp(machine.address) ?? machineIp(machine.target) ?? machineIp(address) ?? machine.address ?? address,
      username: machine.username ?? username, port: machine.port ?? port,
      networkInterface: machine.networkInterface ?? networkInterface, npuModel: machine.npuModel ?? npuModel,
      npuCount: machine.npuCount ?? npuCount,
    }
  })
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
  machines?: TargetMachine[]
  probe?: ProbedMachine[]
  probeActivity?: 'running' | 'failed' | 'interrupted'
  tutorial?: { title: string; url?: string }
  delivery?: ScriptDelivery
  batchDelivery?: BatchDelivery
  latestDeliveryStatus?: ScriptDelivery['status'] | BatchDelivery['status']
  planApprovalActive?: boolean
  planDeliveryProgress?: PlanDeliveryProgress
  scripts?: { path: string; versions: { id: string; body: string }[]; singleNode?: import('./model').SingleNodeScriptPreview }[]
  olderScripts?: boolean
  progress?: 'approving' | 'transferring' | 'denied'
}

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
      {targets.map((machine, index) => <li key={`${machine.target}-${index}`}>
        <div className="card-title"><h3 className="mono">{machineName(machine)}</h3>
          {isWorkbenchTarget(machine.target) && <Badge status="success">已接入</Badge>}</div>
        <dl className="detail-grid">
          <div><dt>连接目标</dt><dd className="mono">{machine.target}</dd></div>
          <div><dt>主机地址</dt><dd className="mono">{machine.address ?? '—'}</dd></div>
          <div><dt>SSH 用户名</dt><dd className="mono">{machine.username ?? '—'}</dd></div>
          <div><dt>SSH 端口</dt><dd className="mono">{machine.port ?? '—'}</dd></div>
          {machine.role && <div><dt>节点角色</dt><dd>{machineRoleLabels[machine.role]}</dd></div>}
          <div><dt>网卡</dt><dd className="mono">{machine.networkInterface ?? '—'}</dd></div>
          <div><dt>NPU</dt><dd>{[machine.npuModel, machine.npuCount !== undefined ? `${machine.npuCount} 张` : undefined].filter(Boolean).join(' · ') || '—'}</dd></div>
        </dl>
      </li>)}
    </ul>
  </section>
}

export function Machines({ operations, snapshot, realPlan, preview }: {
  operations?: SessionOperationsData; snapshot?: Snapshot; realPlan: boolean; preview?: boolean
}) {
  const registered: TargetMachine[] = operations?.machines
    ?? (operations?.delivery ? [{ target: operations.delivery.target }] : [])
  const planned: TargetMachine[] = (snapshot?.plan.machines ?? []).map(({ target, hostname, ip, npuType, npuCount }) => ({
    target: target ?? hostname, hostname, address: ip || undefined, npuModel: npuType, npuCount,
  }))

  // 单一列表：以登记的机器为准，方案里的主机名/NPU/地址只用来补全缺失字段。
  // 尚未登记、但已有方案时，退回展示方案机器，避免页面空着。
  const targets = registered.length
    ? registered.map((machine) => {
      const match = planned.find((row) => (machine.address && row.address === machine.address)
        || row.address === machine.target || row.hostname === machine.hostname || row.target === machine.target)
      if (!match) return machine
      return {
        ...match,
        ...machine,
        hostname: machine.hostname ?? match.hostname,
        address: machineIp(machine.address) ?? machineIp(match.address) ?? machine.address ?? match.address,
        npuModel: machine.npuModel ?? match.npuModel,
        npuCount: machine.npuCount ?? match.npuCount,
      }
    })
    : planned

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
