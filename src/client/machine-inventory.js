import { isWorkbenchTarget, matchingSshConnections } from '../../dsh/domain/ssh-target.js'
import { inferredMachineIps, machineIp } from '../../dsh/shared/machine-addresses.js'

/** @typedef {import('./SessionOperations').TargetMachine} TargetMachine */
/** @typedef {import('./SessionOperations').ProbedMachine} ProbedMachine */
/** @typedef {import('./SessionOperations').SshConnection} SshConnection */
/** @typedef {import('./model').Machine} Machine */
/** @typedef {Machine & { username?: string, aliases?: string[] }} MonitoringMachine */

/** @param {TargetMachine} machine */
function identity(machine) {
  const parts = machine.target.split('@')
  return { host: parts[parts.length - 1].toLowerCase(), username: parts.length > 1 ? parts[0] : machine.username, port: machine.port }
}

/** @param {TargetMachine} machine @param {TargetMachine & { connectionAddress?: string }} other */
function machineMatches(machine, other) {
  const left = identity(machine)
  const right = identity(other)
  if (isWorkbenchTarget(left.host) && isWorkbenchTarget(right.host) && left.host !== right.host) return false
  if (left.username && right.username && left.username !== right.username) return false
  if (left.port !== undefined && right.port !== undefined && left.port !== right.port) return false
  if ((machine.id && machine.id === other.id)
    || (isWorkbenchTarget(left.host) && machine.id === `m-${right.host}`)
    || (isWorkbenchTarget(right.host) && other.id === `m-${left.host}`)) return true
  const names = [right.host, other.connectionAddress, other.address, other.publicIp, other.privateIp].filter(Boolean)
  return [left.host, machine.address, machine.publicIp, machine.privateIp].some((value) =>
    value && names.some((name) => name.toLowerCase() === value.toLowerCase()))
}

/** @template {TargetMachine} T @param {TargetMachine} machine @param {T[]} choices @returns {T | undefined} */
export function matchingMachine(machine, choices) {
  const matches = choices.filter((choice) => machineMatches(machine, choice))
  const { host } = identity(machine)
  const exact = matches.filter((choice) => identity(choice).host === host)
  const candidates = exact.length ? matches.filter((choice) => identity(choice).host === host || isWorkbenchTarget(identity(choice).host)) : matches
  const [first] = candidates
  if (!first) return undefined
  const identities = candidates.map(identity)
  if (new Set(identities.map(({ username }) => username).filter(Boolean)).size > 1
    || new Set(identities.map(({ port }) => port).filter((port) => port !== undefined)).size > 1
    || new Set(identities.map(({ host }) => host).filter(isWorkbenchTarget)).size > 1) return undefined
  const specificity = (/** @type {TargetMachine} */ row) => {
    const { host, username, port } = identity(row)
    return Number(isWorkbenchTarget(host)) * 4 + Number(port !== undefined) * 2 + Number(Boolean(username))
  }
  return candidates.reduce((best, candidate) => specificity(candidate) > specificity(best) ? candidate : best, first)
}

/** @template {TargetMachine} T @param {T} record @param {SshConnection[]} connections @returns {T} */
function boundMachine(record, connections) {
  const { host, username, port } = identity(record)
  const matches = matchingSshConnections(connections, { target: host, address: record.address ?? record.publicIp ?? record.privateIp ?? host, username, port })
  const [connection] = matches
  return matches.length === 1 && (!isWorkbenchTarget(host) || host === connection.target)
    ? { ...record, ...connection, id: record.id ?? connection.id } : record
}

/** @param {TargetMachine[]} resolved @returns {TargetMachine[]} */
function mergeMachineRows(resolved) {
  /** @type {Map<string, TargetMachine>} */
  const endpoints = new Map()
  for (const record of resolved) {
    const endpoint = matchingMachine(record, resolved) ?? record
    const { host, username, port } = identity(endpoint)
    const key = JSON.stringify([host, username, port])
    const known = endpoints.get(key)
    const fields = Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined))
    const roles = [...new Set([...(known?.roles ?? [known?.role]), ...(record.roles ?? [record.role])].filter((role) => role !== undefined))]
    endpoints.set(key, { ...fields, ...known, id: known?.id ?? record.id, target: endpoint.target, username, port,
      address: endpoint.address ?? known?.address ?? record.address, ...(roles.length > 1 && { roles }) })
  }
  return [...endpoints.values()]
}

/** @param {TargetMachine[]} registered @param {ProbedMachine[]} probes @param {SshConnection[]} connections @returns {TargetMachine[]} */
export function sessionMachines(registered = [], probes = [], connections = []) {
  const resolved = mergeMachineRows(registered.map((record) => boundMachine(record, connections)))
  const used = new Set()
  const machines = resolved.map((machine) => {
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

/** @param {TargetMachine[]} planned @param {TargetMachine[]} registered @param {TargetMachine[]} inventory @param {SshConnection[]} connections */
export function deploymentMachines(planned = [], registered = [], inventory = [], connections = []) {
  const targets = planned.length ? planned : registered
  return mergeMachineRows(targets.map((target) => {
    const bound = boundMachine(target, connections)
    const known = matchingMachine(bound, inventory)
    if (!known) return bound
    const fields = Object.fromEntries(Object.entries(known).filter(([, value]) => value !== undefined))
    return { ...bound, ...fields, target: isWorkbenchTarget(bound.target) ? bound.target : known.target,
      privateIp: target.privateIp ?? known.privateIp, networkInterface: target.networkInterface ?? known.networkInterface,
      role: target.role ?? known.role, ...(planned.length && { roles: undefined }) }
  }))
}

/** @param {TargetMachine[]} registered @param {Machine[]} planned @returns {MonitoringMachine[]} */
export function monitoringMachines(registered, planned = []) {
  /** @type {Map<TargetMachine, MonitoringMachine>} */
  const represented = new Map()
  /** @type {MonitoringMachine[]} */
  const nodes = []
  for (const machine of planned) {
    const match = matchingMachine({ target: machine.target ?? machine.id, address: machine.ip || undefined,
      publicIp: machine.publicIp, privateIp: machine.privateIp, port: machine.port }, registered)
    if (!match) {
      nodes.push(machine)
      continue
    }
    const previous = represented.get(match)
    if (previous) {
      previous.aliases?.push(machine.id)
      continue
    }
    const bound = { ...machine, ...monitoringEntry(match, machine), id: machine.id,
      aliases: [match.id ?? match.target] }
    represented.set(match, bound)
    nodes.push(bound)
  }
  const remaining = registered.filter((record) => !represented.has(record)).map((record) => monitoringEntry(record))
  return [...remaining.filter(({ target }) => isWorkbenchTarget(target)), ...nodes,
    ...remaining.filter(({ target }) => !isWorkbenchTarget(target))]
}

/** @param {TargetMachine} record @param {Machine} [plan] @returns {MonitoringMachine} */
function monitoringEntry(record, plan) {
  const { username, port } = identity(record)
  const target = username && !isWorkbenchTarget(record.target) && !record.target.includes('@') ? `${username}@${record.target}` : record.target
  return {
    id: record.id ?? record.target, hostname: record.hostname ?? plan?.hostname ?? record.target,
    ip: machineIp(record.address) ?? machineIp(plan?.ip) ?? record.address ?? plan?.ip ?? record.target,
    publicIp: record.publicIp ?? plan?.publicIp ?? inferredMachineIps(record.address, record.target, plan?.ip).publicIp,
    privateIp: plan?.privateIp ?? record.privateIp,
    npuType: record.npuModel ?? plan?.npuType ?? '未知', npuCount: record.npuCount ?? plan?.npuCount ?? 0,
    online: record.probeStatus !== 'unreachable', target, username, port: port ?? plan?.port,
  }
}

/** @param {TargetMachine} machine @param {ProbedMachine} detected @returns {TargetMachine} */
function withProbe(machine, detected) {
  return {
    ...machine,
    hostname: machine.hostname ?? detected.hostname,
    address: machineIp(machine.address) ?? machineIp(machine.target) ?? machineIp(detected.connectionAddress)
      ?? machineIp(detected.address) ?? machine.address ?? detected.connectionAddress ?? detected.address,
    publicIp: machine.publicIp ?? detected.publicIp,
    privateIp: machine.privateIp ?? detected.privateIp,
    privateIps: machine.privateIps ?? detected.privateIps,
    username: machine.username ?? detected.username, port: machine.port ?? detected.port,
    networkInterface: machine.networkInterface ?? detected.networkInterface, networkInterfaces: machine.networkInterfaces ?? detected.networkInterfaces,
    npuModel: detected.npuModel ?? machine.npuModel, npuCount: detected.npuCount ?? machine.npuCount, npuCards: detected.npuCards ?? machine.npuCards,
    probeStatus: detected.reachable ? 'reachable' : 'unreachable',
  }
}

/** @param {TargetMachine} machine */
export function workbenchMachineIps(machine) {
  const inferred = inferredMachineIps(machine.target, machine.address)
  const candidates = machine.privateIps === undefined ? inferred.privateIps : inferredMachineIps(...machine.privateIps).privateIps
  const privateIps = candidates.filter((ip) => ip !== machine.publicIp)
  return {
    publicIp: machine.publicIp ?? (machine.privateIp !== inferred.publicIp ? inferred.publicIp : undefined),
    privateIp: machine.privateIp ?? (privateIps.length === 1 ? privateIps[0] : undefined),
    privateIps,
  }
}
