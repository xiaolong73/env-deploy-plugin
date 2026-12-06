import { useEffect, useState } from 'react'
import { Activity, Clock3, Cpu, Gauge, RefreshCw, Server, Thermometer, Zap } from 'lucide-react'
import { isWorkbenchTarget } from '../../dsh/domain/ssh-target.js'
import type { Machine, NpuMetrics } from './model'
import type { TargetMachine } from './SessionOperations'
import { Badge, Meter } from './ui'
import { STALE_AFTER, useMachineMetrics } from './use-machine-metrics'
import { machineName } from './machine-name.js'

function NpuCard({ device }: { device: NpuMetrics }) {
  const hbmPercent = device.memoryUsed != null && device.memoryTotal != null && device.memoryTotal > 0
    ? Math.round(device.memoryUsed / device.memoryTotal * 100)
    : null
  const utilization = device.utilization == null ? '未知' : `${device.utilization}%`
  const memory = device.memoryUsed == null || device.memoryTotal == null ? '未知' : `${device.memoryUsed} / ${device.memoryTotal} GiB`
  const health = device.health === 'healthy' ? 'success' : device.health === 'warning' ? 'warning' : 'pending'

  return <article className={`surface npu-card npu-${health}`}>
    <header><span className="npu-icon"><Cpu size={17} /></span><h3 className="mono">NPU {String(device.id).padStart(2, '0')}</h3>
      <Badge status={health}>{device.health === 'healthy' ? '健康' : device.health === 'warning' ? '需关注' : '未知'}</Badge>
    </header>
    <div className="npu-meters">
      <div><span><Gauge size={13} /> AI Core 利用率</span><strong className="mono">{utilization}</strong></div>
      <Meter value={device.utilization} color={health === 'warning' ? 'amber' : 'green'} />
      <div><span>HBM 显存</span><strong className="mono">{memory}</strong></div>
      <Meter value={hbmPercent} color="blue" />
      <small className="mono quiet">{hbmPercent == null ? '占用率未知' : `占用率 ${hbmPercent}%`}</small>
    </div>
    <footer><span><Thermometer size={14} />{device.temperature == null ? '未知' : `${device.temperature} °C`}</span><span><Zap size={14} />{device.power == null ? '未知' : `${device.power} W`}</span></footer>
  </article>
}

function registrationFor(machine: Machine | undefined, registered?: TargetMachine[]) {
  if (!machine || !registered) return undefined
  const parts = machine.target?.split('@')
  return registered.find((row) => row.target === machine.target)
    ?? registered.find((row) => parts?.length === 2 && row.target === parts[1] && (!isWorkbenchTarget(row.target) || parts[0] === row.username))
    ?? registered.find((row) => !isWorkbenchTarget(row.target) && ((machine.ip && [row.target, row.address].includes(machine.ip))
      || row.hostname === machine.hostname))
}

const ageText = (ms: number) => {
  // 刷新拿到的新样本可能比上一次 5 秒 tick 更新，夹到 0 避免出现「-3 秒前」。
  const elapsed = Math.max(0, ms)
  return elapsed < 60000 ? `${Math.round(elapsed / 1000)} 秒前` : `${Math.round(elapsed / 60000)} 分钟前`
}

function displayName(machine: Machine | undefined, registered: TargetMachine | undefined) {
  return machine ? machineName({ ...machine, ...registered }) : ''
}

export function Monitoring({ machines, initialMachineId, registered, resolvingConnections }: {
  machines: Machine[]
  initialMachineId?: string
  registered?: TargetMachine[]
  resolvingConnections: boolean
}) {
  const [machineId, setMachineId] = useState(initialMachineId)
  const [now, setNow] = useState(Date.now)
  const machine = machines.find((item) => item.id === machineId) ?? machines[0]
  // 登记时的用户名（如 root）决定 SSH 登录身份；缺省时退回快照里的目标。
  const record = registrationFor(machine, registered)
  const base = machine?.target ?? record?.target
  const sshTarget = base && !base.includes('@') && record?.username && !isWorkbenchTarget(base) ? `${record.username}@${base}` : base
  const port = record?.port
  const { sample, error, at, loading: sampling, reload } = useMachineMetrics({
    target: sshTarget, machineId: machine?.id, port, enabled: !resolvingConnections,
  })
  const loading = sampling || (resolvingConnections && Boolean(sshTarget))
  const devices = sample?.devices ?? []
  const age = at ? Math.max(0, now - at) : Infinity
  const stale = Boolean(sample) && age > STALE_AFTER
  const name = displayName(machine, record)

  // 相对时间每 5 秒刷新一次，避免"刚刚"永远不变。
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 5000)
    return () => window.clearInterval(timer)
  }, [])

  // 采样时刻一更新就把基准对齐到当下，刷新后立即显示「0 秒前」而不是等下一次 tick。
  useEffect(() => {
    if (at) setNow(Date.now())
  }, [at])

  const badge = loading ? ['pending', sample ? '刷新中' : '采集中']
    : error && !sample ? ['failed', '采集失败']
      : error && sample ? ['warning', '刷新失败']
      : sample && stale ? ['warning', '数据过期']
        : sample ? ['success', '实时采样']
          : ['pending', machine ? '未采样' : '未采集']

  return <div className="tab-content">
    <header className="tab-page-heading">
      <h2>机器监控</h2>
      <div className="monitoring-actions">
        <label className="machine-select"><Server size={16} />
          <select aria-label="选择目标机器" disabled={!machine} value={machine?.id ?? ''} onChange={(event) => setMachineId(event.target.value)}>
            {!machine && <option value="">暂无机器</option>}
            {machines.map((item) => {
              const registration = registrationFor(item, registered)
              const label = displayName(item, registration)
              const sharedName = machines.some((other) => other.id !== item.id && displayName(other, registrationFor(other, registered)) === label)
              const connection = registration?.username && registration.port ? `${registration.username} · SSH ${registration.port}` : item.target
              return <option value={item.id} key={item.id}>{label}{sharedName && connection ? ` · ${connection}` : ''}</option>
            })}
          </select>
        </label>
        <button type="button" className="text-button" onClick={reload} disabled={!sshTarget || loading}>
          <RefreshCw size={14} />{loading ? (sample ? '刷新中' : '采集中') : '刷新'}
        </button>
      </div>
    </header>

    <section className="surface machine-summary">
      <span className="summary-icon"><Server size={23} /></span>
      <div><h3 className="mono">{name || '暂无监控数据'}</h3><p className="mono">{machine ? [port === undefined ? undefined : `SSH ${port}`, `${machine.npuType} × ${machine.npuCount}`].filter(Boolean).join(' · ') : '—'}</p></div>
      <Badge status={badge[0] as 'pending' | 'failed' | 'warning' | 'success'}>{badge[1]}</Badge>
      <small className="quiet machine-time"><Clock3 size={14} />{sample?.collectedAt
        ? `更新于 ${sample.collectedAt}${at && Number.isFinite(age) ? ` · ${ageText(age)}` : ''}`
        : '采集时间未知'}</small>
    </section>

    {!resolvingConnections && error && <p className="muted monitoring-error">{error}{sample ? '（下方为上一次成功采集的结果）' : ''}</p>}

    <div className="section-heading"><h3><Activity size={17} /> NPU 设备</h3>
      {stale ? <Badge status="warning">数据过期</Badge>
        : devices.length ? <span>{devices.length} 张设备</span> : <Badge status="pending">采集状态未知</Badge>}
    </div>
    {devices.length ? <div className="npu-grid">{devices.map((device) => <NpuCard key={device.id} device={device} />)}</div>
      : <div className="surface empty"><Cpu size={24} />{sshTarget ? '暂无 NPU 指标' : '这台机器没有登记 SSH 目标，无法采样'}</div>}
  </div>
}
