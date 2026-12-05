import { validateTarget } from './ssh-target.js'
import { uploadDirectory, uploadFileName } from './upload-path.js'

const host = '[A-Za-z0-9][A-Za-z0-9_.:%-]{0,252}'
const hostPattern = new RegExp(`^${host}$`)
const roles = ['prefill', 'decode', 'colocated', 'support']
const linkTypes = ['http', 'kv', 'control']
const sha256 = /^[a-f0-9]{64}$/
const text = (value, label, max = 240) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) throw new Error(`${label}需为有效的简短文本。`)
  return value.trim()
}
const schemaText = (maxLength = 240) => ({ type: 'string', minLength: 1, maxLength })
const object = (required, properties) => ({ type: 'object', required, properties, additionalProperties: false })
const array = (items, maxItems, minItems = 0) => ({ type: 'array', items, maxItems, minItems })
const count = { type: 'integer', minimum: 0, maximum: 512 }
export const deploymentPlanSchema = object(['nodes', 'image', 'weights', 'startup', 'acceptance', 'distribution'], {
  nodes: array(object(['target', 'role'], { target: schemaText(317), hostname: schemaText(253), address: schemaText(253),
    role: { type: 'string', enum: roles }, devices: array(count, 512), npuCount: count, npuModel: schemaText(64) }), 32, 1),
  links: array(object(['source', 'target', 'type', 'protocol'], { source: schemaText(317), target: schemaText(317),
    type: { type: 'string', enum: linkTypes }, protocol: schemaText(80) }), 64),
  image: schemaText(), weights: schemaText(), startup: schemaText(500), acceptance: schemaText(500),
  distribution: array(object(['target', 'destination', 'files'], { target: schemaText(317), destination: schemaText(1024),
    files: array(object(['name', 'sha256'], { name: schemaText(128), sha256: { type: 'string', pattern: sha256.source } }), 32, 1) }), 16),
})

export function validateDeploymentPlan(input) {
  if (!input || !Array.isArray(input.nodes) || input.nodes.length < 1 || input.nodes.length > 32) throw new Error('方案需要 1–32 个实际目标节点。')
  const nodes = input.nodes.map(({ target, hostname, address, role, devices, npuCount, npuModel }) => {
    validateTarget(target)
    if (!roles.includes(role) || (hostname !== undefined && !hostPattern.test(hostname))
      || (address !== undefined && !hostPattern.test(address))) throw new Error('节点需要有效的 SSH 目标和已确认角色。')
    if (npuCount !== undefined && (!Number.isInteger(npuCount) || npuCount < 0 || npuCount > 512)) throw new Error('节点 NPU 数量无效。')
    if (devices !== undefined && (!Array.isArray(devices) || devices.length > 512 || new Set(devices).size !== devices.length
      || devices.some((n) => !Number.isInteger(n) || n < 0 || n >= (npuCount ?? 512)))) throw new Error('已分配 NPU 编号无效或超出节点范围。')
    return { target, ...(hostname && { hostname }), ...(address && { address }), role, ...(devices && { devices: [...devices] }),
      ...(npuCount !== undefined && { npuCount }), ...(npuModel !== undefined && { npuModel: text(npuModel, 'NPU 型号', 64) }) }
  })
  const targets = new Set(nodes.map(({ target }) => target))
  if (new Set(nodes.map(({ target }) => target.toLowerCase())).size !== nodes.length) throw new Error('方案中的机器目标不可重复。')
  const links = input.links ?? []
  if (!Array.isArray(links) || links.length > 64) throw new Error('方案最多包含 64 条链路。')
  const connections = links.map(({ source, target, type, protocol }) => {
    if (!targets.has(source) || !targets.has(target) || source === target || !linkTypes.includes(type)) throw new Error('链路两端必须是已登记的不同方案节点。')
    return { source, target, type, protocol: text(protocol, '链路协议', 80) }
  })
  if (new Set(connections.map((row) => JSON.stringify(row))).size !== connections.length) throw new Error('方案中存在重复链路。')
  if (!Array.isArray(input.distribution) || input.distribution.length > 16) throw new Error('请提供分发清单；无需分发时使用空数组。')
  const destinations = new Set()
  const distribution = input.distribution.map(({ target, destination, files }) => {
    const directory = uploadDirectory(destination)
    const key = `${target}:${directory}`
    if (!targets.has(target) || destinations.has(key)) throw new Error('分发清单必须绑定方案节点，同一目标目录合并为一组。')
    destinations.add(key)
    if (!Array.isArray(files) || !files.length || files.length > 32 || files.some(({ name, sha256: digest }) => typeof name !== 'string' || name.length > 128 || !uploadFileName.test(name) || !sha256.test(digest ?? ''))
      || new Set(files.map(({ name }) => name.toLowerCase())).size !== files.length) throw new Error('每组需要 1–32 个唯一 Bash 文件及其 SHA-256。')
    return { target, destination: directory, files: files.map(({ name, sha256 }) => ({ name, sha256 })) }
  })
  if (distribution.reduce((total, row) => total + row.files.length, 0) > 32) throw new Error('一版方案最多包含 32 个分发文件项。')
  return { nodes, links: connections, image: text(input.image, '镜像与准备方式'), weights: text(input.weights, '权重与准备方式'),
    startup: text(input.startup, '启动顺序', 500), acceptance: text(input.acceptance, '验收入口', 500), distribution }
}

export function summarizeApproval(task) {
  const { plan } = task
  return [`审阅真实部署任务 ${task.id} · ${task.model} · 方案 v${task.planVersion}`,
    `官方方案：${plan.docsVersion} / ${plan.section}（${plan.deploymentMode || '以节点角色为准'}）`,
    `节点：${plan.nodes.map((node) => `${node.target} · ${node.role} · ${node.devices ? `设备 [${node.devices.join(',')}]` : '设备待核实'}`).join('；')}`,
    plan.links.length ? `链路：${plan.links.map(({ source, target, type, protocol }) => `${source} → ${target} (${type}/${protocol})`).join('；')}` : '未登记节点间链路',
    `镜像：${plan.image}`, `权重：${plan.weights}`, `启动：${plan.startup}`, `验收：${plan.acceptance}`,
    ...plan.distribution.map((row) => `分发 ${row.target}:${row.destination} → ${row.files.map(({ name, sha256 }) => `${name} (${sha256.slice(0, 12)}…)`).join('、')}`),
    plan.distribution.length ? '' : '无需分发脚本', '本次只确认方案，不上传、不执行；后续远程写入和启动仍须各自审批。',
  ].filter(Boolean).join('\n')
}
