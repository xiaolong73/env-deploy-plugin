const targetPattern = /^(?:[a-zA-Z0-9_][\w.-]*@)?[a-zA-Z0-9][\w.-]*$/
const workbenchTargetPattern = /^ssh-[a-f0-9]{32}$/
export const SSH_PASSWORD_MAX_LENGTH = 1024
export const SSH_PRIVATE_KEY_MAX_LENGTH = 64 * 1024

export const isWorkbenchTarget = (target) => workbenchTargetPattern.test(target)

export function validateTarget(target) {
  if (typeof target !== 'string' || target.length > 253 || !targetPattern.test(target)) {
    throw new Error('请提供有效的 SSH 别名或 user@host。')
  }
  return target
}

export function validateSshPort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SSH 端口必须为 1 到 65535 的整数。')
  return port
}

export function validateSshEndpoint({ hostname, port, username } = {}) {
  if (typeof hostname !== 'string' || validateTarget(hostname).includes('@')) {
    throw new Error('请提供有效的 SSH 主机名或 IPv4 地址。')
  }
  validateSshPort(port)
  if (typeof username !== 'string' || !/^[a-zA-Z0-9_][\w.-]{0,63}$/.test(username)) {
    throw new Error('请提供有效的 SSH 用户名。')
  }
  return { hostname: hostname.toLowerCase(), port, username }
}

export function validateSshCredential({ password, privateKey } = {}) {
  if ((password === undefined) === (privateKey === undefined)) {
    throw new Error('请提供 SSH 密码或私钥，两者选一。')
  }
  if (password !== undefined) {
    if (typeof password !== 'string' || !password.length || password.length > SSH_PASSWORD_MAX_LENGTH) {
      throw new Error('请提供有效的 SSH 密码。')
    }
    return { password }
  }
  if (typeof privateKey !== 'string' || !privateKey.trim() || privateKey.length > SSH_PRIVATE_KEY_MAX_LENGTH) {
    throw new Error('请提供有效的 SSH 私钥内容。')
  }
  return { privateKey }
}

/**
 * @template {{ target: string, address: string, port: number, username: string }} Connection
 * @param {Connection[]} connections
 * @param {{ target?: string, address?: string, port?: number, username?: string }} requested
 */
export function matchingSshConnections(connections, { target, address, port, username }) {
  const id = target?.toLowerCase()
  const host = address?.toLowerCase()
  const exact = id && connections.find((connection) => connection.target === id)
  return (exact ? [exact] : connections).filter((connection) => (exact || connection.address === host)
    && (port === undefined || connection.port === port)
    && (username === undefined || connection.username === username))
}
