import { detectAskpass, sshCliBackend, validateTarget } from '../infrastructure/ssh/remote.js'

/**
 * 采样宿主机 NPU 与主机资源，产出工作台「监控」页使用的 MachineMetrics。
 *
 * 只读：SSH 上只执行 npu-smi info / free -m / df -BG /，不接受任何用户输入拼进命令。
 * 连接、认证与超时由 ./remote.js 统一负责（Host 注入 SSH 服务）。
 */

// 远端执行与认证相关的工具从这里透传，保持既有调用方与测试的导入路径不变。
export {
  askpassHelper, credentialsDir, detectAskpass, passwordFile, sshArgs, sshEnv, validateTarget,
} from '../infrastructure/ssh/remote.js'

/**
 * 解析 `npu-smi info` 的表格。
 *
 * 真机输出形态（Ascend910，2 芯片/卡）：
 *   | 0     Ascend910           | OK            | 215.9     54     0 / 0      |   ← 卡头：NPU ID、型号、健康、功耗、温度
 *   | 0     0                   | 0000:9D:00.0  | 100      0 / 0    61673/ 65536 |  ← 芯片行：Chip、Phy-ID、Bus-Id、AICore%、Memory、HBM
 * 第二张表是进程表（含 "Process id"），必须在它之前停止解析。
 * Phy-ID 即 /dev/davinciN 的编号，故直接用作设备 id。
 */
export function parseNpuSmi(text) {
  const found = []
  const names = new Set()
  let card = null
  let chipCount = 0
  let inProcessTable = false

  for (const line of String(text).split('\n')) {
    if (/process\s+(?:id|name)/i.test(line)) { inProcessTable = true; continue }
    if (inProcessTable || !line.startsWith('|')) continue
    const parts = line.split('|')
    if (parts.length !== 5) continue
    const head = parts[1].trim().split(/\s+/)
    const health = parts[2].trim()
    const tail = parts[3].trim()

    // 卡头：第一列是 NPU ID，第二列是型号名（非数字）；列标题行（Chip/Phy-ID）在这里被排除。
    if (/^\d+$/.test(head[0]) && head.length >= 2 && !/^\d+$/.test(head[1])) {
      const reading = /^(-|\d+(?:\.\d+)?)\s+(\d+)/.exec(tail)
      card = {
        npu: Number(head[0]),
        name: head[1],
        health,
        power: reading && reading[1] !== '-' ? Number(reading[1]) : null,
        temperature: reading ? Number(reading[2]) : null,
      }
      names.add(head[1])
      continue
    }

    // 芯片行：两列都是数字；没有对应卡头就丢弃，避免误吃进程表残留。
    if (!card || head.length !== 2 || !/^\d+$/.test(head[0]) || !/^\d+$/.test(head[1])) continue
    const usage = /^(\d+(?:\.\d+)?)\s+(\d+)\s*\/\s*(\d+)\s+(\d+)\s*\/\s*(\d+)$/.exec(tail)
    if (!usage) continue
    const chip = Number(head[0])
    chipCount = Math.max(chipCount, chip + 1)
    found.push({
      id: Number(head[1]),
      npu: card.npu,
      chip,
      name: card.name,
      health: /^ok$/i.test(card.health) ? 'healthy'
        : /warn|alarm|critical|fault/i.test(card.health) ? 'warning' : 'unknown',
      utilization: Math.round(Number(usage[1])),
      // HBM 以 MiB 上报，面板按 GiB 显示。
      memoryUsed: Math.round(Number(usage[4]) / 1024 * 10) / 10,
      memoryTotal: Math.round(Number(usage[5]) / 1024 * 10) / 10,
      temperature: card.temperature,
      power: card.power,
    })
  }

  // Phy-ID 若重复或缺失，退回按输出顺序编号，保证 id 唯一且与 davinci 顺序一致。
  const ids = new Set(found.map(({ id }) => id))
  const devices = found.map((device, index) => ({
    ...device, id: ids.size === found.length ? device.id : index,
  })).sort((left, right) => left.id - right.id)

  return { devices, npuCount: new Set(devices.map(({ npu }) => npu)).size, chipCount, names: [...names] }
}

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

export function createMetricsSampler({ run = sshCliBackend().run, ttl = 30000, timeout = 25000, now = Date.now, detect = detectAskpass } = {}) {
  const cache = new Map()
  const pending = new Map()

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

  async function collect(target) {
    const askpass = detect()
    const auth = askpass ? 'password' : 'key'
    const fail = (error) => ({ collectedAt: null, status: 'unavailable', source: 'sampled', auth, devices: [], details: {}, error })
    try {
      const stdout = await run(target, metricsCommand, { timeout, askpass, signal: AbortSignal.timeout(timeout) })
      const [npu, resources = ''] = String(stdout).split(memoryMarker)
      const [mem, disk] = resources.split(diskMarker)
      const parsed = parseNpuSmi(npu)
      if (!parsed.devices.length) return fail('npu-smi 未返回 NPU 状态，可能是驱动或权限问题。')
      return { ...reading(target, parsed, now(), mem, disk), auth }
    } catch (error) {
      return fail(error?.message ?? 'npu-smi 采集失败')
    }
  }

  async function sample({ target, machineId = target, refresh = false }) {
    target = validateTarget(target)
    let inFlight = pending.get(target)
    if (!inFlight) {
      const hit = cache.get(target)
      if (!refresh && hit && now() - hit.sampledAt < ttl) return { ...hit, machineId }
      inFlight = collect(target)
      pending.set(target, inFlight)
    }
    const value = await inFlight
    if (pending.get(target) === inFlight) {
      pending.delete(target)
      if (!value.error) cache.set(target, value)
    }
    return { ...value, machineId }
  }

  return {
    sample,
    rememberProbe(target, parsed) {
      if (!parsed.devices.length) return
      cache.set(target, reading(target, parsed, now()))
    },
    clear() { cache.clear(); pending.clear() },
  }
}
