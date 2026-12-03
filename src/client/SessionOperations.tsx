import { Server } from 'lucide-react'
import type { Snapshot } from './model'

interface TargetMachine {
  target: string
  address?: string
  username?: string
  port?: number
  networkInterface?: string
  role?: 'prefill' | 'decode' | 'colocated' | 'support'
  npuModel?: string
  npuCount?: number
}

interface ScriptDelivery {
  status: 'awaiting-transfer' | 'verified' | 'failed'
  deliveryId: string
  target: string
  destination: string
  files: { name: string; bytes: number; sha256: string }[]
  verifiedAt?: string
  approval?: string
  error?: string
}

export interface SessionOperationsData {
  logView?: import('./use-live-logs').LiveLogView
  machines?: TargetMachine[]
  delivery?: ScriptDelivery
  scripts?: { path: string; body: string }[]
  progress?: 'approving' | 'transferring' | 'denied'
}

const roleNames = { prefill: 'Prefill', decode: 'Decode', colocated: '混部', support: '辅助节点' }

function MachineList({ targets, title, source, titleId }: {
  targets: TargetMachine[]; title: string; source: string; titleId: string
}) {
  return <section className="surface" aria-labelledby={titleId}>
    <header className="card-header">
      <div className="card-title"><Server size={18} aria-hidden="true" /><h2 id={titleId}>{title}</h2></div>
      <span className="version-chip">{targets.length ? source : '暂无记录'}</span>
    </header>
    {!targets.length && <p className="slot-empty">暂无机器记录</p>}
    <ul className="operation-content operation-machines">
      {targets.map(({ target, address, username, port, networkInterface, role, npuModel, npuCount }: TargetMachine) => <li key={target}>
        <h3 className="mono">{target}</h3>
        <dl className="detail-grid">
          <div><dt>主机地址</dt><dd className="mono">{address ?? '—'}</dd></div>
          <div><dt>SSH 用户名</dt><dd className="mono">{username ?? '—'}</dd></div>
          <div><dt>SSH 端口</dt><dd className="mono">{port ?? '—'}</dd></div>
          <div><dt>网卡</dt><dd className="mono">{networkInterface ?? '—'}</dd></div>
          <div><dt>节点角色</dt><dd>{role ? roleNames[role] : '—'}</dd></div>
          <div><dt>NPU</dt><dd>{[npuModel, npuCount !== undefined ? `${npuCount} 张` : undefined].filter(Boolean).join(' · ') || '—'}</dd></div>
        </dl>
      </li>)}
    </ul>
  </section>
}

export function TargetMachines({ machines, delivery }: SessionOperationsData) {
  const targets = machines ?? (delivery ? [{ target: delivery.target }] : [])
  return <MachineList targets={targets} title="目标机器" source={machines ? '对话提供' : '交付记录'} titleId="target-machines-title" />
}

export function Machines({ operations, snapshot }: { operations?: SessionOperationsData; snapshot?: Snapshot }) {
  const planMachines = snapshot?.plan.machines ?? []
  return <div className="tab-content">
    <TargetMachines {...operations} />
    <MachineList title="方案机器" titleId="plan-machines-title"
      source={snapshot?.mode === 'skill-mock' ? '模拟探测' : '演示数据'}
      targets={planMachines.map(({ hostname, ip, npuType, npuCount }) => ({ target: hostname, address: ip, npuModel: npuType, npuCount }))} />
  </div>
}

export function DistributionFiles({ files }: Pick<ScriptDelivery, 'files'>) {
  return <ul className="delivery-files" aria-label="分发文件">
    {files.map(({ name, bytes, sha256 }) => <li key={name}>
      <div><strong className="mono">{name}</strong><small>{bytes.toLocaleString('zh-CN')} 字节</small></div>
      <div><span>SHA-256</span><code>{sha256}</code></div>
    </li>)}
  </ul>
}
