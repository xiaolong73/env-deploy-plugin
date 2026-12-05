import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'

function decodeBase64(value) {
  if (!value) return null
  const decoded = Buffer.from(value, 'base64')
  return decoded.toString('base64') === value ? decoded : null
}

function matchPattern(pattern, endpoint) {
  let hostIndex = 0
  let patternIndex = 0
  let starIndex = -1
  let starEnd = 0
  while (hostIndex < endpoint.length) {
    const char = pattern[patternIndex]
    if (char === '*') {
      starIndex = patternIndex++
      starEnd = hostIndex
    } else if (char === '?' || char === endpoint[hostIndex]) {
      hostIndex++
      patternIndex++
    } else if (starIndex >= 0) {
      patternIndex = starIndex + 1
      hostIndex = ++starEnd
    } else {
      return false
    }
  }
  return /^\**$/.test(pattern.slice(patternIndex))
}

function matchHosts(hosts) {
  if (hosts.startsWith('|')) {
    const [, version, saltValue, digestValue, extra] = hosts.split('|')
    const salt = decodeBase64(saltValue)
    const digest = decodeBase64(digestValue)
    if (version !== '1' || extra !== undefined || salt?.length !== 20 || digest?.length !== 20) return null
    return (endpoint) => timingSafeEqual(createHmac('sha1', salt).update(endpoint).digest(), digest)
  }

  const patterns = hosts.toLowerCase().split(',')
  const included = patterns.filter((pattern) => !pattern.startsWith('!'))
  const excluded = patterns.filter((pattern) => pattern.startsWith('!')).map((pattern) => pattern.slice(1))
  return (endpoint) => included.some((pattern) => matchPattern(pattern, endpoint))
    && !excluded.some((pattern) => matchPattern(pattern, endpoint))
}

function parseEntry(line) {
  const fields = line.trim().split(/\s+/, 4)
  if (!fields[0] || fields[0].startsWith('#')) return null
  const revoked = fields[0] === '@revoked'
  if (revoked) fields.shift()
  const [hosts, keyType, encodedKey] = fields
  if (!encodedKey || hosts.startsWith('@')) return null
  const key = decodeBase64(encodedKey)
  if (!key || key.length < 4 + keyType.length || key.readUInt32BE() !== keyType.length
    || key.toString('ascii', 4, 4 + keyType.length) !== keyType) return null
  const matches = matchHosts(hosts)
  return matches && { matches, pin: createHash('sha256').update(key).digest('hex'), revoked }
}

export function loadKnownHosts(file) {
  if (!file) return null
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    return () => { throw new Error('无法读取本机 SSH 主机信任文件 known_hosts。', { cause: error }) }
  }
  const entries = raw.split(/\r?\n/).map(parseEntry).filter(Boolean)
  if (!entries.length) return null

  return (hostname, port) => {
    const endpoint = port === 22 ? hostname : `[${hostname}]:${port}`
    const trusted = new Set()
    const revoked = new Set()
    for (const entry of entries) {
      if (entry.matches(endpoint)) (entry.revoked ? revoked : trusted).add(entry.pin)
    }
    if (!trusted.size && !revoked.size) return undefined
    return {
      pins: [...trusted].filter((pin) => !revoked.has(pin)).map((pin) => Buffer.from(pin, 'hex')),
      revoked,
    }
  }
}
