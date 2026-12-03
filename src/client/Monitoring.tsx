import { useState } from 'react'
import { Activity, Clock3, Cpu, Gauge, Server, Thermometer, Zap } from 'lucide-react'
import type { Machine, MachineMetrics, NpuMetrics } from './model'
import { Badge, Disclosure, Meter } from './ui'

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

export function Monitoring({ machines, metrics, initialMachineId }: {
  machines: Machine[]
  metrics: MachineMetrics[]
  initialMachineId?: string
}) {
  const [machineId, setMachineId] = useState(initialMachineId)
  const machine = machines.find((item) => item.id === machineId) ?? machines[0]
  const current = metrics.find((item) => item.machineId === machine?.id)

  return <div className="tab-content">
    <header className="tab-page-heading">
      <h2>机器监控</h2>
      <label className="machine-select"><Server size={16} />
        <select aria-label="选择目标机器" disabled={!machine} value={machine?.id ?? ''} onChange={(event) => setMachineId(event.target.value)}>
          {!machine && <option value="">暂无机器</option>}
          {machines.map((item) => <option value={item.id} key={item.id}>{item.hostname}</option>)}
        </select>
      </label>
    </header>

      <section className="surface machine-summary">
        <span className="summary-icon"><Server size={23} /></span>
        <div><h3 className="mono">{machine?.hostname ?? '暂无监控数据'}</h3><p className="mono">{machine ? `${machine.ip} · ${machine.npuType} × ${machine.npuCount}` : '—'}</p></div>
        <Badge status={!machine ? 'pending' : machine.online ? 'success' : 'failed'}>{!machine ? '未采集' : machine.online ? '在线' : '离线'}</Badge>
        <small className="quiet machine-time"><Clock3 size={14} />{current?.collectedAt ? `更新于 ${current.collectedAt}` : '采集时间未知'}</small>
      </section>
      <div className="section-heading"><h3><Activity size={17} /> NPU 设备</h3>
        {current?.status === 'stale' ? <Badge status="warning">数据过期</Badge> : current?.status === 'current' ? <span>{current.devices.length} 张设备</span> : <Badge status="pending">采集状态未知</Badge>}
      </div>
      {current?.devices.length ? <div className="npu-grid">{current.devices.map((device) => <NpuCard key={device.id} device={device} />)}</div>
        : <div className="surface empty"><Cpu size={24} />暂无 NPU 指标</div>}
      <div className="overview-details monitoring-details">
        <Disclosure title="主机资源与容器">
          {current && Object.keys(current.details).length > 0 ? <dl className="detail-grid">
            {Object.entries(current.details).map(([label, value]) => <div key={label}><dt>{label}</dt><dd className="mono">{value}</dd></div>)}
          </dl> : <p className="muted">主机资源指标未知</p>}
        </Disclosure>
        <Disclosure title="NPU 历史趋势"><p className="muted">暂无历史样本</p></Disclosure>
      </div>
  </div>
}
