/** ssh2 adapter: configure trusted connections and delegate channel operations. */
import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { execCommand, execStream } from './ssh2-exec-channel.js'
import { uploadScripts } from './ssh2-sftp.js'
import { createConnectionPool } from './ssh-connection-pool.js'
import { passwordFile } from './remote.js'

const CONNECT_TIMEOUT_MS = 15_000

/** 动态加载 ssh2；没有配置可信目标时无需加载。 */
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

/** SSH 服务在启用指纹配置时检查 ssh2 是否可用。 */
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
 * 解析 `user@host`。
 * 没有用户名时退回本机账号名——与 ssh 命令行行为一致；
 * 但调用方应当始终传 user@host（validateTarget 允许省略，这里只是兜底）。
 */
function parseTarget(target) {
  const raw = String(target ?? '').trim()
  const at = raw.lastIndexOf('@')
  if (at > 0) return { user: raw.slice(0, at), host: raw.slice(at + 1) }
  return { user: process.env.USERNAME || process.env.USER || 'root', host: raw }
}

/**
 * 创建后端实例。连接按 `user@host:port` 复用：同一台机器只认证一次，
 * 之后的多条命令（包括监控页三条并发的采样）共用同一条连接的多条通道。
 */
export function createSsh2Backend({
  password = readPassword(), idleTtl, trustedHosts = new Map(),
  createClient = async () => new (await loadSsh2()).Client(),
} = {}) {
  const pool = createConnectionPool({ createClient, idleTtl })

  function acquire(target) {
    const { host: rawHost, user } = parseTarget(target)
    const host = rawHost.toLowerCase()
    const trusted = trustedHosts.get(host)
    if (!trusted) throw new Error(`未配置 SSH 主机 ${host} 的可信指纹。`)
    const { port, pins } = trusted
    return pool.acquire(`${user}@${host}:${port}`, () => {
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
    upload(target, request, options) { return uploadScripts(() => acquire(target), request, options) },
    dispose: pool.dispose,
    stats: pool.stats,
    effective(target) {
      const { host, user } = parseTarget(target)
      return { hostname: host, user, port: trustedHosts.get(host.toLowerCase())?.port ?? null }
    },
  }
}
