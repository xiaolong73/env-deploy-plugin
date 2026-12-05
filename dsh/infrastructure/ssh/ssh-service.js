import { readFileSync } from 'node:fs'
import { validateTarget } from '../../domain/ssh-target.js'
import { knownHostsFile, trustFile } from './ssh-credentials.js'
import { loadKnownHosts } from './known-hosts.js'
import { createSsh2Backend, ssh2Available } from './ssh2-backend.js'

/** @typedef {string | string[]} RemoteCommand */
/** @typedef {Pick<import('node:events').EventEmitter, 'on' | 'once'> & {
 *   stdout: import('node:stream').Readable, stderr: import('node:stream').Readable, kill(): unknown
 * }} RemoteStream */
/** @typedef {{
 *   run(target: string, command: RemoteCommand, options?: { timeout?: number, signal?: AbortSignal }): Promise<string>,
 *   stream(target: string, command: RemoteCommand): RemoteStream,
 *   upload(target: string, request: { directory: string, files: { name: string, body: string | Uint8Array }[], verify?: boolean },
 *          options?: { signal?: AbortSignal }): Promise<{ destination: string, files: { name: string, sha256?: string }[] }>,
 *   resolveTarget(target: string): Promise<{ hostname: string | null, user: string | null, port: number | null, transport: string }>,
 *   dispose(): void
 * }} SshService */

const fingerprintPattern = /^SHA256:[A-Za-z0-9+/]{43}$/

export function parseTrustedHosts(raw, source = 'DSH_DEPLOY_SSH_TRUST') {
  if (raw === undefined) return new Map()
  try {
    const input = JSON.parse(raw)
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error()
    const entries = new Map()
    for (const [name, entry] of Object.entries(input)) {
      const alias = validateTarget(name).toLowerCase()
      if (alias.includes('@') || entries.has(alias) || !entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error()
      const { hostname = alias, username, port = 22, fingerprints, allowUnverified = false } = entry
      if (validateTarget(hostname).includes('@')
        || (username !== undefined && (typeof username !== 'string' || !/^[a-zA-Z0-9_][\w.-]*$/.test(username)))) throw new Error()
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error()
      if (typeof allowUnverified !== 'boolean') throw new Error()
      if (fingerprints !== undefined && (!Array.isArray(fingerprints) || !fingerprints.length)) throw new Error()
      const pins = fingerprints?.map((pin) => {
        if (typeof pin !== 'string' || !fingerprintPattern.test(pin)) throw new Error()
        const digest = Buffer.from(pin.slice(7), 'base64')
        if (`SHA256:${digest.toString('base64').replace(/=$/, '')}` !== pin) throw new Error()
        return digest
      })
      entries.set(alias, { hostname: hostname.toLowerCase(), username, port, pins, allowUnverified })
    }
    return entries
  } catch {
    throw new Error(`${source} 格式无效。请检查 hostname、username、port、fingerprints 和 allowUnverified。`)
  }
}

function loadTrustedHosts(trust, configPath) {
  const fromEnvironment = parseTrustedHosts(trust)
  if (!configPath) return fromEnvironment
  let raw
  try {
    raw = readFileSync(configPath, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return fromEnvironment
    throw new Error('无法读取本机 SSH 信任配置 ssh-trust.json。', { cause: error })
  }
  return new Map([...parseTrustedHosts(raw, 'ssh-trust.json'), ...fromEnvironment])
}

/**
 * The owning process shares one SSH2 service and disposes it on shutdown.
 * @returns {Promise<SshService>}
 */
export async function createSshService({
  trust = process.env.DSH_DEPLOY_SSH_TRUST,
  configPath = trustFile(),
  knownHostsPath = knownHostsFile(),
  available = ssh2Available,
  createBackend = createSsh2Backend,
} = {}) {
  const trusted = loadTrustedHosts(trust, configPath)
  const knownHostPins = loadKnownHosts(knownHostsPath)
  const ssh2 = (trusted.size || knownHostPins) && await available() ? createBackend() : null
  let disposed = false

  function requireTarget(target) {
    if (disposed) throw new Error('SSH 服务已停止。')
    const parts = validateTarget(target).split('@')
    const name = parts.pop().toLowerCase()
    const { hostname, username, port, allowUnverified, pins = knownHostPins?.(hostname, port) } = trusted.get(name) ?? { hostname: name, port: 22 }
    if (pins?.length === 0) {
      throw new Error(`SSH 目标 ${hostname}:${port} 在本机 known_hosts 中的主机密钥已撤销。`)
    }
    if (!pins && !allowUnverified) {
      throw new Error(`SSH 目标 ${hostname}:${port} 缺少可信指纹或直连配置。请检查本机 known_hosts、ssh-trust.json 或 DSH_DEPLOY_SSH_TRUST。`)
    }
    if (!ssh2) throw new Error('ssh2 不可用，请检查插件的 ssh2 依赖。')
    const user = parts[0] ?? username ?? (process.env.USERNAME || process.env.USER)
    if (!user) throw new Error(`请为 SSH 目标 ${name} 配置登录用户名。`)
    return { hostname, user, port, pins }
  }

  return {
    async run(target, command, { timeout, signal } = {}) {
      const config = requireTarget(target)
      return ssh2.run(config, command, { timeout, signal })
    },
    stream(target, command) {
      const config = requireTarget(target)
      return ssh2.stream(config, command)
    },
    async upload(target, request, { signal } = {}) {
      const config = requireTarget(target)
      return ssh2.upload(config, request, { signal })
    },
    /** Resolve connection metadata without opening an SSH connection. */
    async resolveTarget(target) {
      const { hostname, user, port } = requireTarget(target)
      return { hostname, user, port, transport: 'ssh2' }
    },
    dispose() {
      if (disposed) return
      disposed = true
      ssh2?.dispose()
    },
  }
}
