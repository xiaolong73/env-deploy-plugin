import { machineIp } from '../../dsh/shared/machine-addresses.js'
export { machineIp, validIPv4 } from '../../dsh/shared/machine-addresses.js'

/** @typedef {{ id?: string, target?: string, ssh?: string, address?: string, ip?: string, hostname?: string, publicIp?: string, privateIp?: string }} MachineAddress */
/** @typedef {(id: string) => string} MachineLabel */

/** @param {MachineAddress} machine */
function displayIp(machine) {
  return machine.publicIp ?? machine.privateIp ?? machineIp(machine.address) ?? machineIp(machine.ip) ?? machineIp(machine.target) ?? machineIp(machine.hostname)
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
