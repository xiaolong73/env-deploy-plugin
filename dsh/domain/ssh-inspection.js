import { isIP } from 'node:net'

const statusQueries = new Set([
  'hostname', 'hostname -s', 'hostname -I', 'uname -sm', 'uname -m', 'uname -a',
  'cat /etc/os-release', 'uptime', 'free -h', 'free -m', 'df -hP',
  'npu-smi info', 'npu-smi info -l', '/usr/local/bin/npu-smi info', '/usr/local/bin/npu-smi info -l',
  'ip addr', 'ip -br addr', 'ip -br -4 addr', 'ip -br -4 addr show scope global', 'ip -4 route show',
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
  const route = /^ip (?:-4 )?route get ([\d.]+)$/.exec(query)
  if (route) return isIP(route[1]) === 4
  const port = /^ss (?:-H )?-ltn 'sport = :(\d{1,5})'$/.exec(query)
  return Boolean(port && Number(port[1]) >= 1 && Number(port[1]) <= 65535)
}

/** Only return literal status queries. Every command in an && chain must qualify. */
export function readOnlySshInspection(command) {
  if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(command)) return null
  const queries = command.split('&&').map((query) => query.trim())
  return queries.every(isStatusQuery) ? queries.join(' && ') : null
}
