import { readFileSync } from 'node:fs'
import { isWorkbenchTarget, validateSshPort, validateTarget } from '../../domain/ssh-target.js'

export function parseSshTargets(raw, source = 'DSH_DEPLOY_SSH_TRUST') {
  if (raw === undefined) return new Map()
  try {
    const input = JSON.parse(raw)
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error()
    const entries = new Map()
    for (const [name, entry] of Object.entries(input)) {
      const alias = validateTarget(name).toLowerCase()
      if (alias.includes('@') || entries.has(alias) || !entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error()
      const { hostname = alias, username, port = 22 } = entry
      if (validateTarget(hostname).includes('@')
        || (username !== undefined && (typeof username !== 'string' || !/^[a-zA-Z0-9_][\w.-]*$/.test(username)))) throw new Error()
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error()
      entries.set(alias, { hostname: hostname.toLowerCase(), username, port })
    }
    return entries
  } catch {
    throw new Error(`${source} 格式无效。请检查 hostname、username 和 port。`)
  }
}

export function loadSshTargets(rawTargets, configPath) {
  const fromEnvironment = parseSshTargets(rawTargets)
  if (!configPath) return fromEnvironment
  let raw
  try {
    raw = readFileSync(configPath, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return fromEnvironment
    throw new Error('无法读取本机 SSH 目标配置 ssh-trust.json。', { cause: error })
  }
  return new Map([...parseSshTargets(raw, 'ssh-trust.json'), ...fromEnvironment])
}

export function createSshTargetResolver({ configured, workbench }) {
  const endpoints = [...configured.values()]
  /** 已接入工作台的机器，允许直接用它的地址（IP 或主机名）指代，取同一份凭据。 */
  function byAddress(name) {
    if (typeof workbench?.list !== 'function') return undefined
    const records = workbench.list().filter((record) => record?.address?.toLowerCase() === name)
    return records.length === 1 ? records[0] : undefined
  }
  return function resolve(target, requestedPort) {
    const parts = validateTarget(target).split('@')
    const name = parts.pop().toLowerCase()
    if (requestedPort !== undefined) validateSshPort(requestedPort)
    const connection = workbench?.read(name) ?? byAddress(name)
    if (connection) {
      if (parts[0] && parts[0] !== connection.username) throw new Error('SSH 目标已绑定登录账号，请使用登记的机器标识。')
      const { address: hostname, port, username: user } = connection
      if (requestedPort !== undefined && requestedPort !== port) {
        throw new Error(`SSH 目标 ${hostname} 已绑定端口 ${port}，与对话指定的端口 ${requestedPort} 不一致。`)
      }
      return {
        hostname, port, user, connectionId: connection.target ?? name,
        readCredential: () => workbench.readCredential(connection.target ?? name),
      }
    }

    const entry = configured.get(name)
    if (isWorkbenchTarget(name) && !entry) throw new Error('找不到已接入的 SSH 机器。')
    const hostname = entry?.hostname ?? name
    const port = requestedPort ?? entry?.port ?? 22
    const user = parts[0] ?? entry?.username ?? (process.env.USERNAME || process.env.USER)
    if (!user) throw new Error(`请为 SSH 目标 ${name} 配置登录用户名。`)
    const useSharedPassword = endpoints.some((endpoint) => endpoint.hostname === hostname && endpoint.port === port
      && (endpoint.username === undefined || endpoint.username === user))
    return { hostname, user, port, useSharedPassword }
  }
}
