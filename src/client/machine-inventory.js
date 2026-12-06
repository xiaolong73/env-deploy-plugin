import { matchingSshConnections } from '../../dsh/domain/ssh-target.js'
import { inferredMachineIps, machineIp } from '../../dsh/shared/machine-addresses.js'

/** @typedef {import('./SessionOperations').TargetMachine} TargetMachine */
/** @typedef {import('./SessionOperations').ProbedMachine} ProbedMachine */
/** @typedef {import('./SessionOperations').SshConnection} SshConnection */

/** @param {TargetMachine} machine */
function identity(machine) {
  const parts = machine.target.split('@')
  return { host: parts[parts.length - 1].toLowerCase(), username: parts.length > 1 ? parts[0] : machine.username, port: machine.port }
}

/** @param {TargetMachine} machine @param {TargetMachine & { connectionAddress?: string }} other */
function machineMatches(machine, other) {
  const left = identity(machine)
  const right = identity(other)
  if (left.username && right.username && left.username !== right.username) return false
  if (left.port !== undefined && right.port !== undefined && left.port !== right.port) return false
  const names = [right.host, other.connectionAddress, other.address, other.publicIp, other.privateIp].filter(Boolean)
  return [left.host, machine.address, machine.publicIp, machine.privateIp].some((value) =>
    value && names.some((name) => name.toLowerCase() === value.toLowerCase()))
}

/** @template {TargetMachine} T @param {TargetMachine} machine @param {T[]} choices @returns {T | undefined} */
export function matchingMachine(machine, choices) {
  const matches = choices.filter((choice) => machineMatches(machine, choice))
  const { host } = identity(machine)
  const exact = matches.filter((choice) => identity(choice).host === host)
  const candidates = exact.length ? exact : matches
  const [first] = candidates
  return first && candidates.every((candidate) => candidate.port === first.port && identity(candidate).username === identity(first).username)
    ? first : undefined
}

/** @param {TargetMachine[]} registered @param {ProbedMachine[]} probes @param {SshConnection[]} connections @returns {TargetMachine[]} */
export function sessionMachines(registered = [], probes = [], connections = []) {
  const used = new Set()
  const machines = registered.map((record) => {
    const { host, username, port } = identity(record)
    const matches = matchingSshConnections(connections, { target: host, address: record.address ?? record.publicIp ?? record.privateIp ?? host, username, port })
    const machine = matches.length === 1 ? { ...record, ...matches[0], id: record.id ?? matches[0].id } : record
    const detected = matchingMachine(machine, probes)
    if (detected) used.add(detected)
    return detected ? withProbe(machine, detected) : machine
  })
  for (const probe of probes) {
    if (used.has(probe) || matchingMachine(probe, machines)) continue
    machines.push(withProbe(probe, probe))
  }
  return machines
}

/** @param {TargetMachine} machine @param {ProbedMachine} detected @returns {TargetMachine} */
function withProbe(machine, detected) {
  return {
    ...machine,
    hostname: machine.hostname ?? detected.hostname,
    address: machineIp(machine.address) ?? machineIp(machine.target) ?? machineIp(detected.address) ?? machine.address ?? detected.address,
    publicIp: machine.publicIp ?? detected.publicIp,
    privateIp: machine.privateIp ?? detected.privateIp,
    privateIps: detected.privateIps,
    username: machine.username ?? detected.username, port: machine.port ?? detected.port,
    networkInterface: machine.networkInterface ?? detected.networkInterface, networkInterfaces: detected.networkInterfaces,
    npuModel: detected.npuModel ?? machine.npuModel, npuCount: detected.npuCount ?? machine.npuCount, npuCards: detected.npuCards,
    probeStatus: detected.reachable ? 'reachable' : 'unreachable',
  }
}

/** @param {TargetMachine} machine */
export function workbenchMachineIps(machine) {
  const inferred = inferredMachineIps(machine.target, machine.address, ...(machine.privateIps ?? []))
  return {
    publicIp: machine.publicIp ?? (machine.privateIp !== inferred.publicIp ? inferred.publicIp : undefined),
    privateIp: machine.privateIp ?? (machine.publicIp !== inferred.privateIp ? inferred.privateIp : undefined),
    privateIps: inferred.privateIps.filter((ip) => ip !== machine.publicIp),
  }
}
