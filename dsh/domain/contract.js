// Frozen v1 task contract shared by the deployment service, Agent tools and the workbench.
// Keep this module dependency-free so tests and the plugin can load it anywhere.

export const TASK_CONTRACT_VERSION = 1

export const TASK_MODES = ['mock', 'real']

export const TASK_STATUSES = ['planning', 'awaiting-approval', 'running', 'succeeded', 'failed', 'cancelled']

export const STEP_IDS = ['inspect', 'plan', 'prepare', 'distribute', 'start', 'verify']

export const STEP_STATUSES = ['pending', 'running', 'approval', 'success', 'warning', 'failed', 'skipped', 'cancelled']

export const APPROVAL_STEPS = ['prepare', 'execute']

export const EVENT_TYPES = [
  'task/created', 'task/updated', 'task/status', 'plan/saved', 'approval/requested', 'approval/granted',
  'scripts/saved', 'log/appended', 'verification/recorded',
]

export const TASK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/
const isoDate = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/
const transitions = new Map([
  ['planning', ['awaiting-approval', 'running', 'failed', 'cancelled']],
  ['awaiting-approval', ['running', 'failed', 'cancelled']],
  ['running', ['awaiting-approval', 'succeeded', 'failed', 'cancelled']],
  ['succeeded', []],
  ['failed', ['awaiting-approval', 'running', 'cancelled']],
  ['cancelled', []],
])

export function canTransition(from, to) {
  if (from === to) return true
  return transitions.get(from)?.includes(to) ?? false
}

export function assertTransition(from, to) {
  if (!TASK_STATUSES.includes(from)) throw new Error(`未知任务状态：${from}`)
  if (!TASK_STATUSES.includes(to)) throw new Error(`未知任务状态：${to}`)
  if (!canTransition(from, to)) throw new Error(`任务状态不能从 ${from} 变为 ${to}`)
}

export function isTaskId(value) {
  return typeof value === 'string' && TASK_ID_PATTERN.test(value)
}

/**
 * Validate the parts of a task the service and UI both rely on.
 * Plan and runtime payloads are intentionally free-form in v1 so the
 * workbench can evolve without a store migration.
 * @returns {string[]} human-readable problems; empty when valid
 */
export function validateTaskSnapshot(task) {
  const problems = []
  if (!task || typeof task !== 'object') return ['任务快照必须是对象']
  if (task.contractVersion !== TASK_CONTRACT_VERSION) problems.push(`任务契约版本应为 ${TASK_CONTRACT_VERSION}`)
  if (!isTaskId(task.id)) problems.push('任务 ID 需为小写字母、数字或中划线，最长 64 个字符')
  if (!TASK_MODES.includes(task.mode)) problems.push(`未知任务模式：${task.mode}`)
  if (typeof task.model !== 'string' || !task.model.trim()) problems.push('任务需要模型 ID')
  if (!TASK_STATUSES.includes(task.status)) problems.push(`未知任务状态：${task.status}`)
  if (task.approval !== null && task.approval !== undefined && !APPROVAL_STEPS.includes(task.approval)) {
    problems.push(`未知确认步骤：${task.approval}`)
  }
  if (!Number.isInteger(task.planVersion) || task.planVersion < 0) problems.push('方案版本需为非负整数')
  if (!Number.isInteger(task.version) || task.version < 1) problems.push('记录版本需为正整数')
  if (typeof task.createdAt !== 'string' || !isoDate.test(task.createdAt)) problems.push('createdAt 需为 ISO 时间')
  if (typeof task.updatedAt !== 'string' || !isoDate.test(task.updatedAt)) problems.push('updatedAt 需为 ISO 时间')
  if (task.stepStatuses !== undefined) {
    if (!task.stepStatuses || typeof task.stepStatuses !== 'object' || Array.isArray(task.stepStatuses)) {
      problems.push('stepStatuses 需为对象')
    } else {
      for (const [step, status] of Object.entries(task.stepStatuses)) {
        if (!STEP_IDS.includes(step)) problems.push(`未知部署步骤：${step}`)
        if (!STEP_STATUSES.includes(status)) problems.push(`步骤 ${step} 的状态无效：${status}`)
      }
    }
  }
  if (task.plan !== null && task.plan !== undefined && typeof task.plan !== 'object') problems.push('plan 需为对象或 null')
  if (task.runtime !== null && task.runtime !== undefined && typeof task.runtime !== 'object') problems.push('runtime 需为对象或 null')
  return problems
}

export function assertTaskSnapshot(task) {
  const problems = validateTaskSnapshot(task)
  if (problems.length) throw new Error(problems.join('；'))
}

/**
 * @returns {string[]} human-readable problems; empty when valid
 */
export function validateEvent(event) {
  const problems = []
  if (!event || typeof event !== 'object') return ['事件必须是对象']
  if (event.contractVersion !== TASK_CONTRACT_VERSION) problems.push(`事件契约版本应为 ${TASK_CONTRACT_VERSION}`)
  if (!isTaskId(event.taskId)) problems.push('事件缺少有效任务 ID')
  if (!Number.isInteger(event.seq) || event.seq < 1) problems.push('事件 seq 需为正整数')
  if (!EVENT_TYPES.includes(event.type)) problems.push(`未知事件类型：${event.type}`)
  if (typeof event.at !== 'string' || !isoDate.test(event.at)) problems.push('事件时间需为 ISO 时间')
  if (!event.data || typeof event.data !== 'object' || Array.isArray(event.data)) problems.push('事件 data 需为对象')
  return problems
}

export function assertEvent(event) {
  const problems = validateEvent(event)
  if (problems.length) throw new Error(problems.join('；'))
}
