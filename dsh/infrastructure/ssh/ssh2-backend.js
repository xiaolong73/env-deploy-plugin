/** ssh2 adapter: configure trusted connections and delegate channel operations. */
import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { execCommand, execStream } from './ssh2-exec-channel.js'
import { uploadFiles } from './ssh2-sftp.js'
import { createConnectionPool } from './ssh-connection-pool.js'
import { passwordFile } from './ssh-credentials.js'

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

function readPassword() {
  const file = passwordFile()
  if (!file) return null
  if (!existsSync(file)) return null
  const value = readFileSync(file, 'utf8').trim()
  return value.length > 0 ? value : null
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

/**
 * 创建后端实例。连接按登录身份、地址、端口和可信指纹复用，
 * 命令、日志和文件传输复用同一条连接的独立通道。
 */
export function createSsh2Backend({
  password = readPassword(), idleTtl, trustedHosts = new Map(),
  createClient = async () => new (await loadSsh2()).Client(),
} = {}) {
  const pool = createConnectionPool({ createClient, idleTtl })

  function targetConfig(target) {
    const chunks = target.split('@')
    const name = chunks.pop().toLowerCase()
    const trusted = trustedHosts.get(name)
    if (!trusted) throw new Error(`未配置 SSH 目标 ${name} 的可信指纹。`)
    const user = chunks[0] ?? trusted.username ?? (process.env.USERNAME || process.env.USER)
    if (!user) throw new Error(`请为 SSH 目标 ${name} 配置登录用户名。`)
    return { ...trusted, user }
  }

  function acquire(target) {
    const { hostname: host, user, port, pins } = targetConfig(target)
    // An existing connection can only satisfy an alias with the same trust policy.
    const key = JSON.stringify([user, host, port, pins.map((pin) => pin.toString('hex')).sort()])
    return pool.acquire(key, () => {
      let verified
      const options = {
        host, port, username: user,
        readyTimeout: CONNECT_TIMEOUT_MS,
        keepaliveInterval: 15_000,
        keepaliveCountMax: 3,
        hostVerifier(key) {
          const actual = createHash('sha256').update(key).digest()
          verified = pins.some((pin) => timingSafeEqual(pin, actual))
          return verified
        },
      }
      if (password) options.password = password
      else if (process.env.SSH_AUTH_SOCK) options.agent = process.env.SSH_AUTH_SOCK
      else {
        const key = defaultPrivateKey()
        if (!key) throw new Error('没有可用凭据：请配置 SSH agent、私钥或本机 SSH 口令。')
        options.privateKey = key
      }
      return {
        options,
        verified: () => verified === true,
        failure(error) {
          if (verified === false) return new Error(`SSH 主机密钥校验失败：${host}:${port}。`)
          if (error?.code === 'ECONNREFUSED') return new Error(`端口不通：${host}:${port}。`)
          if (error?.code === 'ETIMEDOUT' || error?.level === 'client-timeout') return new Error(`SSH 连接超时：${host}:${port}。`)
          if (error?.level === 'client-authentication') return new Error(`SSH 认证失败：${host}:${port}。`)
          return new Error(`SSH 连接失败或已断开：${host}:${port}。`)
        },
      }
    })
  }

  return {
    kind: 'ssh2',
    async run(target, command, options) {
      options?.signal?.throwIfAborted()
      return execCommand(acquire(target), command, options)
    },
    stream(target, command) { return execStream(acquire(target), command) },
    upload(target, request, options) { return uploadFiles(() => acquire(target), request, options) },
    dispose: pool.dispose,
    stats: pool.stats,
    effective(target) {
      const { hostname, user, port } = targetConfig(target)
      return { hostname, user, port }
    },
  }
}
