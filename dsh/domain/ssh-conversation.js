// Treat commas and semicolons before prose as separators for unquoted values.
const passwordField = /(?:^|[ \t,，;；])(?:\*\*)?(?:(?:ssh|登录)[ \t]*)?(?:密码|口令|\bpassword\b|\bpasswd\b)(?:\*\*)?[ \t]*(?:[:：=是为][ \t]*)?(?:`([^`\r\n]+)`|"([^"\r\n]+)"|'([^'\r\n]+)'|([!-~]+?)(?=$|[^!-~]|[,;](?=[ \t]+\S|[\u3400-\u9fff])))/gim
const accountField = /(?:^|[ \t,，;；])(?:\*\*)?(?:ssh[ \t]*)?(?:用户(?:名)?|账号|帐号|账户|帐户|\busername\b|\buser\b)(?:\*\*)?[ \t]*[:：=]?[ \t]*`?([a-z0-9_][\w.-]{0,63})/gim
const portField = /(?:^|[ \t,，;；])(?:-p[ \t]+|(?:\*\*)?(?:ssh[ \t]*)?(?:端口|\bport\b)(?:\*\*)?[ \t]*[:：=]?[ \t]*)(\d+)(?!\d)/gim
const endpointField = /(?:\b[a-z0-9_][\w.-]*@([a-z0-9][\w.-]*)|\b((?:\d{1,3}\.){3}\d{1,3})\b|(?:^|[ \t,，;；])(?:主机(?:名)?|地址|\bhostname\b|\bhost\b|\bip\b)[ \t]*[:：=][ \t]*`?([a-z0-9][\w.-]*))/gim

function valuesOf(text, pattern, value) {
  return new Set([...text.matchAll(pattern)].map(value))
}

function endpointAddresses(text) {
  return valuesOf(text, endpointField, (match) => (match[1] ?? match[2] ?? match[3]).toLowerCase())
}

function credentialsIn(text, target, username) {
  const passwords = valuesOf(text, passwordField, (match) => match[1] ?? match[2] ?? match[3] ?? match[4])
  const [password] = passwords
  if (passwords.size !== 1 || password.length > 1024 || /^\*+$/.test(password)) return undefined
  const destination = text.replace(passwordField, ' ')
  const hostname = target.hostname.toLowerCase()
  const escaped = hostname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const host = new RegExp(`(?<![a-z0-9_.-])(?:([a-z0-9_][\\w.-]*)@)?${escaped}(?![a-z0-9_.-])(?::(\\d+))?`, 'gi')
  const hosts = [...destination.matchAll(host)]
  if (!hosts.length) return undefined
  if ([...endpointAddresses(destination)].some((address) => address !== hostname)) return undefined

  const users = valuesOf(destination, accountField, (match) => match[1])
  const ports = valuesOf(destination, portField, (match) => Number(match[1]))
  for (const [, user, port] of hosts) {
    if (user) users.add(user)
    if (port) ports.add(Number(port))
  }
  if (users.size !== 1 || ports.size > 1 || ([...ports][0] ?? 22) !== (target.port ?? 22)) return undefined
  const [account] = users
  if (username && account !== username) return undefined
  return { hostname, port: target.port ?? 22, username: account, password }
}

function machineRecords(text) {
  const records = [[]]
  let previous = new Set()
  for (const line of text.split(/\r?\n/)) {
    const addresses = endpointAddresses(line.replace(passwordField, ' '))
    if (addresses.size && previous.size && [...addresses].some((address) => !previous.has(address))) records.push([])
    if (addresses.size) previous = addresses
    records.at(-1).push(line)
  }
  return records.map((record) => record.join('\n'))
}

// Only direct user messages can supply credentials. Match the destination
// before handing any password to SSH, including when several hosts were listed.
export function conversationSshCredentials(messages, target, username) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const { role, source, content } = messages[i]
    if (role !== 'user' || source?.kind !== 'user') continue
    const text = content.filter(({ type }) => type === 'text').map(({ text }) => text).join('\n')
    const complete = credentialsIn(text, target, username)
    if (complete) return complete
    const namedEndpoints = endpointAddresses(text.replace(passwordField, ' '))
    if (namedEndpoints.size < 2) continue
    const rows = machineRecords(text).flatMap((record) => {
      const credentials = credentialsIn(record, target, username)
      return credentials ? [credentials] : []
    })
    if (rows.length) return rows.every(({ password }) => password === rows[0].password) ? rows[0] : undefined
  }
}
