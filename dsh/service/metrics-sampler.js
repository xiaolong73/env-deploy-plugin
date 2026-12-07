import { validateSshPort, validateTarget } from '../domain/ssh-target.js'
import { parseNpuSmi } from '../domain/npu-status.js'

export { parseNpuSmi } from '../domain/npu-status.js'

/**
 * 采样宿主机 NPU 与主机资源，产出工作台「监控」页使用的 MachineMetrics。
 *
 * 只读：SSH 上只执行 npu-smi info / free -m / df -BG /，不接受任何用户输入拼进命令。
 * 基础 SSH 服务负责连接和认证，Host 注入远端命令执行能力。
 */

export function parseMemInfo(text) {
  const line = String(text).split('\n').find((row) => /^Mem:/i.test(row.trim()))
  if (!line) return null
  const [total, used] = line.trim().split(/\s+/).slice(1).map(Number)
  if (!Number.isFinite(total) || !Number.isFinite(used) || total <= 0) return null
  return { total: Math.round(total / 1024), used: Math.round(used / 1024) }
}

export function parseDiskUsage(text) {
  const rows = String(text).split('\n').map((row) => row.trim()).filter(Boolean)
  const line = rows.filter((row) => row.endsWith('/')).pop()
    ?? rows.find((row) => /\/dev\/|overlay/.test(row))
  if (!line) return null
  // 按空白切分取「数值+可选 G」的字段，避免把 /dev/vda1 里的数字当成容量。
  const sizes = line.split(/\s+/)
    .map((token) => /^(\d+)G?$/.exec(token))
    .filter((match) => match)
    .map((match) => Number(match[1]))
  if (sizes.length < 3) return null
  return { total: sizes[0], used: sizes[1], available: sizes[2] }
}

const memoryMarker = '__DSH_METRICS_MEMORY__'
const diskMarker = '__DSH_METRICS_DISK__'
// One SSH authentication and one exec channel. Bound each optional Linux host command separately.
const metricsCommand = ['sh', '-c', `'npu-smi info || exit $?
printf "\\n%s\\n" ${memoryMarker}
timeout 2s free -m || :
printf "\\n%s\\n" ${diskMarker}
timeout 2s df -BG / || :'`]

export function createMetricsSampler({ run, ttl = 30000, timeout = 25000, now = Date.now }) {
  const cache = new Map()
  const pending = new Map()
  const keyOf = (target, port) => JSON.stringify([target, port])

  function reading(target, parsed, sampledAt, mem, disk) {
    const details = {
      '连接目标': target,
      'NPU 拓扑': `${parsed.npuCount} 卡 × ${parsed.chipCount} 芯片`,
      '设备型号': parsed.names.join('、') || '未知',
      '采集方式': 'ssh + npu-smi info',
    }
    // 主机资源是补充信息，采集失败不影响 NPU 数据。
    const memInfo = mem ? parseMemInfo(mem) : null
    if (memInfo) details['主机内存'] = `${memInfo.used} / ${memInfo.total} GiB`
    const diskInfo = disk ? parseDiskUsage(disk) : null
    if (diskInfo) details['系统盘'] = `${diskInfo.used} / ${diskInfo.total} GB（剩余 ${diskInfo.available} GB）`
    const collectedAt = new Date(sampledAt).toLocaleTimeString('zh-CN', { hour12: false })
    return { collectedAt, sampledAt, status: 'current', source: 'sampled', devices: parsed.devices, details }
  }

  async function collect(target, port) {
    const fail = (error) => ({ collectedAt: null, status: 'unavailable', source: 'sampled', devices: [], details: {}, error })
    try {
      const stdout = await run(target, metricsCommand, { port, timeout, signal: AbortSignal.timeout(timeout) })
      const [npu, resources = ''] = String(stdout).split(memoryMarker)
      const [mem, disk] = resources.split(diskMarker)
      const parsed = parseNpuSmi(npu)
      if (!parsed.devices.length) return fail('npu-smi 未返回 NPU 状态，可能是驱动或权限问题。')
      return reading(target, parsed, now(), mem, disk)
    } catch (error) {
      return fail(error?.message ?? 'npu-smi 采集失败')
    }
  }

  async function sample({ target, machineId = target, port, refresh = false }) {
    target = validateTarget(target)
    if (port !== undefined) validateSshPort(port)
    const key = keyOf(target, port)
    let inFlight = pending.get(key)
    if (!inFlight) {
      const hit = cache.get(key)
      if (!refresh && hit && now() - hit.sampledAt < ttl) return { ...hit, machineId }
      inFlight = collect(target, port)
      pending.set(key, inFlight)
    }
    const value = await inFlight
    if (pending.get(key) === inFlight) {
      pending.delete(key)
      if (!value.error) cache.set(key, value)
    }
    return { ...value, machineId }
  }

  return {
    sample,
    clear() { cache.clear(); pending.clear() },
  }
}
