/** ssh2 adapter: configure trusted connections and delegate channel operations. */
import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { execCommand, execStream } from './ssh2-exec-channel.js'
import { uploadFiles } from './ssh2-sftp.js'
import { createConnectionPool } from './ssh-connection-pool.js'
import { passwordFile, readSshPassword, targetPasswordFile } from './ssh-credentials.js'
import { waitFor } from './ssh2-operation.js'

const CONNECT_TIMEOUT_MS = 15_000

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

function defaultPrivateKey() {
  const home = process.env.USERPROFILE || process.env.HOME || homedir()
  if (!home) return null
  for (const name of ['id_ed25519', 'id_rsa']) {
    const file = join(home, '.ssh', name)
    if (existsSync(file)) return readFileSync(file)
  }
  return null
}

function agentAuthWithDefaultKey(username, getDefaultPrivateKey) {
  let triedAgent = false
  let triedKey = false
  return (methods) => {
    if (methods === null) return 'none'
    if (!methods.includes('publickey')) return false
    if (!triedAgent) {
      triedAgent = true
      return 'agent'
    }
    if (triedKey) return false
    triedKey = true
    try {
      const key = getDefaultPrivateKey()
      return key ? { type: 'publickey', username, key } : false
    } catch {
      return false
    }
  }
}

/**
 * 创建后端实例。连接按登录身份、地址、端口和主机校验策略复用，
 * 命令、日志和文件传输复用同一条连接的独立通道。
 */
export function createSsh2Backend({
  password, idleTtl,
  getTargetPassword = (target) => readSshPassword(targetPasswordFile(target)),
  getDefaultPrivateKey = defaultPrivateKey,
  createClient = async () => new (await loadSsh2()).Client(),
} = {}) {
  const pool = createConnectionPool({ createClient, idleTtl })

  function connectionConfig(target, enrollment) {
    const { hostname: host, user, port, pins } = target
    let verified
    let observed
    const options = {
      host, port, username: user,
      readyTimeout: CONNECT_TIMEOUT_MS,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
    }
    if (pins || enrollment) {
      options.hostVerifier = (key) => {
        const actual = createHash('sha256').update(key).digest()
        verified = pins ? pins.some((pin) => timingSafeEqual(pin, actual)) : !observed || timingSafeEqual(observed, actual)
        if (verified) observed = actual
        return verified
      }
    }
    let loginPassword
    if (enrollment) loginPassword = enrollment.password
    else if (target.readPassword) loginPassword = target.readPassword()
    else loginPassword = getTargetPassword(target) || (pins && (password === undefined ? readSshPassword(passwordFile())?.trim() : password))
    if (loginPassword) options.password = loginPassword
    else if (target.readPassword) throw new Error('找不到该机器保存的 SSH 密码，请检查本机 SSH 凭据配置。')
    else if (process.env.SSH_AUTH_SOCK) {
      options.agent = process.env.SSH_AUTH_SOCK
      if (pins) options.authHandler = agentAuthWithDefaultKey(user, getDefaultPrivateKey)
    } else {
      const key = getDefaultPrivateKey()
      if (!key) throw new Error('没有可用凭据：请配置 SSH agent、私钥或本机 SSH 口令。')
      options.privateKey = key
    }
    return {
      options,
      observed: () => observed,
      verified: () => (!pins && !enrollment) || verified === true,
      failure(error) {
        if (verified === false) return new Error(`SSH 主机密钥校验失败：${host}:${port}。`)
        if (error?.code === 'ECONNREFUSED') return new Error(`端口不通：${host}:${port}。`)
        if (error?.code === 'ETIMEDOUT' || error?.level === 'client-timeout') return new Error(`SSH 连接超时：${host}:${port}。`)
        if (error?.level === 'client-authentication') return new Error(`SSH 认证失败：${host}:${port}。`)
        return new Error(`SSH 连接失败或已断开：${host}:${port}。`)
      },
    }
  }

  function keyOf({ hostname, user, port, pins, connectionId }) {
    return JSON.stringify([user, hostname, port, pins?.map((pin) => pin.toString('hex')).sort(), connectionId])
  }

  function acquire(target) {
    return pool.acquire(keyOf(target), () => connectionConfig(target))
  }

  async function connectPassword(target, password, { signal, commit }) {
    signal?.throwIfAborted()
    const pending = Symbol()
    const config = connectionConfig(target, { password })
    const lease = pool.acquire(pending, () => config)
    try {
      await waitFor(lease.client, signal)
      signal?.throwIfAborted()
      const { record, connection } = commit(config.observed())
      pool.reuse(pending, keyOf(connection))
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
    connectPassword,
    async run(target, command, options) {
      options?.signal?.throwIfAborted()
      return execCommand(acquire(target), command, options)
    },
    stream(target, command) { return execStream(acquire(target), command) },
    upload(target, request, options) { return uploadFiles(() => acquire(target), request, options) },
    dispose: pool.dispose,
    stats: pool.stats,
  }
}
