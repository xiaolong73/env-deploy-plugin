import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { validateSshEndpoint, validateSshPort, validateTarget } from '../../domain/ssh-target.js'
import { knownHostsFile, trustFile } from './ssh-credentials.js'
import { loadKnownHosts } from './known-hosts.js'
import { createSsh2Backend, ssh2Available } from './ssh2-backend.js'
import { isWorkbenchTarget, openSshWorkbenchStore, workbenchTargetId } from './ssh-workbench-store.js'

/** @typedef {string | string[]} RemoteCommand */
/** @typedef {Pick<import('node:events').EventEmitter, 'on' | 'once'> & {
 *   stdout: import('node:stream').Readable, stderr: import('node:stream').Readable, kill(): unknown
 * }} RemoteStream */
/** @typedef {{
 *   run(target: string, command: RemoteCommand, options?: { port?: number, timeout?: number, signal?: AbortSignal }): Promise<string>,
 *   stream(target: string, command: RemoteCommand, options?: { port?: number }): RemoteStream,
 *   upload(target: string, request: { directory: string, files: { name: string, body: string | Uint8Array }[], verify?: boolean },
 *          options?: { port?: number, signal?: AbortSignal }): Promise<{ destination: string, files: { name: string, sha256?: string }[] }>,
 *   resolveTarget(target: string, options?: { port?: number }): Promise<{ hostname: string | null, user: string | null, port: number | null, transport: string }>,
 *   registerConnection(request: { hostname: string, port: number, username: string, password: string }, options?: { signal?: AbortSignal }): Promise<object>,
 *   listConnections(): object[],
 *   dispose(): void
 * }} SshService */

const fingerprintPattern = /^SHA256:[A-Za-z0-9+/]{43}$/

function decodeFingerprint(pin) {
  if (typeof pin !== 'string' || !fingerprintPattern.test(pin)) throw new Error('SSH 主机指纹格式无效。')
  const digest = Buffer.from(pin.slice(7), 'base64')
  if (fingerprintOf(digest) !== pin) throw new Error('SSH 主机指纹格式无效。')
  return digest
}

const fingerprintOf = (digest) => `SHA256:${digest.toString('base64').replace(/=$/, '')}`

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
      const pins = fingerprints?.map(decodeFingerprint)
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
  workbenchPath = configPath && join(dirname(configPath), 'ssh-workbench'),
  available = ssh2Available,
  createBackend = createSsh2Backend,
} = {}) {
  const trusted = loadTrustedHosts(trust, configPath)
  const knownHosts = loadKnownHosts(knownHostsPath)
  const workbench = workbenchPath && openSshWorkbenchStore(workbenchPath)
  const ssh2 = (workbench || trusted.size || knownHosts) && await available() ? createBackend() : null
  const enrolling = new Set()
  let disposed = false

  function allowedPins(hostname, port, pins, known) {
    const allowed = pins && known?.revoked.size ? pins.filter((pin) => !known.revoked.has(pin.toString('hex'))) : pins
    if (allowed?.length === 0) {
      throw new Error(`SSH 目标 ${hostname}:${port} 在本机 known_hosts 中的主机密钥已撤销。`)
    }
    return allowed
  }

  function requireTarget(target, requestedPort) {
    if (disposed) throw new Error('SSH 服务已停止。')
    const parts = validateTarget(target).split('@')
    const name = parts.pop().toLowerCase()
    if (requestedPort !== undefined) validateSshPort(requestedPort)
    const connection = workbench?.read(name)
    if (connection) {
      if (parts[0] && parts[0] !== connection.username) throw new Error('SSH 目标已绑定登录账号，请使用登记的机器标识。')
      const { address: hostname, port, username: user } = connection
      if (requestedPort !== undefined && requestedPort !== port) {
        throw new Error(`SSH 目标 ${hostname} 已绑定端口 ${port}，与对话指定的端口 ${requestedPort} 不一致。`)
      }
      const pins = workbench.identity({ hostname, port })?.fingerprints.map(decodeFingerprint)
      if (!pins?.length) throw new Error(`SSH 目标 ${hostname}:${port} 缺少已保存的主机指纹。`)
      if (!ssh2) throw new Error('ssh2 不可用，请检查插件的 ssh2 依赖。')
      return {
        hostname, port, user, connectionId: name,
        pins: allowedPins(hostname, port, pins, knownHosts?.(hostname, port)),
        readPassword: () => workbench.password(name),
      }
    }
    if (isWorkbenchTarget(name) && !trusted.has(name)) throw new Error('找不到已接入的 SSH 机器。')
    const entry = trusted.get(name)
    const hostname = entry?.hostname ?? name
    const port = requestedPort ?? entry?.port ?? 22
    const configured = entry?.port === port ? entry.pins : undefined
    const allowUnverified = entry?.port === port && entry.allowUnverified
    const known = knownHosts?.(hostname, port)
    const pins = allowedPins(hostname, port, configured ?? known?.pins, known)
    if (!pins && !allowUnverified) {
      if (entry && requestedPort !== undefined && requestedPort !== entry.port) {
        throw new Error(`SSH 别名 ${name} 登记的端口是 ${entry.port}，与对话指定的端口 ${requestedPort} 不一致。请确认端口，或为 ${hostname}:${requestedPort} 单独配置主机信任。`)
      }
      throw new Error(`SSH 目标 ${hostname}:${port} 缺少可信指纹或直连配置。已接入的机器请使用已保存的 SSH 目标。新机器请先接入 SSH，或在运行 DSH 的机器上为该地址和端口配置 known_hosts、ssh-trust.json 或 DSH_DEPLOY_SSH_TRUST。`)
    }
    if (!ssh2) throw new Error('ssh2 不可用，请检查插件的 ssh2 依赖。')
    const user = parts[0] ?? entry?.username ?? (process.env.USERNAME || process.env.USER)
    if (!user) throw new Error(`请为 SSH 目标 ${name} 配置登录用户名。`)
    return { hostname, user, port, pins }
  }

  return {
    listConnections: () => workbench?.list() ?? [],
    async registerConnection(request, { signal } = {}) {
      if (disposed) throw new Error('SSH 服务已停止。')
      if (!workbench) throw new Error('找不到本机 SSH 配置目录。')
      if (!ssh2) throw new Error('ssh2 不可用，请检查插件的 ssh2 依赖。')
      const endpoint = validateSshEndpoint(request)
      const { hostname, port, username } = endpoint
      if (trusted.has(workbenchTargetId(endpoint))) throw new Error('SSH 机器标识与现有别名冲突。')
      const password = request.password
      if (typeof password !== 'string' || !password.length || password.length > 1024) throw new Error('请提供有效的 SSH 密码。')
      const key = JSON.stringify([hostname, port])
      if (enrolling.has(key)) throw new Error(`正在测试 ${hostname}:${port} 的 SSH 连接，请稍后再试。`)
      enrolling.add(key)
      try {
        const known = knownHosts?.(hostname, port)
        const identity = workbench.identity(endpoint)
        const explicit = [...trusted.values()].filter((entry) => entry.hostname === hostname && entry.port === port && entry.pins)
          .flatMap((entry) => entry.pins)
        const knownPins = explicit.length ? explicit : known?.pins
        const pins = allowedPins(hostname, port, identity?.fingerprints.map(decodeFingerprint) ?? knownPins, known)
        const target = { hostname, port, user: username, pins }
        const save = (observed) => {
          signal?.throwIfAborted()
          if (disposed) throw new Error('SSH 服务已停止。')
          const observedFingerprint = fingerprintOf(observed)
          return workbench.save(endpoint, password, identity ?? {
            fingerprints: pins ? [...new Set(pins.map(fingerprintOf))] : [observedFingerprint],
            source: explicit.length ? 'manual' : knownPins ? 'known_hosts' : 'tofu',
            establishedAt: new Date().toISOString(),
          }, observedFingerprint)
        }
        return await ssh2.connectPassword(target, password, {
          signal,
          commit(observed) {
            const record = save(observed)
            return { record, connection: requireTarget(record.target) }
          },
        })
      } finally {
        enrolling.delete(key)
      }
    },
    async run(target, command, { port, timeout, signal } = {}) {
      const config = requireTarget(target, port)
      return ssh2.run(config, command, { timeout, signal })
    },
    stream(target, command, { port } = {}) {
      const config = requireTarget(target, port)
      return ssh2.stream(config, command)
    },
    async upload(target, request, { port, signal } = {}) {
      const config = requireTarget(target, port)
      return ssh2.upload(config, request, { signal })
    },
    /** Resolve connection metadata without opening an SSH connection. */
    async resolveTarget(target, { port } = {}) {
      const { hostname, user, port: resolvedPort } = requireTarget(target, port)
      return { hostname, user, port: resolvedPort, transport: 'ssh2' }
    },
    dispose() {
      if (disposed) return
      disposed = true
      ssh2?.dispose()
    },
  }
}
