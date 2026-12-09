/** ssh2 adapter: configure connections and delegate channel operations. */
import { execCommand, execStream } from './ssh2-exec-channel.js'
import { downloadFiles, inspectRemoteFiles, uploadFiles, uploadLocalFile } from './ssh2-sftp.js'
import { createConnectionPool } from './ssh-connection-pool.js'
import { createSsh2ConnectionConfig } from './ssh2-connection-config.js'
import { waitFor } from './ssh2-operation.js'

/** 动态加载 ssh2，让未配置远端目标时仍可使用工作台预览。 */
async function loadSsh2() {
  try {
    const loaded = await import('ssh2')
    const Client = loaded.Client ?? loaded.default?.Client
    if (typeof Client !== 'function') throw new Error('ssh2 里没有 Client')
    return { Client }
  } catch (error) {
    throw new Error(
      '缺少 ssh2 依赖：在插件目录执行 `npm install --ignore-scripts --cache .npm-cache ssh2` 后重启 DSH',
      { cause: error },
    )
  }
}

/** 在启用远端操作时验证宿主的 ssh2 依赖。 */
export async function ssh2Available() {
  try {
    await loadSsh2()
    return true
  } catch {
    return false
  }
}

export function sshConnectionKey({ hostname, user, port, connectionId }) {
  return JSON.stringify([user, hostname, port, connectionId])
}

/**
 * 创建后端实例。连接按登录身份、地址和端口复用，
 * 命令、日志和文件传输复用同一条连接的独立通道。
 */
export function createSsh2Backend({
  password, idleTtl, getTargetPassword, getDefaultPrivateKey, quota = {},
  createClient = async () => new (await loadSsh2()).Client(),
} = {}) {
  const { openTimeout, closeTimeout, ...admission } = quota
  const pool = createConnectionPool({ ...admission, createClient, idleTtl })
  const connectionConfig = createSsh2ConnectionConfig({ password, getTargetPassword, getDefaultPrivateKey })

  function channelFor(target, purpose) {
    const key = sshConnectionKey(target)
    return (signal) => pool.acquireChannel(key, () => connectionConfig(target), purpose, signal)
  }

  async function connect(target, credential, { signal, commit }) {
    signal?.throwIfAborted()
    const pending = Symbol()
    const config = connectionConfig(target, credential)
    const lease = pool.acquire(pending, () => config)
    try {
      await waitFor(lease.client, signal)
      signal?.throwIfAborted()
      const { record, connection } = commit()
      pool.reuse(pending, sshConnectionKey(connection))
      return record
    } catch (error) {
      pool.close(pending, error)
      throw error
    } finally {
      lease.release()
    }
  }

  return {
    kind: 'ssh2',
    connect,
    async run(target, command, options) {
      options?.signal?.throwIfAborted()
      return execCommand(channelFor(target), command, { ...options, openTimeout, closeTimeout })
    },
    stream(target, command, { purpose, signal } = {}) {
      return execStream(channelFor(target, purpose), command, { signal, openTimeout, closeTimeout })
    },
    upload(target, request, options) {
      return uploadFiles(channelFor(target), request, { ...options, openTimeout, closeTimeout })
    },
    uploadLocalFile(target, request, options) {
      return uploadLocalFile(channelFor(target), request, { ...options, openTimeout, closeTimeout })
    },
    download(target, request, options) {
      return downloadFiles(channelFor(target), request, { ...options, openTimeout, closeTimeout })
    },
    inspectRemoteFiles(target, request, options) {
      return inspectRemoteFiles(channelFor(target), request, { ...options, openTimeout, closeTimeout })
    },
    dispose: pool.dispose,
    stats: pool.stats,
  }
}
