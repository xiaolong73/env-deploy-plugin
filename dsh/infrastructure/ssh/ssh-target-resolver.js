import { readFileSync } from 'node:fs'
import { validateSshPort, validateTarget } from '../../domain/ssh-target.js'
import { isWorkbenchTarget } from './ssh-workbench-store.js'

const fingerprintPattern = /^SHA256:[A-Za-z0-9+/]{43}$/

const fingerprintOf = (digest) => `SHA256:${digest.toString('base64').replace(/=$/, '')}`

function decodeFingerprint(pin) {
  if (typeof pin !== 'string' || !fingerprintPattern.test(pin)) throw new Error('SSH 主机指纹格式无效。')
  const digest = Buffer.from(pin.slice(7), 'base64')
  if (fingerprintOf(digest) !== pin) throw new Error('SSH 主机指纹格式无效。')
  return digest
}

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

export function loadTrustedHosts(trust, configPath) {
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

function allowedPins(hostname, port, pins, known) {
  const allowed = pins && known?.revoked.size ? pins.filter((pin) => !known.revoked.has(pin.toString('hex'))) : pins
  if (allowed?.length === 0) {
    throw new Error(`SSH 目标 ${hostname}:${port} 在本机 known_hosts 中的主机密钥已撤销。`)
  }
  return allowed
}

export function createSshTargetResolver({ trusted, knownHosts, workbench }) {
  function resolve(target, requestedPort) {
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
    const user = parts[0] ?? entry?.username ?? (process.env.USERNAME || process.env.USER)
    if (!user) throw new Error(`请为 SSH 目标 ${name} 配置登录用户名。`)
    return { hostname, user, port, pins }
  }

  function prepareEnrollment(endpoint) {
    const { hostname, port, username } = endpoint
    const known = knownHosts?.(hostname, port)
    const identity = workbench.identity(endpoint)
    const explicit = [...trusted.values()].filter((entry) => entry.hostname === hostname && entry.port === port && entry.pins)
      .flatMap((entry) => entry.pins)
    const knownPins = explicit.length ? explicit : known?.pins
    const pins = allowedPins(hostname, port, identity?.fingerprints.map(decodeFingerprint) ?? knownPins, known)

    return {
      target: { hostname, port, user: username, pins },
      save(password, observed) {
        const observedFingerprint = fingerprintOf(observed)
        return workbench.save(endpoint, password, identity ?? {
          fingerprints: pins ? [...new Set(pins.map(fingerprintOf))] : [observedFingerprint],
          source: explicit.length ? 'manual' : knownPins ? 'known_hosts' : 'tofu',
          establishedAt: new Date().toISOString(),
        }, observedFingerprint)
      },
    }
  }

  return { resolve, prepareEnrollment }
}
