/** @typedef {{ id?: string, target?: string, ssh?: string, address?: string, ip?: string, hostname?: string }} MachineAddress */
/** @typedef {(id: string) => string} MachineLabel */

/** @param {string} value */
export function validIPv4(value) {
  return /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(value) && value.split('.').every((part) => Number(part) <= 255)
}

/** @param {string} [value] */
export function machineIp(value) {
  const host = value?.trim().split('@').at(-1)?.replace(/^\[([^\]]+)\]$/, '$1')
  if (!host) return undefined
  if (validIPv4(host)) return host
  if (/^[\da-f:.]*:[\da-f:.]+(?:%[\w.-]+)?$/i.test(host) && URL.canParse(`http://[${host.split('%')[0]}]`)) return host
  return undefined
}

/** @param {MachineAddress} machine */
function displayIp(machine) {
  return machineIp(machine.address) ?? machineIp(machine.ip) ?? machineIp(machine.target) ?? machineIp(machine.hostname)
}

/** @param {MachineAddress} machine */
export function machineName(machine) {
  return displayIp(machine) ?? (machine.hostname || machine.target || machine.address || machine.ip || machine.id || '—')
}

/** @param {MachineAddress[]} machines @returns {MachineLabel} */
export function machineLabels(machines) {
  /** @type {Map<string, string>} */
  const labels = new Map()
  for (const machine of machines) {
    const ip = displayIp(machine)
    for (const key of [machine.id, machine.target, machine.ssh]) {
      if (key && (ip || !labels.has(key))) labels.set(key, ip ?? machineName(machine))
    }
  }
  return (id) => labels.get(id) ?? machineName({ target: id })
}
