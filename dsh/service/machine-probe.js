import { probeDeployment, validateDeployment } from './deployment-probe.js'
import { parseNpuSmi } from './metrics-sampler.js'
import { validateTarget } from '../domain/ssh-target.js'

/** 从 `ip -o -4 route get ...` 输出里取出口网卡。 */
export function parseRouteDev(text) {
  return /(?:^|\s)dev\s+(\S+)/.exec(String(text))?.[1] ?? null
}

/**
 * 真机只读探测：SSH2 后端为同一目标复用连接。
 * 只执行 hostname / hostname -I / npu-smi info / docker version，不写任何远端状态。
 * 用户名可由调用方给出，也可由 SSH 服务根据目标配置解析。
 */
export function sshTargetFor({ target, username }) {
  const raw = String(target ?? '').trim()
  if (raw.includes('@') || !username) return validateTarget(raw)
  return validateTarget(`${username}@${raw}`)
}

export async function probeMachine({ target, username, role, port: requestedPort }, { run, resolveTarget, rememberProbe, timeout = 25000, deployment = undefined }) {
  if (deployment !== undefined) validateDeployment(deployment)
  const requested = sshTargetFor({ target, username })
  const { transport, port, user } = await resolveTarget(requested, { port: requestedPort })
  const ssh = sshTargetFor({ target, username: user ?? username })
  const login = ssh.includes('@') ? ssh.split('@')[0] : user ?? username
  const options = { timeout, port: port ?? undefined }
  const [host, addresses, npu, docker, route] = await Promise.allSettled([
    run(ssh, ['hostname'], options),
    run(ssh, ['hostname', '-I'], options),
    run(ssh, ['npu-smi', 'info'], options).then((stdout) => {
      const parsed = parseNpuSmi(stdout)
      rememberProbe?.(ssh, parsed, options.port)
      if (requestedPort === undefined && options.port !== undefined) rememberProbe?.(ssh, parsed)
      return parsed
    }),
    run(ssh, ['docker', 'version', '--format', '{{.Server.Version}}'], options),
    // 出口网卡：业务 IP 所在的默认路由接口。
    run(ssh, ['ip', '-o', '-4', 'route', 'get', '1.1.1.1'], options),
  ])

  if (host.status === 'rejected' && npu.status === 'rejected') {
    return { target, username: login, ssh, role, reachable: false, transport, port: options.port, error: host.reason?.message ?? 'SSH 探测失败' }
  }

  const record = {
    target,
    username: login,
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
  if (Number.isInteger(port)) record.port = port
  if (deployment !== undefined) {
    record.deployment = await probeDeployment(deployment, command => run(ssh, command, options), npu.status === 'fulfilled' ? npu.value : null)
  }
  return record
}
