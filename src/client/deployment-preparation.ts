import type { DeploymentPlanPreview } from './real-deployment-summary'
import type { Script } from './model'
import { validIPv4 } from './machine-name.js'

export interface DeploymentSnippet {
  id: string
  title: string
  url: string
  language: string
  text: string
  reference: string
}

export interface EnvironmentField {
  key: string
  token: string
  label: string
  type: 'ipv4' | 'path' | 'interface' | 'image' | 'value'
  context?: string
}

export const machineRoleLabels = { prefill: 'Prefill', decode: 'Decode', colocated: '共置 / 单实例', support: '配套服务' }
export type MachineRole = keyof typeof machineRoleLabels

export interface DeploymentMachine {
  id: number
  address: string
  publicIp?: string
  role: MachineRole
  nic: string
  npu: string
  count: string
}

export interface ResourceCandidates {
  images: { value: string; url: string }[]
  weights: { value: string; url: string; note?: string }[]
}

export interface DeploymentResources {
  image: string
  imageAction: '' | 'pull' | 'reuse'
  imageApproved: boolean
  weightSource: string
  weightAction: '' | 'download' | 'reuse'
  weightRevision: string
  weightFormat: string
  weightPath: string
  weightApproved: boolean
}

export function newMachine(id: number, role: MachineRole): DeploymentMachine {
  return { id, role, address: '', nic: '', npu: '', count: '' }
}

export function preparedDeploymentPreview(machines: DeploymentMachine[], resources: DeploymentResources): DeploymentPlanPreview {
  const disaggregated = machines.some(({ role }) => role === 'prefill' || role === 'decode')
  return {
    nodes: machines.map(({ address, publicIp, role, nic, npu, count }) => ({
      target: address.trim(), address: address.trim(), role, networkInterface: nic.trim(),
      ...(disaggregated && { privateIp: address.trim() }),
      ...(publicIp?.trim() && { publicIp: publicIp.trim() }),
      ...(npu.trim() && { npuModel: npu.trim() }),
      ...(count.trim() && { npuCount: Number(count) }),
    })),
    image: `${resources.imageAction === 'pull' ? '拉取' : '复用'} ${resources.image.trim()}`,
    weights: [resources.weightAction === 'download' ? `下载 ${resources.weightSource.trim()}` : '复用现有权重',
      resources.weightRevision.trim(), resources.weightFormat.trim(), resources.weightPath.trim()].join(' · '),
  }
}

export function machinesComplete(machines: DeploymentMachine[], disaggregated: boolean) {
  const roles = new Set(machines.map(({ role }) => role))
  return (disaggregated ? roles.has('prefill') && roles.has('decode') : roles.has('colocated'))
    && new Set(machines.map(({ address }) => address.trim())).size === machines.length
    && machines.every(({ address, publicIp, nic, role, npu, count }) => validIPv4(address.trim()) && validNic(nic.trim())
      && (!publicIp?.trim() || (validIPv4(publicIp.trim()) && publicIp.trim() !== address.trim()))
      && (role === 'support' || (/^[\w .+/-]{1,80}$/.test(npu.trim()) && /^\d{1,3}$/.test(count) && Number(count) >= 1 && Number(count) <= 512)))
}

export function imageConfirmed(resources: DeploymentResources) {
  return resources.imageApproved && resources.imageAction !== ''
    && validImage(resources.image.trim())
}

export function weightsConfirmed(resources: DeploymentResources) {
  const source = resources.weightSource.trim()
  const url = URL.canParse(source) ? new URL(source) : undefined
  return resources.weightApproved && resources.weightAction !== ''
    && (resources.weightAction === 'reuse' || (url?.protocol === 'https:' && url.pathname !== '/' && !url.username && !url.password && !url.search && !url.hash))
    && /^[\w][\w./-]{0,127}$/.test(resources.weightRevision.trim())
    && /^[\w .+/-]{1,80}$/.test(resources.weightFormat.trim())
    && validPath(resources.weightPath.trim())
}

const validPath = (value: string) => /^\/[A-Za-z0-9._/+\-]*$/.test(value)
const validNic = (value: string) => /^[A-Za-z0-9][A-Za-z0-9_.:\-]{0,14}$/.test(value)
const validImage = (value: string) => /^(?:(?:[a-z\d][a-z\d._-]*(?::\d+)?\/)*)[a-z\d][a-z\d._-]*(?::[\w][\w.-]{0,127}|@sha256:[a-f\d]{64})$/i.test(value)
const weightPathToken = /^<(?:YOUR_)?(?:MODEL_PATH|MODEL_WEIGHT_PATH|WEIGHTS?_PATH|PATH_TO_WEIGHTS?)>$/i
const imageToken = /^<(?:(?:DOCKER|CONTAINER)_)?IMAGE(?:_REF)?>$/i

export function resourceParameter(field: EnvironmentField, resources: DeploymentResources) {
  if (weightPathToken.test(field.token)) return resources.weightPath.trim()
  if (imageToken.test(field.token)) return resources.image.trim()
}

export function fieldMachines(field: EnvironmentField, machines: DeploymentMachine[]) {
  const hint = `${field.token} ${field.context ?? ''}`
  const prefill = /prefill/i.test(hint)
  const decode = /decode/i.test(hint)
  if (prefill === decode) return machines
  const matching = machines.filter(({ role }) => role === (prefill ? 'prefill' : 'decode'))
  return matching.length ? matching : machines.filter(({ role }) => role === 'colocated')
}

export function resolveEnvironment(fields: EnvironmentField[], machines: DeploymentMachine[], resources: DeploymentResources, input: Record<string, string>) {
  return Object.fromEntries(fields.map((field) => {
    const resource = resourceParameter(field, resources)
    if (resource !== undefined) return [field.key, resource]
    if (field.type !== 'ipv4' && field.type !== 'interface') return [field.key, input[field.key] ?? '']
    const known = fieldMachines(field, machines)
    const selected = known.find(({ id }) => String(id) === input[field.key]) ?? (known.length === 1 ? known[0] : undefined)
    return [field.key, selected?.[field.type === 'ipv4' ? 'address' : 'nic'].trim() ?? '']
  }))
}

const placeholders = /<[A-Z][A-Z\d_]{1,63}>|<[a-z][a-z\d]*_[a-z\d_]+>|<ip>|<image>|\b(?:[xX]{1,2}|\d{1,3})(?:\.(?:[xX]{1,2}|\d{1,3})){3}\b/g

const knownLabels: Record<string, string> = {
  YOUR_MODEL_PATH: '模型权重路径',
  MODEL_PATH: '模型权重路径',
  NETWORK_INTERFACE: '网卡名',
  NIC_NAME: '网卡名',
  LOCAL_IP: '本机 IPv4',
  VLLM_ASCEND_PATH: 'vLLM Ascend 源码路径',
  PREFILL_NODE_IP: 'Prefill 节点 IPv4',
  DECODE_NODE_IP: 'Decode 节点 IPv4',
  MOONCAKE_CONFIG_DIR: 'Mooncake 配置目录',
}

function fieldFor(token: string, snippet: DeploymentSnippet): EnvironmentField | undefined {
  const upper = token.slice(1, -1).toUpperCase()
  const maskedAddress = !token.startsWith('<') && /x/i.test(token)
  if (!token.startsWith('<') && !maskedAddress) return
  const type = imageToken.test(token) ? 'image'
    : maskedAddress || /(?:^|_)IP(?:_|$)/.test(upper) ? 'ipv4'
    : weightPathToken.test(token) || /(?:PATH|DIR|REPO)$/.test(upper) ? 'path'
      : /(?:NIC|IFNAME|INTERFACE)/.test(upper) ? 'interface' : 'value'
  const local = type === 'interface' || /^(?:YOUR_|LOCAL_)?(?:IP|NODE_IP|HOST_IP)$/.test(upper) || /^LOCAL_/.test(upper)
  const key = local || maskedAddress ? `${snippet.id}:${token}` : token
  const label = maskedAddress ? '替换示例 IPv4' : type === 'image' ? '容器镜像' : weightPathToken.test(token) ? '模型权重路径' : knownLabels[upper] || upper
  return { key, token, label, type, context: local || maskedAddress ? snippet.title : undefined }
}

export function environmentFields(snippets: DeploymentSnippet[]) {
  const fields = new Map<string, EnvironmentField>()
  for (const snippet of snippets) {
    for (const [token] of snippet.text.matchAll(placeholders)) {
      const field = fieldFor(token, snippet)
      if (field) fields.set(field.key, field)
    }
  }
  return [...fields.values()]
}

export function validEnvironmentValue(field: EnvironmentField, input: string) {
  const value = input.trim()
  if (value.length > 512 || !value) return false
  switch (field.type) {
    case 'ipv4': return validIPv4(value)
    case 'path': return validPath(value)
    case 'interface': return validNic(value)
    case 'image': return validImage(value)
    case 'value':
      return /^[A-Za-z0-9/][A-Za-z0-9_,.:/+\-]*$/.test(value)
  }
}

export function prepareSnippet(snippet: DeploymentSnippet, values: Record<string, string>) {
  return snippet.text.replace(placeholders, (token) => {
    const field = fieldFor(token, snippet)
    return field && validEnvironmentValue(field, values[field.key] ?? '') ? values[field.key].trim() : token
  })
}

export function preparedDocumentScripts(model: string, snippets: DeploymentSnippet[]): Script[] {
  return snippets.map((snippet, index) => ({
    id: `document:${snippet.id}`,
    name: snippetFileName(model, snippet, index),
    document: { title: snippet.title, url: snippet.url },
    machineIds: [],
    versions: [{ id: 'preview', body: snippet.text.endsWith('\n') ? snippet.text : `${snippet.text}\n` }],
  }))
}

export function snippetFileName(model: string, snippet: DeploymentSnippet, index: number) {
  const extension = ({ bash: 'sh', shell: 'sh', sh: 'sh', json: 'json', python: 'py', yaml: 'yaml', yml: 'yml',
    toml: 'toml', ini: 'ini', conf: 'conf' } as Record<string, string>)[snippet.language] ?? 'txt'
  const originalName = snippet.reference.match(/(?:^|\W)([A-Za-z0-9_][\w.-]*\.(?:sh|json|py|yaml|yml|toml|ini|conf))(?=$|\W)/)?.[1]
  return originalName?.endsWith(`.${extension}`) ? originalName : `${model.replace(/[^A-Za-z0-9_.-]/g, '-')}-${index + 1}.${extension}`
}

export function deploymentChecklist(model: string, version: string, source: string, snippets: DeploymentSnippet[],
  machines: DeploymentMachine[], resources: DeploymentResources, candidates: ResourceCandidates) {
  const sections = snippets.map(({ title, url, language, text, reference }) => {
    const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(([run]) => run.length + 1)))
    return [
      `## ${title}`,
      `来源：${url}`,
      reference,
      `${fence}${language}\n${text}\n${fence}`,
    ].filter(Boolean).join('\n\n')
  })
  const imageSource = candidates.images.find(({ value }) => value === resources.image.trim())
  const weightSource = resources.weightAction === 'download' && candidates.weights.find(({ value }) => value === resources.weightSource.trim())
  return [
    `# ${model} 部署清单`,
    `官方参考：vLLM Ascend ${version} · ${source}`,
    '下列片段应按原文章节部署到对应节点。执行前请核验机器环境、镜像、硬件及示例固定值。',
    '## 已确认的机器',
    ...machines.map(({ address, publicIp, role, nic, count, npu }) =>
      `- ${address.trim()}${publicIp?.trim() ? `（内网） · ${publicIp.trim()}（公网）` : ''} · ${machineRoleLabels[role]} · 网卡 \`${nic.trim()}\`${role === 'support' ? '' : ` · ${npu.trim()} × ${count}`}`),
    '## 已确认的镜像与权重',
    `- 镜像：${resources.imageAction === 'pull' ? '拉取' : '复用'} \`${resources.image.trim()}\``,
    ...(imageSource ? [`  [镜像官方出处](${imageSource.url})`] : []),
    `- 权重：${resources.weightAction === 'download' ? `下载 <${resources.weightSource.trim()}>` : '复用现有权重'} · ${resources.weightRevision.trim()} · ${resources.weightFormat.trim()} · \`${resources.weightPath.trim()}\``,
    ...(weightSource ? [`  [权重官方出处](${weightSource.url})`] : []),
    ...sections,
  ].join('\n\n') + '\n'
}
