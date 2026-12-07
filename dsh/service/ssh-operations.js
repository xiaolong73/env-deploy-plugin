import { validateTarget } from '../domain/ssh-target.js'
import { redact } from './log-watch.js'

export async function registeredSshEndpoint({ listConnections, resolveTarget }, target) {
  validateTarget(target)
  const registered = listConnections().find((connection) => connection.target === target)
  if (!registered) throw new Error('请使用 list_ascend_ssh_connections 返回的已登记目标。')
  const { hostname, user: username, port } = await resolveTarget(target, { port: registered.port })
  if (hostname !== registered.address || username !== registered.username || port !== registered.port) {
    throw new Error('SSH 连接身份和登记记录不一致。')
  }
  return { target, hostname, username, port }
}

export function safeSshOutput(text) {
  return redact(text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[REDACTED PRIVATE KEY]'))
}
