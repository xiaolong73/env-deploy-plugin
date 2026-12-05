import { parseNpuSmi } from './metrics-sampler.js'
import { parseRouteDev, validateTarget } from '../infrastructure/ssh/remote.js'

/**
 * 真机只读探测：SSH2 后端为同一目标复用连接。
 * 只执行 hostname / hostname -I / npu-smi info / docker version，不写任何远端状态。
 * 用户名缺省时由调用方给出；这里不猜测 root。
 */
export function sshTargetFor({ target, username }) {
  const raw = String(target ?? '').trim()
  if (raw.includes('@')) return validateTarget(raw)
  if (!username) throw new Error('请提供登录用户名（如 root），否则会退化成本机账号。')
  return validateTarget(`${username}@${raw}`)
}

export async function probeMachine({ target, username, role }, { run, resolveTarget, rememberProbe, timeout = 25000 }) {
  const ssh = sshTargetFor({ target, username })
  const [host, addresses, npu, docker, route, config] = await Promise.allSettled([
    run(ssh, ['hostname'], { timeout }),
    run(ssh, ['hostname', '-I'], { timeout }),
    run(ssh, ['npu-smi', 'info'], { timeout }).then((stdout) => {
      const parsed = parseNpuSmi(stdout)
      rememberProbe?.(ssh, parsed)
      return parsed
    }),
    run(ssh, ['docker', 'version', '--format', '{{.Server.Version}}'], { timeout }),
    // 出口网卡：业务 IP 所在的默认路由接口。
    run(ssh, ['ip', '-o', '-4', 'route', 'get', '1.1.1.1'], { timeout }),
    resolveTarget(ssh),
  ])

  const sshConfig = config.status === 'fulfilled' ? (config.value ?? {}) : {}
  const { transport } = sshConfig
  if (host.status === 'rejected' && npu.status === 'rejected') {
    return { target, username, ssh, role, reachable: false, transport, error: host.reason?.message ?? 'SSH 探测失败' }
  }

  const record = {
    target,
    username,
    role,
    ssh,
    transport,
    reachable: host.status === 'fulfilled',
    hostname: host.status === 'fulfilled' ? host.value.trim().split('\n')[0].slice(0, 253) : undefined,
  }
  if (addresses.status === 'fulfilled') {
    const [first] = addresses.value.trim().split(/\s+/).filter((value) => /^\d+\.\d+\.\d+\.\d+$/.test(value))
    if (first) record.address = first
  }
  if (npu.status === 'fulfilled') {
    const { devices, npuCount, names } = npu.value
    record.npuCount = devices.length
    record.npuCards = npuCount
    if (names.length) record.npuModel = names[0].slice(0, 64)
  }
  if (docker.status === 'fulfilled') {
    record.docker = docker.value.trim().split('\n')[0].slice(0, 64) || 'unknown'
  } else {
    record.docker = 'unavailable'
  }
  if (route.status === 'fulfilled') {
    const device = parseRouteDev(route.value)
    if (device) record.networkInterface = device.slice(0, 64)
  }
  if (Number.isInteger(sshConfig.port)) record.port = sshConfig.port
  return record
}
