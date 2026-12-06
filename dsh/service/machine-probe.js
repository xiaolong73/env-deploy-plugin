import { probeDeployment, validateDeployment } from './deployment-probe.js'
import { parseNpuSmi } from './metrics-sampler.js'
import { validateTarget } from '../domain/ssh-target.js'
import { redact } from './log-watch.js'

const commands = [
  ['hostname'],
  ['hostname', '-I'],
  ['npu-smi', 'info'],
  ['docker', 'version', '--format', '{{.Server.Version}}'],
  ['ip', '-o', '-4', 'route', 'get', '1.1.1.1'],
  ['uname', '-sm'],
  ['df', '-hP', '/'],
]

export function probeText(text) {
  return redact(String(text ?? '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ''))
}

async function inspectCommand(execute, command) {
  const name = command.join(' ')
  try {
    const result = await execute(command)
    const stdout = probeText(result.stdout)
    const stderr = probeText(result.stderr)
    const limit = command[0] === 'npu-smi' ? 4096 : 1024
    return {
      stdout,
      evidence: {
        command: name, exitCode: result.exitCode, stdout: stdout.slice(0, limit), stderr: stderr.slice(0, 512),
        truncated: Boolean(result.truncated || stdout.length > limit || stderr.length > 512),
      },
    }
  } catch (error) {
    return { evidence: { command: name, exitCode: null, error: probeText(error?.message).slice(0, 300) || 'SSH 命令未完成' } }
  }
}

/** 从 `ip -o -4 route get ...` 输出里取出口网卡。 */
export function parseRouteDev(text) {
  return /(?:^|\s)dev\s+(\S+)/.exec(String(text))?.[1] ?? null
}

/**
 * 真机只读探测：SSH2 后端为同一目标复用连接。
 */
export function sshTargetFor({ target, username }) {
  const raw = String(target ?? '').trim()
  if (raw.includes('@') || !username) return validateTarget(raw)
  return validateTarget(`${username}@${raw}`)
}

export async function probeMachine({ target, username, role, port: requestedPort }, {
  run, runDetailed, resolveTarget, rememberProbe, timeout = 25000, deployment, signal,
}) {
  if (deployment !== undefined) validateDeployment(deployment)
  signal?.throwIfAborted()
  const requested = sshTargetFor({ target, username })
  const { transport, port, user } = await resolveTarget(requested, { port: requestedPort })
  const ssh = sshTargetFor({ target, username: user ?? username })
  const login = ssh.includes('@') ? ssh.split('@')[0] : user ?? username
  const options = { timeout, port: port ?? undefined, ...(signal && { signal }) }
  const execute = runDetailed ? (command) => runDetailed(ssh, command, options)
    : async (command) => ({ stdout: await run(ssh, command, options), exitCode: 0 })
  const results = await Promise.all(commands.map((command) => inspectCommand(execute, command)))
  signal?.throwIfAborted()
  const checks = results.map(({ evidence }) => evidence)
  const [host, addresses, npu, docker, route] = results.map(({ stdout, evidence }) => evidence.exitCode === 0 ? stdout : undefined)

  const record = {
    target,
    username: login,
    role,
    ssh,
    transport,
    reachable: checks.some(({ exitCode }) => exitCode !== null),
    checks,
  }
  if (Number.isInteger(port)) record.port = port
  if (!record.reachable) {
    record.error = checks[0].error ?? 'SSH 探测未取得任何命令的退出码'
    return record
  }
  if (host) record.hostname = host.trim().split('\n')[0].slice(0, 253) || undefined
  if (addresses) {
    const first = addresses.trim().split(/\s+/).find((value) => /^\d+\.\d+\.\d+\.\d+$/.test(value))
    if (first) record.address = first
  }
  const parsed = npu === undefined ? null : parseNpuSmi(npu)
  if (parsed) {
    const { devices, npuCount, names } = parsed
    rememberProbe?.(ssh, parsed, options.port)
    if (requestedPort === undefined && options.port !== undefined) rememberProbe?.(ssh, parsed)
    record.npuCount = devices.length
    record.npuCards = npuCount
    if (names.length) record.npuModel = names[0].slice(0, 64)
  }
  record.docker = docker === undefined ? 'unavailable' : docker.trim().split('\n')[0].slice(0, 64) || 'unknown'
  if (route) {
    const device = parseRouteDev(route)
    if (device) record.networkInterface = device.slice(0, 64)
  }
  if (deployment !== undefined) {
    record.deployment = await probeDeployment(deployment, command => {
      signal?.throwIfAborted()
      return run(ssh, command, options)
    }, parsed)
    signal?.throwIfAborted()
    record.deploymentScope = deployment
  }
  return record
}
