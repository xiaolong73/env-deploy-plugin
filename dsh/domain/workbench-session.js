import { deploymentModelId, validateDeploymentPreview } from './deployment-plan.js'
import { isWorkbenchTarget } from './ssh-target.js'
import { validAscendVersion } from '../shared/ascend-versions.js'
import { literalIp } from '../shared/machine-addresses.js'
import { businessInterface } from '../shared/network-interfaces.js'

export const WORKBENCH_SCHEMA_VERSION = 1
export const machineAddressPattern = /^(?:[a-zA-Z0-9][a-zA-Z0-9_.-]*|[a-fA-F0-9]*:[a-fA-F0-9:.]+(?:%[a-zA-Z0-9_.-]+)?)$/
const machineIdPattern = /^m-[a-zA-Z0-9_.:%-]{1,253}$/
const machineText = /^[a-zA-Z0-9][a-zA-Z0-9_.:%-]*$/
const roles = ['prefill', 'decode', 'colocated', 'support']
const machineFields = ['id', 'target', 'address', 'publicIp', 'privateIp', 'privateIps', 'username', 'port', 'hostname', 'networkInterface', 'networkInterfaces', 'role', 'npuModel', 'npuCount', 'npuCards']
const observedFacts = ['hostname', 'privateIps', 'networkInterfaces', 'npuModel', 'npuCount', 'npuCards']
const observationFields = ['target', 'address', 'username', 'port', ...observedFacts]

const text = (value, limit, pattern) => typeof value === 'string' && value.length <= limit && pattern.test(value)
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const machineId = (target) => `m-${target.toLowerCase()}`

export function validateWorkbenchSessionId(sessionId) {
  if (!text(sessionId, 253, /^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/)) throw new Error('工作台需要有效的 DSH 会话 ID。')
  return sessionId
}

export function validateMachineUpdates(machines) {
  if (!Array.isArray(machines) || !machines.length || machines.length > 100) throw new Error('每次请提交 1–100 台机器。')
  const keys = new Set()
  return machines.map((machine) => {
    if (!object(machine) || Object.keys(machine).some((key) => !machineFields.includes(key))) throw new Error('机器信息包含不支持的字段。')
    const { id, target, address, publicIp, privateIp, privateIps, username, port, hostname, networkInterface,
      networkInterfaces, role, npuModel, npuCount, npuCards } = machine
    if ((id === undefined && target === undefined) || (id !== undefined && !text(id, 255, machineIdPattern))
      || (target !== undefined && !text(target, 253, machineAddressPattern))) throw new Error('请提供有效的机器 ID、SSH 别名、主机名或 IP。')
    const key = id ?? machineId(target)
    if (keys.has(key)) throw new Error('同一次更新的机器标识不可重复。')
    keys.add(key)
    if ((address !== undefined && !text(address, 253, machineAddressPattern))
      || (hostname !== undefined && !text(hostname, 253, machineText))
      || (username !== undefined && !text(username, 64, /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/))
      || (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))) throw new Error('机器地址、账号或端口无效。')
    if ((publicIp !== undefined && !literalIp(publicIp)) || (privateIp !== undefined && !literalIp(privateIp))) {
      throw new Error('公网 IP 和内网 IP 须使用有效的 IPv4 或 IPv6。')
    }
    if (privateIps !== undefined && (!Array.isArray(privateIps) || privateIps.length > 32 || privateIps.some((value) => !literalIp(value)))) {
      throw new Error('内网候选地址无效。')
    }
    if ((networkInterface !== undefined && !text(networkInterface, 64, machineText))
      || (networkInterfaces !== undefined && (!Array.isArray(networkInterfaces) || networkInterfaces.length > 32
        || networkInterfaces.some((value) => !text(value, 64, machineText))))) throw new Error('机器网卡无效。')
    if ((role !== undefined && !roles.includes(role)) || (npuModel !== undefined && !text(npuModel, 64, /^[a-zA-Z0-9][a-zA-Z0-9 _.-]*$/))
      || [npuCount, npuCards].some((value) => value !== undefined && (!Number.isSafeInteger(value) || value < 0))) {
      throw new Error('节点角色或 NPU 信息无效。')
    }
    return Object.fromEntries(machineFields.filter((field) => machine[field] !== undefined).map((field) => [field, machine[field]]))
  })
}

function matchingUnconnectedMachine(machines, patch) {
  if (!isWorkbenchTarget(patch.target) || !patch.address) return
  const matches = machines.filter((row) => !isWorkbenchTarget(row.target)
    && (row.address ?? row.target).toLowerCase() === patch.address.toLowerCase()
    && (row.username === undefined || row.username === patch.username)
    && (row.port === undefined || row.port === patch.port))
  if (matches.length === 1) return matches[0]
}

function mergeMachines(current, updates, observing = false) {
  const rows = new Map(Object.entries(current))
  const touched = new Set()
  for (const patch of updates) {
    const items = [...rows.values()]
    const exact = patch.target && items.find((row) => row.target.toLowerCase() === patch.target.toLowerCase())
    const original = patch.target && rows.get(machineId(patch.target))
    const previous = patch.id ? rows.get(patch.id) : exact ?? original ?? matchingUnconnectedMachine(items, patch)
    if (exact && exact.id !== previous?.id) throw new Error('机器 ID 与 SSH 目标冲突。')
    // An update using the original alias should keep the enrolled SSH target.
    const target = previous && previous === original && isWorkbenchTarget(previous.target)
      ? previous.target : patch.target ?? previous?.target ?? patch.id?.slice(2)
    if (!text(target, 253, machineAddressPattern)) throw new Error('首次登记机器需要提供目标地址。')
    const id = previous?.id ?? patch.id ?? machineId(target)
    if (touched.has(id)) throw new Error('同一次更新的机器标识不可重复。')
    touched.add(id)
    const record = { ...previous, ...patch, id, target }
    const publicIp = literalIp(record.publicIp)
    if (observing && patch.privateIps !== undefined) {
      record.privateIps = [...new Set([...(previous?.privateIps ?? []), ...patch.privateIps]
        .filter((value) => literalIp(value) !== publicIp))].slice(0, 32)
    }
    if (observing && patch.networkInterfaces !== undefined) {
      record.networkInterfaces = [...new Set([...(previous?.networkInterfaces ?? []), ...patch.networkInterfaces])]
        .filter(businessInterface).slice(0, 32)
    }
    if (publicIp && [record.privateIp, ...(record.privateIps ?? [])].some((value) => literalIp(value) === publicIp)) {
      throw new Error('公网 IP 和内网 IP 须分别使用有效且不同的 IPv4 或 IPv6。')
    }
    rows.set(id, record)
  }
  return Object.fromEntries(rows)
}

function recordMachineObservation(data, evidence) {
  if (!object(evidence) || !isWorkbenchTarget(evidence.target)
    || Object.keys(evidence).some((field) => !observationFields.includes(field))
    || !observedFacts.some((field) => evidence[field] !== undefined)) {
    throw new Error('机器探测结果需要绑定已登记的 SSH 目标。')
  }
  const [observation] = validateMachineUpdates([evidence])
  const known = Object.values(data.machines ?? {}).find(({ target }) => target === observation.target)
  if (known) data.machines = mergeMachines(data.machines, [{ ...observation, id: known.id }], true)
  else data.pendingMachineObservations = mergeMachines(data.pendingMachineObservations ?? {}, [observation], true)
}

function reconcileMachineObservations(data) {
  if (!data.pendingMachineObservations) return
  const pending = { ...data.pendingMachineObservations }
  const machines = Object.values(data.machines ?? {})
  const matches = new Map()
  for (const evidence of Object.values(pending)) {
    const machine = machines.find(({ target }) => target === evidence.target) ?? matchingUnconnectedMachine(machines, evidence)
    if (!machine) continue
    const group = matches.get(machine) ?? []
    group.push(evidence)
    matches.set(machine, group)
  }
  for (const [machine, evidence] of matches) {
    if (evidence.length !== 1) continue
    const [observation] = evidence
    const currentFacts = Object.fromEntries(['hostname', 'npuModel', 'npuCount', 'npuCards']
      .filter((field) => machine[field] !== undefined).map((field) => [field, machine[field]]))
    data.machines = mergeMachines(data.machines, [{ ...observation, ...currentFacts, id: machine.id }], true)
    delete pending[observation.id]
  }
  if (Object.keys(pending).length) data.pendingMachineObservations = pending
  else delete data.pendingMachineObservations
}

export function validateWorkbenchModel({ model, tutorial } = {}) {
  if (!text(model, 240, deploymentModelId)) throw new Error('请提供有效的目标模型 ID。')
  if (tutorial === undefined) return { model }
  const title = typeof tutorial?.title === 'string' ? tutorial.title.trim() : ''
  if (!title || title.length > 160 || /[\x00-\x1f\x7f]/.test(title)) throw new Error('请提供教程的简短标题。')
  if (tutorial.url === undefined) return { model, tutorial: { title } }
  const url = typeof tutorial.url === 'string' && tutorial.url.length <= 2048 && /^https?:\/\//i.test(tutorial.url) &&
    !/[\x00-\x20\x7f]/.test(tutorial.url) ? URL.parse(tutorial.url) : null
  if (!url || url.username || url.password) throw new Error('请提供不含凭据的 HTTP 或 HTTPS 教程链接。')
  return { model, tutorial: { title, url: url.href } }
}

export function validateWorkbenchPreview({ model, version, section, plan, retainTopology } = {}) {
  if (!text(model, 240, deploymentModelId) || typeof version !== 'string' || !validAscendVersion(version)
    || typeof section !== 'string' || !section.trim() || section.length > 253 || /[\x00-\x1f\x7f]/.test(section)) {
    throw new Error('请提供有效的模型 ID、官方文档版本和所选章节 ID。')
  }
  return { model, version, section: section.trim(), plan: validateDeploymentPreview(plan),
    ...(plan.nodes === undefined || retainTopology === true ? { retainTopology: true } : {}) }
}

export function updateWorkbenchData(current, patch) {
  if (!object(patch) || !Object.keys(patch).length || Object.keys(patch).some((key) => !['machines', 'model', 'draftPlan', 'machineObservation', 'networkObservation'].includes(key))) {
    throw new Error('请提供可更新的机器、模型或部署方案草稿。')
  }
  const data = { ...current }
  if (patch.machines !== undefined) data.machines = mergeMachines(current.machines ?? {}, validateMachineUpdates(patch.machines))
  if (patch.networkObservation !== undefined) recordMachineObservation(data, patch.networkObservation)
  if (patch.machineObservation !== undefined) recordMachineObservation(data, patch.machineObservation)
  if (patch.machines !== undefined || patch.machineObservation !== undefined || patch.networkObservation !== undefined) reconcileMachineObservations(data)
  if (patch.model !== undefined) {
    const model = validateWorkbenchModel(patch.model)
    data.model = current.model?.model === model.model ? { ...current.model, ...model } : model
    data.lastSelection = 'model'
  }
  if (patch.draftPlan !== undefined) {
    const { retainTopology, ...draft } = validateWorkbenchPreview(patch.draftPlan)
    const previous = current.draftPlan
    const sameSelection = previous?.model === draft.model && previous.version === draft.version && previous.section === draft.section
    data.draftPlan = retainTopology && sameSelection
      ? { ...draft, plan: { ...draft.plan, nodes: previous.plan.nodes, links: previous.plan.links } }
      : draft
    data.lastSelection = 'draftPlan'
  }
  return data
}
