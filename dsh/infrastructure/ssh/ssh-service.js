import { dirname, join } from 'node:path'
import { validateSshCredential, validateSshEndpoint } from '../../domain/ssh-target.js'
import { sshTargetsFile } from './ssh-credentials.js'
import { createSsh2Backend, ssh2Available, sshConnectionKey } from './ssh2-backend.js'
import { createSshTargetResolver, loadSshTargets } from './ssh-target-resolver.js'
import { openSshWorkbenchStore, workbenchTargetId } from './ssh-workbench-store.js'

/** @typedef {string | string[]} RemoteCommand */
/** @typedef {Pick<import('node:events').EventEmitter, 'on' | 'once'> & {
 *   stdout: import('node:stream').Readable, stderr: import('node:stream').Readable, kill(): unknown
 * }} RemoteStream */
/** @typedef {{
 *   run(target: string, command: RemoteCommand, options?: { port?: number, timeout?: number, signal?: AbortSignal }): Promise<string>,
 *   runDetailed(target: string, command: RemoteCommand, options?: { port?: number, timeout?: number, signal?: AbortSignal }):
 *     Promise<{ stdout: string, stderr: string, exitCode: number | null, truncated: boolean }>,
 *   stream(target: string, command: RemoteCommand, options?: { port?: number, purpose?: 'log', signal?: AbortSignal }): RemoteStream,
 *   targetKey(target: string, options?: { port?: number }): string,
 *   upload(target: string, request: { directory: string, files: { name: string, body: string | Uint8Array }[], verify?: boolean },
 *          options?: { port?: number, signal?: AbortSignal }): Promise<{ destination: string, files: { name: string, sha256?: string }[] }>,
 *   uploadLocalFile(target: string, request: { source: Awaited<ReturnType<typeof import('./local-upload-source.js').inspectLocalUpload>>, remotePath: string },
 *          options?: { port?: number, signal?: AbortSignal }): Promise<number>,
 *   inspectRemoteFiles(target: string, request: { directory: string, files: { name: string }[] },
 *          options?: { port?: number, signal?: AbortSignal }): Promise<({ name: string, sha256: string } | { name: string, status: 'missing' | 'unreadable' })[]>,
 *   resolveTarget(target: string, options?: { port?: number }): Promise<{ hostname: string | null, user: string | null, port: number | null, transport: string }>,
 *   registerConnection(request: { hostname: string, port?: number, username: string } & ({ password: string } | { privateKey: string }), options?: { signal?: AbortSignal }): Promise<object>,
 *   listConnections(): object[],
 *   dispose(): void
 * }} SshService */

/**
 * The owning process shares one SSH2 service and disposes it on shutdown.
 * @returns {Promise<SshService>}
 */
export async function createSshService({
  trust: rawTargets = process.env.DSH_DEPLOY_SSH_TRUST,
  configPath = sshTargetsFile(),
  workbenchPath = configPath && join(dirname(configPath), 'ssh-workbench'),
  available = ssh2Available,
  createBackend = createSsh2Backend,
} = {}) {
  const configured = loadSshTargets(rawTargets, configPath)
  const workbench = workbenchPath && openSshWorkbenchStore(workbenchPath)
  const resolve = createSshTargetResolver({ configured, workbench })
  const ssh2 = await available() ? createBackend() : null
  const enrolling = new Set()
  let disposed = false

  function requireTarget(target, port) {
    if (disposed) throw new Error('SSH 服务已停止。')
    const config = resolve(target, port)
    if (!ssh2) throw new Error('ssh2 不可用，请检查插件的 ssh2 依赖。')
    return config
  }

  return {
    listConnections: () => workbench?.list() ?? [],
    async registerConnection(request, { signal } = {}) {
      if (disposed) throw new Error('SSH 服务已停止。')
      if (!workbench) throw new Error('找不到本机 SSH 配置目录。')
      if (!ssh2) throw new Error('ssh2 不可用，请检查插件的 ssh2 依赖。')
      const endpoint = validateSshEndpoint({ ...request, port: request.port === undefined ? 22 : request.port })
      const credential = validateSshCredential(request)
      const { hostname, port, username: user } = endpoint
      const key = workbenchTargetId(endpoint)
      if (configured.has(key)) throw new Error('SSH 机器标识与现有别名冲突。')
      if (enrolling.has(key)) throw new Error(`正在测试 ${hostname}:${port} 的 SSH 连接，请稍后再试。`)
      enrolling.add(key)
      try {
        return await ssh2.connect({ hostname, port, user }, credential, {
          signal,
          commit() {
            signal?.throwIfAborted()
            if (disposed) throw new Error('SSH 服务已停止。')
            const record = workbench.save(endpoint, credential)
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
    async runDetailed(target, command, { port, timeout, signal } = {}) {
      const config = requireTarget(target, port)
      return ssh2.run(config, command, { timeout, signal, captureResult: true })
    },
    stream(target, command, { port, purpose, signal } = {}) {
      const config = requireTarget(target, port)
      return ssh2.stream(config, command, { purpose, signal })
    },
    targetKey(target, { port } = {}) {
      return sshConnectionKey(requireTarget(target, port))
    },
    async upload(target, request, { port, signal } = {}) {
      const config = requireTarget(target, port)
      return ssh2.upload(config, request, { signal })
    },
    async uploadLocalFile(target, request, { port, signal } = {}) {
      const config = requireTarget(target, port)
      return ssh2.uploadLocalFile(config, request, { signal })
    },
    async download(target, request, { port, signal } = {}) {
      const config = requireTarget(target, port)
      return ssh2.download(config, request, { signal })
    },
    async inspectRemoteFiles(target, request, { port, signal } = {}) {
      const config = requireTarget(target, port)
      return ssh2.inspectRemoteFiles(config, request, { signal })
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
