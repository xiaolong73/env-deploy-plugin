import { dirname, join } from 'node:path'
import { validateSshEndpoint } from '../../domain/ssh-target.js'
import { knownHostsFile, trustFile } from './ssh-credentials.js'
import { loadKnownHosts } from './known-hosts.js'
import { createSsh2Backend, ssh2Available } from './ssh2-backend.js'
import { createSshTargetResolver, loadTrustedHosts } from './ssh-target-resolver.js'
import { openSshWorkbenchStore, workbenchTargetId } from './ssh-workbench-store.js'

export { parseTrustedHosts } from './ssh-target-resolver.js'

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
  const targets = createSshTargetResolver({ trusted, knownHosts, workbench })
  const ssh2 = (workbench || trusted.size || knownHosts) && await available() ? createBackend() : null
  const enrolling = new Set()
  let disposed = false

  function requireTarget(target, port) {
    if (disposed) throw new Error('SSH 服务已停止。')
    const config = targets.resolve(target, port)
    if (!ssh2) throw new Error('ssh2 不可用，请检查插件的 ssh2 依赖。')
    return config
  }

  return {
    listConnections: () => workbench?.list() ?? [],
    async registerConnection(request, { signal } = {}) {
      if (disposed) throw new Error('SSH 服务已停止。')
      if (!workbench) throw new Error('找不到本机 SSH 配置目录。')
      if (!ssh2) throw new Error('ssh2 不可用，请检查插件的 ssh2 依赖。')
      const endpoint = validateSshEndpoint(request)
      const { hostname, port } = endpoint
      if (trusted.has(workbenchTargetId(endpoint))) throw new Error('SSH 机器标识与现有别名冲突。')
      const password = request.password
      if (typeof password !== 'string' || !password.length || password.length > 1024) throw new Error('请提供有效的 SSH 密码。')
      const key = JSON.stringify([hostname, port])
      if (enrolling.has(key)) throw new Error(`正在测试 ${hostname}:${port} 的 SSH 连接，请稍后再试。`)
      enrolling.add(key)
      try {
        const { target, save } = targets.prepareEnrollment(endpoint)
        return await ssh2.connectPassword(target, password, {
          signal,
          commit(observed) {
            signal?.throwIfAborted()
            if (disposed) throw new Error('SSH 服务已停止。')
            const record = save(password, observed)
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
