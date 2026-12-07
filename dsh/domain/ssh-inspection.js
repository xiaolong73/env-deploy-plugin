import { isIP } from 'node:net'
import { inferredMachineIps, literalIp } from '../shared/machine-addresses.js'

const routeQuery = /^ip (?:-([46]) )?route get ([a-fA-F\d:.]+)$/
const briefAddresses = /^ip -br (?:-4 )?addr(?: show(?: scope global)?)?$/
const interfaceName = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/

const statusQueries = new Set([
  'hostname', 'hostname -s', 'hostname -I', 'uname -sm', 'uname -m', 'uname -a',
  'cat /etc/os-release', 'uptime', 'free -h', 'free -m', 'df -h', 'df -hP',
  'npu-smi info', 'npu-smi info -l', '/usr/local/bin/npu-smi info', '/usr/local/bin/npu-smi info -l',
  'ip addr', 'ip addr show', 'ip -br addr', 'ip -br addr show', 'ip -br -4 addr', 'ip -br -4 addr show',
  'ip -br -4 addr show scope global', 'ip -4 route show',
  'ss -ltn', 'ss -H -ltn', 'ss -ltnp', 'ss -H -ltnp', 'ps -eo pid,comm', 'ps -eo pid,ppid,comm,stat',
  'docker version', "docker version --format '{{.Server.Version}}'", "docker info --format '{{.DockerRootDir}}'",
  'docker ps', 'docker ps -a', 'docker image ls',
])

const inspectionPatterns = [
  /^ip (?:-br |-o )?(?:-4 )?addr show dev [a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/,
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

export function inspectedNetwork(command, stdout) {
  const route = routeQuery.exec(command)
  if (!route && !briefAddresses.test(command)) return
  const lines = stdout.trim().split('\n')
  const addresses = []
  const interfaces = []
  for (const line of lines) {
    const fields = line.trim().split(/\s+/)
    const device = fields.indexOf('dev')
    const name = route ? fields[device + 1] : fields[0].split('@')[0]
    if (!interfaceName.test(name ?? '') || name === 'lo') continue
    if (route) {
      const source = fields.indexOf('src')
      if (device === -1 || source === -1 || literalIp(fields[0]) !== literalIp(route[2])) continue
      addresses.push(fields[source + 1])
    } else {
      if (!['UP', 'DOWN', 'UNKNOWN', 'DORMANT', 'LOWERLAYERDOWN'].includes(fields[1])) continue
      addresses.push(...fields.slice(2).filter((field) => field.includes('/')).map((field) => field.split('/')[0]))
    }
    interfaces.push(name)
  }
  const privateIps = inferredMachineIps(...addresses).privateIps.slice(0, 32)
  const networkInterfaces = [...new Set(interfaces)].slice(0, 32)
  if (privateIps.length || networkInterfaces.length) return { privateIps, networkInterfaces }
}
