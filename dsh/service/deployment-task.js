import { isTaskId } from '../domain/contract.js'
import { ascendFramework, officialDeploymentMode } from '../shared/official-summary.js'
import { deploymentModelId, validateDeploymentPlan } from '../domain/deployment-plan.js'

const outcomes = new Set(['succeeded', 'failed', 'cancelled'])
const evidenceSteps = new Set(['inspect', 'prepare', 'start', 'verify'])
const evidenceStatuses = new Set(['running', 'success', 'warning', 'failed', 'skipped'])
const evidenceText = (value) => typeof value === 'string' && value.trim() && value.length <= 1000
const active = (task) => ['planning', 'awaiting-approval', 'running'].includes(task.status)
const fileKey = (row, file) => JSON.stringify([row.target, row.destination, file.name])
const approvalState = (task) => task.runtime.planApproval?.planVersion === task.planVersion ? task.runtime.planApproval.state : undefined

export function createDeploymentTaskService({ request, lookup, now = () => new Date().toISOString() }) {
  function summary(task) {
    const { id, model, status, plan, runtime, createdAt, version } = task
    const steps = Object.fromEntries(Object.entries(runtime.stepEvidence ?? {}).filter(([, row]) => row.planVersion === task.planVersion)
      .map(([id, { status, detail, at }]) => [id, { status, detail, ...(at && { at }) }]))
    const state = approvalState(task)
    if (plan.nodes) {
      steps.plan = state === 'approved' ? { status: 'success', detail: '本版方案已人工确认' }
        : state === 'denied' ? { status: 'warning', detail: '方案未获确认，请检查并重新送审' }
          : { status: 'approval', detail: '方案待人工确认' }
      if (!plan.distribution.length) steps.distribute = { status: 'skipped', detail: '方案无需分发脚本' }
    }
    return {
      id, model, status, createdAt, revision: version, framework: plan.framework, deploymentMode: plan.deploymentMode,
      version: plan.docsVersion, section: plan.section, source: plan.source, planVersion: task.planVersion,
      ...(state && { approvalState: state }),
      ...(plan.nodes && { plan: { nodes: plan.nodes, links: plan.links, image: plan.image, weights: plan.weights,
        startup: plan.startup, acceptance: plan.acceptance, distribution: plan.distribution } }),
      steps, startedAt: runtime.startedAt ?? null, finishedAt: runtime.finishedAt ?? null,
      ...(runtime.outcomeEvidence && { outcomeEvidence: runtime.outcomeEvidence }),
    }
  }
  async function ownedTask(owner, taskId, signal) {
    if (!owner || !isTaskId(taskId)) throw new Error('请提供当前会话的有效部署任务 ID。')
    const { task } = await request(`/tasks/${taskId}?limit=1`, { signal })
    if (task?.mode !== 'real' || task.runtime?.deploymentOwner !== owner || !task.plan?.framework) {
      throw new Error('该 ID 不是当前会话的真实部署任务。')
    }
    return task
  }
  async function update(task, status, runtime, signal) {
    const result = await request(`/tasks/${task.id}`, {
      method: 'PATCH', body: { expectedVersion: task.version, status, runtime }, signal,
    })
    return summary(result.task)
  }
  function requireVersion(task, planVersion) {
    if (task.planVersion !== planVersion || !task.plan.nodes || !active(task)) throw new Error('方案版本已变更、任务已结束或尚无完整方案。')
  }
  function requirePrerequisites(task, step) {
    const evidence = task.runtime.stepEvidence ?? {}
    const completed = (id, statuses) => evidence[id]?.planVersion === task.planVersion && statuses.includes(evidence[id].status)
    if (['prepare', 'start', 'verify'].includes(step) && task.plan.distribution.length && !completed('distribute', ['success'])) {
      throw new Error('请先完成当前方案的全部脚本分发，再进入资源准备。')
    }
    if (['start', 'verify'].includes(step) && !completed('prepare', ['success', 'skipped'])) {
      throw new Error('请先根据各节点的实际检查或获取结果，完成镜像和权重准备。')
    }
    if (step === 'verify' && !completed('start', ['success'])) throw new Error('请先记录方案所需服务的就绪结果，再验证推理。')
  }
  async function approvedTask(owner, taskId, planVersion, signal) {
    const task = await ownedTask(owner, taskId, signal)
    requireVersion(task, planVersion)
    if (approvalState(task) !== 'approved') throw new Error('当前版本部署方案尚未获人工确认。')
    if (task.status !== 'running') throw new Error('请先确认进入部署执行并开始任务。')
    return task
  }
  async function savePlan(owner, taskId, input, signal) {
    const task = await ownedTask(owner, taskId, signal)
    if (!active(task) || task.status === 'running' || task.runtime.startedAt) throw new Error('执行已开始或任务已结束；请新建任务以调整方案。')
    const plan = { ...task.plan, ...validateDeploymentPlan(input) }
    if (JSON.stringify(plan) !== JSON.stringify(task.plan)) {
      const saved = await request(`/tasks/${task.id}/plan`, { body: { plan, expectedVersion: task.version }, signal })
      if (saved.task.status === 'awaiting-approval') return summary(saved.task)
      return update(saved.task, 'awaiting-approval', saved.task.runtime, signal)
    }
    return task.status === 'awaiting-approval' ? summary(task) : update(task, 'awaiting-approval', task.runtime, signal)
  }
  function withStep(task, step, status, detail, at = now()) {
    return { ...task.runtime, stepEvidence: { ...task.runtime.stepEvidence,
      [step]: { planVersion: task.planVersion, status, detail, at } } }
  }
  return {
    async planForApproval(owner, taskId, planVersion, signal) {
      const task = await ownedTask(owner, taskId, signal)
      requireVersion(task, planVersion)
      return task
    },
    async markApproval(owner, taskId, planVersion, state, signal) {
      const task = await ownedTask(owner, taskId, signal)
      requireVersion(task, planVersion)
      if (approvalState(task) === 'approved') return summary(task)
      return update(task, task.status, { ...task.runtime, planApproval: { planVersion, state } }, signal)
    },
    async assertApproved(owner, taskId, planVersion, signal, step) {
      const task = await approvedTask(owner, taskId, planVersion, signal)
      if (step) requirePrerequisites(task, step)
      return summary(task)
    },
    async recordDelivery(owner, record, signal) {
      if (record.status === 'cancelled') return
      const task = await approvedTask(owner, record.taskId, record.planVersion, signal)
      const targets = record.targets ?? [record]
      const nodePorts = new Map(task.plan.nodes.map((node) => [node.target, node.port]))
      const history = task.runtime.delivered?.planVersion === task.planVersion ? task.runtime.delivered.files : []
      const distributed = new Set(history)
      const expected = new Map(task.plan.distribution.flatMap((row) => row.files.map((file) => [fileKey(row, file), file.sha256])))
      for (const row of targets) {
        if (row.status !== 'uploaded' && row.status !== 'verified') continue
        // 端口与已确认方案节点不一致的记录不计入分发进度。
        if (row.port !== undefined && row.port !== nodePorts.get(row.target)) continue
        for (const file of row.files) {
          const key = fileKey(row, file)
          if (expected.get(key) === file.sha256 && expected.has(key)) distributed.add(key)
        }
      }
      const files = [...expected.keys()].filter((key) => distributed.has(key))
      if (!expected.size) return summary(task)
      const done = files.length === expected.size
      const runtime = withStep(task, 'distribute', done ? 'success' : 'warning',
        done ? `所需脚本已全部分发（${files.length} 项）` : `已确认分发 ${files.length}/${expected.size} 项；未完成项请查看脚本页`)
      return update(task, task.status, { ...runtime, delivered: { planVersion: task.planVersion, files } }, signal)
    },
    async record(owner, { action, taskId, model, version, section, outcome, evidence, plan: input, step, stepStatus, planVersion }, signal) {
      if (action === 'create') {
        if (typeof model !== 'string' || !deploymentModelId.test(model) || typeof version !== 'string' || !version.trim()
          || typeof section !== 'string' || !section.trim()) throw new Error('创建部署任务需要完整模型 ID、官方文档版本和已选章节 ID。')
        const plan = input === undefined ? undefined : validateDeploymentPlan(input)
        const result = await lookup(model, { version, section, signal })
        if (result.status !== 'selected') throw new Error('未找到所选官方方案，不能创建部署任务。')
        const { task } = await request('/tasks', { signal, body: {
          mode: 'real', model, ...(plan && { status: 'awaiting-approval' }),
          plan: { framework: ascendFramework, deploymentMode: officialDeploymentMode(result.selected),
            docsVersion: version, section, source: result.selected.url, ...plan },
          runtime: { deploymentOwner: owner },
        } })
        return summary(task)
      }
      if (action === 'save_plan') return savePlan(owner, taskId, input, signal)
      const task = await ownedTask(owner, taskId, signal)
      if (action === 'status') return summary(task)
      if (action === 'start') {
        requireVersion(task, planVersion)
        if (approvalState(task) !== 'approved') throw new Error('请先人工确认当前版本的完整部署方案。')
        if (task.status === 'running') return summary(task)
        return update(task, 'running', { ...task.runtime, startedAt: now() }, signal)
      }
      if (action === 'step') {
        requireVersion(task, planVersion)
        if (!evidenceSteps.has(step) || !evidenceStatuses.has(stepStatus) || !evidenceText(evidence)) throw new Error('需提供可记录的阶段、状态和简短证据。')
        if (step !== 'inspect' && (task.status !== 'running' || approvalState(task) !== 'approved')) throw new Error('请先人工确认当前方案，并在实际部署开始后计时。')
        if (step === 'verify' && stepStatus === 'success') throw new Error('验证通过请使用 finish，并填写实际推理依据。')
        requirePrerequisites(task, step)
        return update(task, task.status, withStep(task, step, stepStatus, evidence.trim()), signal)
      }
      if (action === 'finish') {
        if (!outcomes.has(outcome) || !evidenceText(evidence)) throw new Error('结束部署需要结果及简短的验证、失败或取消依据。')
        if (task.planVersion !== planVersion) throw new Error('方案版本已变更，请读取当前任务后再记录。')
        if (task.status === outcome) return summary(task)
        if (!active(task) || (outcome === 'succeeded' && (task.status !== 'running' || approvalState(task) !== 'approved'))) {
          throw new Error('任务未运行、未确认方案或已结束，不能写入该结果。')
        }
        if (outcome === 'succeeded') requirePrerequisites(task, 'verify')
        const finishedAt = now()
        const runtime = outcome === 'succeeded' ? withStep(task, 'verify', 'success', evidence.trim(), finishedAt) : task.runtime
        return update(task, outcome, { ...runtime, finishedAt, outcomeEvidence: evidence.trim() }, signal)
      }
      throw new Error('未知的部署任务记录动作。')
    },
  }
}
