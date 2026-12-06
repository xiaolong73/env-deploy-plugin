/** @param {string} value */
export function validIPv4(value) {
  return /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(value) && value.split('.').every((part) => Number(part) <= 255)
}

/** @param {unknown} value */
export function literalIp(value) {
  if (typeof value !== 'string') return undefined
  if (validIPv4(value)) return value
  if (/^[\da-f:.]*:[\da-f:.]+$/i.test(value) && URL.canParse(`http://[${value}]`)) {
    return new URL(`http://[${value}]`).hostname.slice(1, -1)
  }
}

/** @param {string} [value] */
export function machineIp(value) {
  const host = value?.trim().split('@').at(-1)?.replace(/^\[([^\]]+)\]$/, '$1')
  if (!host) return undefined
  return literalIp(host) ?? (/^[\da-f:.]*:[\da-f:.]+%[\w.-]+$/i.test(host) && literalIp(host.split('%')[0]) ? host : undefined)
}

/** @param {string} ip */
function scope(ip) {
  if (ip.includes(':')) {
    if (/^f[cd]/i.test(ip)) return 'private'
    if (/^[23]/i.test(ip) && !/^2001:db8:/i.test(ip)) return 'public'
    return
  }
  const [a, b, c] = ip.split('.').map(Number)
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127)) return 'private'
  if (a === 0 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 192 && b === 0 && [0, 2].includes(c))
    || (a === 198 && [18, 19].includes(b)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) return
  return 'public'
}

/** Infer display addresses from known literals. An ambiguous private address needs a confirmed choice.
 * @param {...(string | undefined)} values
 */
export function inferredMachineIps(...values) {
  const ips = [...new Set(values.flatMap((value) => {
    const ip = machineIp(value)
    return ip ? [ip] : []
  }))]
  const privateIps = ips.filter((ip) => scope(ip) === 'private')
  return { publicIp: ips.find((ip) => scope(ip) === 'public'),
    privateIp: privateIps.length === 1 ? privateIps[0] : undefined, privateIps }
}
