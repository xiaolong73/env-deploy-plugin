import { inferredMachineIps, machineIp } from '../../dsh/shared/machine-addresses.js'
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
  /** @type {Map<string, { label: string, rank: number }>} */
  const labels = new Map()
  for (const machine of machines) {
    const inferred = inferredMachineIps(machine.address, machine.ip, machine.target, machine.ssh, machine.hostname).publicIp
    const publicIp = machine.publicIp ?? (inferred !== machine.privateIp ? inferred : undefined)
    const ip = publicIp ?? displayIp(machine)
    const rank = machine.publicIp ? 3 : publicIp ? 2 : ip ? 1 : 0
    for (const key of [machine.id, machine.target, machine.ssh]) {
      const previous = key ? labels.get(key) : undefined
      if (key && (!previous || (rank > 0 && rank >= previous.rank))) {
        labels.set(key, { label: ip ?? machineName(machine), rank })
      }
    }
  }
  return (id) => labels.get(id)?.label ?? machineName({ target: id })
}
