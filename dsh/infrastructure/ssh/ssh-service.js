import { sshCliBackend, validateTarget } from './remote.js'
import { createSsh2Backend, ssh2Available } from './ssh2-backend.js'

const fingerprintPattern = /^SHA256:[A-Za-z0-9+/]{43}$/

export function parseTrustedHosts(raw) {
  if (raw === undefined) return new Map()
  try {
    const input = JSON.parse(raw)
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error()
    return new Map(Object.entries(input).map(([host, entry]) => {
      if (validateTarget(host).includes('@') || !entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error()
      const { port = 22, fingerprints } = entry
      if (!Number.isInteger(port) || port < 1 || port > 65535 || !Array.isArray(fingerprints) || !fingerprints.length) throw new Error()
      const pins = fingerprints.map((pin) => {
        if (typeof pin !== 'string' || !fingerprintPattern.test(pin)) throw new Error()
        const digest = Buffer.from(pin.slice(7), 'base64')
        if (`SHA256:${digest.toString('base64').replace(/=$/, '')}` !== pin) throw new Error()
        return digest
      })
      return [host.toLowerCase(), { port, pins }]
    }))
  } catch {
    throw new Error('DSH_DEPLOY_SSH_TRUST 格式无效：需要按主机名或 IPv4 配置 port 和可信 SHA256 指纹。')
  }
}

/** One instance per process owner. Unpinned targets keep OpenSSH config semantics. */
export async function createSshService({
  mode = process.env.DSH_DEPLOY_SSH_BACKEND,
  trust = process.env.DSH_DEPLOY_SSH_TRUST,
  cli = sshCliBackend(),
  available = ssh2Available,
  createBackend = createSsh2Backend,
} = {}) {
  const trusted = mode === 'cli' ? new Map() : parseTrustedHosts(trust)
  const ssh2 = trusted.size && await available() ? createBackend({ trustedHosts: trusted }) : null
  let disposed = false

  function backendFor(target) {
    if (disposed) throw new Error('SSH 服务已停止。')
    const host = validateTarget(target).split('@').at(-1).toLowerCase()
    if (!trusted.has(host)) return cli
    if (!ssh2) throw new Error('已配置 SSH 主机指纹，但 ssh2 不可用；未自动切换后端。')
    return ssh2
  }

  return {
    async run(target, command, options) { return backendFor(target).run(target, command, options) },
    stream(target, command, options) { return backendFor(target).stream(target, command, options) },
    async upload(target, request, options) { return backendFor(target).upload(target, request, options) },
    /** Resolve connection metadata without opening an SSH connection. */
    async resolveTarget(target) {
      const backend = backendFor(target)
      return { ...await backend.effective(target), transport: backend.kind }
    },
    dispose() {
      if (disposed) return
      disposed = true
      ssh2?.dispose()
    },
  }
}
