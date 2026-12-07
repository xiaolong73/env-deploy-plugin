import { isIP } from 'node:net'
import { parseNpuSmi } from './npu-status.js'
import { inferredMachineIps, literalIp } from '../shared/machine-addresses.js'

const routeQuery = /^ip (?:-([46]) )?route get ([a-fA-F\d:.]+)$/
const addressQuery = /^ip (?:(-br|-o) )?(?:-4 )?addr(?: show(?: scope global| dev [a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63})?)?$/
const npuQuery = /^(?:\/usr\/local\/bin\/)?npu-smi info$/
const interfaceName = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/

const statusQueries = new Set([
  'hostname', 'hostname -s', 'hostname -I', 'uname -sm', 'uname -m', 'uname -a',
  'cat /etc/os-release', 'uptime', 'free -h', 'free -m', 'df -h', 'df -hP',
  'npu-smi info', 'npu-smi info -l', '/usr/local/bin/npu-smi info', '/usr/local/bin/npu-smi info -l',
  'ip -4 route show',
  'ss -ltn', 'ss -H -ltn', 'ss -ltnp', 'ss -H -ltnp', 'ps -eo pid,comm', 'ps -eo pid,ppid,comm,stat',
  'docker version', "docker version --format '{{.Server.Version}}'", "docker info --format '{{.DockerRootDir}}'",
  'docker ps', 'docker ps -a', 'docker image ls',
])

const inspectionPatterns = [
  addressQuery,
  /^(?:(?:df -hP|stat) (?:-- )?|test -[rwx] )(?:\/[a-zA-Z0-9_./+@:-]*|'\/[a-zA-Z0-9_./+@: -]*'|"\/[a-zA-Z0-9_./+@: -]*")$/,
  /^pgrep -x [a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/,
  /^docker ps(?: -a)? --format '\{\{\.Names\}\}(?: \{\{\.Status\}\}(?: \{\{\.Ports\}\})?)?'$/,
  /^docker image inspect --format '\{\{\.Id\}\}(?: \{\{\.Os\}\}\/\{\{\.Architecture\}\})?' (?:-- )?[a-zA-Z0-9][a-zA-Z0-9_./:@-]{0,239}$/,
  /^docker container inspect --format '\{\{\.State\.Status\}\}' (?:-- )?[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/,
]

function isStatusQuery(query) {
  if (statusQueries.has(query) || inspectionPatterns.some((pattern) => pattern.test(query))) return true
  const route = routeQuery.exec(query)
  if (route) return route[1] ? isIP(route[2]) === Number(route[1]) : Boolean(isIP(route[2]))
  const port = /^ss (?:-H )?-ltn 'sport = :(\d{1,5})'$/.exec(query)
  return Boolean(port && Number(port[1]) >= 1 && Number(port[1]) <= 65535)
}

/** Only return literal status queries. Every command in an && chain must qualify. */
export function readOnlySshInspection(command) {
  if (typeof command !== 'string' || /[\u0000-\u0008\u000a-\u001f\u007f]/.test(command)) return null
  const queries = command.split('&&').map((query) => query.trim())
  return queries.every(isStatusQuery) ? queries.join(' && ') : null
}

function networkFields(addresses, interfaces) {
  const privateIps = inferredMachineIps(...addresses).privateIps.slice(0, 32)
  const networkInterfaces = [...new Set(interfaces)].slice(0, 32)
  if (privateIps.length || networkInterfaces.length) return { privateIps, networkInterfaces }
}

function interfaceAddresses(lines, format) {
  const addresses = []
  const interfaces = []
  let currentInterface
  for (const line of lines) {
    let name, ips
    if (format === '-br') {
      const [iface, state, ...fields] = line.trim().split(/\s+/)
      if (!['UP', 'DOWN', 'UNKNOWN', 'DORMANT', 'LOWERLAYERDOWN'].includes(state)) continue
      name = iface
      ips = fields.filter((field) => field.includes('/')).map((field) => field.split('/')[0])
    } else if (format === '-o') {
      const match = /^\d+:\s+(\S+)\s+inet6?\s+([^\s/]+)\//.exec(line)
      if (!match) continue
      name = match[1]
      ips = [match[2]]
    } else {
      const header = /^\d+:\s+(\S+):\s/.exec(line)
      if (header) currentInterface = header[1]
      const address = /^\s+inet6?\s+([^\s/]+)\//.exec(line)
      if (!header && !address) continue
      name = currentInterface
      ips = address ? [address[1]] : []
    }
    const iface = name?.split('@')[0]
    if (!interfaceName.test(iface ?? '') || iface === 'lo') continue
    interfaces.push(iface)
    addresses.push(...ips)
  }
  return networkFields(addresses, interfaces)
}

export function inspectedMachineFacts(command, stdout) {
  if (command === 'hostname' || command === 'hostname -s') {
    const hostname = stdout.trim()
    if (/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,252}$/.test(hostname)) return { hostname }
    return
  }
  if (command === 'hostname -I') return networkFields(stdout.trim().split(/\s+/), [])
  if (npuQuery.test(command)) {
    const { devices, npuCount: npuCards, names } = parseNpuSmi(stdout)
    if (!devices.length) return
    const [npuModel] = names
    return { npuCards, npuCount: devices.length,
      ...(names.length === 1 && /^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,63}$/.test(npuModel) && { npuModel }) }
  }
  const addresses = addressQuery.exec(command)
  if (addresses) return interfaceAddresses(stdout.split('\n'), addresses[1])
  const route = routeQuery.exec(command)
  if (!route) return
  for (const line of stdout.split('\n')) {
    const fields = line.trim().split(/\s+/)
    if (literalIp(fields[0]) !== literalIp(route[2])) continue
    const device = fields.indexOf('dev')
    const source = fields.indexOf('src')
    const iface = fields[device + 1]
    if (device !== -1 && source !== -1 && interfaceName.test(iface ?? '') && iface !== 'lo') {
      return networkFields([fields[source + 1]], [iface])
    }
  }
}
