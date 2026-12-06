import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { passwordFile, readSshPassword, targetPasswordFile } from './ssh-credentials.js'

const CONNECT_TIMEOUT_MS = 15_000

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

export function createSsh2ConnectionConfig({
  password,
  getTargetPassword = (target) => readSshPassword(targetPasswordFile(target)),
  getDefaultPrivateKey = defaultPrivateKey,
}) {
  return function connectionConfig(target, enrollment) {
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
}
