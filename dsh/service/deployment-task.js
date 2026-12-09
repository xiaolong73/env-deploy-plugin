import { isTaskId } from '../domain/contract.js'
import { ascendFramework, officialDeploymentMode } from '../shared/official-summary.js'
import { deploymentModelId, validateDeploymentPlan } from '../domain/deployment-plan.js'

const outcomes = new Set(['succeeded', 'failed', 'cancelled'])
const evidenceSteps = new Set(['inspect', 'prepare', 'start', 'verify'])
const evidenceStatuses = new Set(['running', 'success', 'warning', 'failed', 'skipped'])
const executionPrerequisites = {
  distribute: { passing: ['success'], downstream: ['prepare', 'start', 'verify'] },
  prepare: { passing: ['success', 'skipped'], downstream: ['start', 'verify'] },
  start: { passing: ['success'], downstream: ['verify'] },
}
const evidenceText = (value) => typeof value === 'string' && value.trim() && value.length <= 1000
const active = (task) => ['planning', 'awaiting-approval', 'running'].includes(task.status)
const fileKey = (row, file) => JSON.stringify([row.target, row.destination, file.name])

export function createDeploymentTaskService({ request, lookup, lookupSnapshot, now = () => new Date().toISOString() }) {
  function summary(task) {
    const { id, model, status, runtime, createdAt, version } = task
    const plan = task.plan ?? {}
    const { distribution = [] } = plan
    const steps = Object.fromEntries(Object.entries(runtime.stepEvidence ?? {}).filter(([, row]) => row.planVersion === task.planVersion)
      .map(([id, { status, detail, at, invalidatedAt }]) => [id, {
        status, detail, ...(at && { at }), ...(invalidatedAt && { invalidatedAt }),
      }]))
    if (plan.nodes) {
      steps.plan = { status: 'success', detail: '本版方案已保存' }
      if (!distribution.length) steps.distribute = { status: 'skipped', detail: '方案无需分发脚本' }
    }
    return {
      id, model, status, createdAt, revision: version, framework: plan.framework, deploymentMode: plan.deploymentMode,
      version: plan.docsVersion, section: plan.section, source: plan.source, planVersion: task.planVersion,
      ...(plan.nodes && { plan: { nodes: plan.nodes, links: plan.links, image: plan.image, weights: plan.weights,
        startup: plan.startup, acceptance: plan.acceptance, distribution } }),
      steps, startedAt: runtime.startedAt ?? null, finishedAt: runtime.finishedAt ?? null,
      ...(runtime.sourceTaskId && { sourceTaskId: runtime.sourceTaskId }),
      ...(runtime.executionStartedAt && { executionStartedAt: runtime.executionStartedAt }),
      ...(runtime.outcomeEvidence && { outcomeEvidence: runtime.outcomeEvidence }),
    }
  }
  async function ownedTask(owner, taskId, signal) {
    if (!owner || !isTaskId(taskId)) throw new Error('请提供当前会话的有效部署任务 ID。')
    const { task } = await request(`/tasks/${taskId}?limit=1`, { signal })
    if (task?.mode !== 'real' || task.runtime?.deploymentOwner !== owner) {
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
    if (task.planVersion !== planVersion || !task.plan?.nodes || !active(task)) throw new Error('方案版本已变更、任务已结束或尚无完整方案。')
  }
  function requirePrerequisites(task, step) {
    const evidence = task.runtime.stepEvidence ?? {}
    const completed = (id) => evidence[id]?.planVersion === task.planVersion && executionPrerequisites[id].passing.includes(evidence[id].status)
    if (executionPrerequisites.distribute.downstream.includes(step) && task.plan.distribution.length && !completed('distribute')) {
      throw new Error('请先完成当前方案的全部脚本分发，再进入资源准备。')
    }
    if (executionPrerequisites.prepare.downstream.includes(step) && !completed('prepare')) {
      throw new Error('请先根据各节点的实际检查或获取结果，完成镜像和权重准备。')
    }
    if (executionPrerequisites.start.downstream.includes(step) && !completed('start')) {
      throw new Error('请先记录方案所需服务的就绪结果，再验证推理。')
    }
  }
  async function runningTask(owner, taskId, planVersion, signal) {
    const task = await ownedTask(owner, taskId, signal)
    requireVersion(task, planVersion)
    if (task.status !== 'running') throw new Error('请先调用 start 开始任务。')
    return task
  }
  /** start 之后只允许改分发目标：目录、文件名和 SHA-256 必须保持不变。 */
  function rebinding(previous, next) {
    const normalize = (plan) => { try { return validateDeploymentPlan(plan) } catch { return plan } }
    const { distribution: before = [], ...restBefore } = normalize(previous) ?? {}
    const { distribution: after = [], ...restAfter } = normalize(next) ?? {}
    if (JSON.stringify(restBefore) !== JSON.stringify(restAfter) || before.length !== after.length) return undefined
    const key = (row) => `${row.destination}\0${(row.files ?? []).map((file) => `${file.name}:${file.sha256}`).join(',')}`
    const pending = new Map(before.map((row) => [key(row), row]))
    const changes = []
    for (const row of after) {
      const original = pending.get(key(row))
      if (!original) return undefined
      pending.delete(key(row))
      if (original.target !== row.target) changes.push({ from: original.target, to: row.target })
    }
    return changes.length ? changes : undefined
  }

  async function rebind(task, plan, changes, signal) {
    const saved = await request(`/tasks/${task.id}/plan`, { body: { plan, expectedVersion: task.version }, signal })
    const next = saved.task
    const { stepEvidence = {}, delivered: _delivered, ...runtime } = next.runtime ?? {}
    // 已完成的阶段证据描述的是同一批机器和脚本的事实，随方案版本平移；分发证据必须重开。
    const carried = Object.fromEntries(Object.entries(stepEvidence).map(([step, row]) => [step,
      row?.planVersion === task.planVersion ? { ...row, planVersion: next.planVersion } : row]))
    const at = now()
    carried.distribute = {
      planVersion: next.planVersion, status: 'pending', at,
      detail: `分发目标已重新绑定（${changes.map(({ from, to }) => `${from} → ${to}`).join('；')}），需要按新目标重新分发。`,
    }
    return update(next, next.status, { ...runtime, stepEvidence: carried }, signal)
  }

  async function savePlan(owner, taskId, input, signal) {
    const task = await ownedTask(owner, taskId, signal)
    const plan = { ...task.plan, ...validateDeploymentPlan(input) }
    if (JSON.stringify(plan) === JSON.stringify(task.plan)) return summary(task)
    if (!active(task)) throw new Error('任务已结束；请新建任务以调整方案。')
    if (task.runtime.sourceTaskId) throw new Error('重新部署仅支持原机器和原参数；如需变更，请创建新部署方案。')
    if (task.status === 'running') {
      const changes = rebinding(task.plan, plan)
      if (!changes) throw new Error('任务已在执行：只可重新绑定分发目标（目录、文件名和 SHA-256 保持不变）；其他调整请新建任务。')
      return rebind(task, plan, changes, signal)
    }
    const saved = await request(`/tasks/${task.id}/plan`, { body: { plan, expectedVersion: task.version }, signal })
    return summary(saved.task)
  }
  function withStep(task, step, status, detail, at = now()) {
    const { planVersion } = task
    const stepEvidence = { ...task.runtime.stepEvidence }
    const previous = stepEvidence[step]
    const invalidatedAt = previous?.planVersion === planVersion ? previous.invalidatedAt : undefined
    stepEvidence[step] = { planVersion, status, detail, at, ...(invalidatedAt && { invalidatedAt }) }
    const prerequisite = Object.hasOwn(executionPrerequisites, step) ? executionPrerequisites[step] : undefined
    const wasPassing = previous?.planVersion === planVersion && prerequisite?.passing.includes(previous.status)
    const hasDependentEvidence = prerequisite?.downstream.some((id) =>
      stepEvidence[id]?.planVersion === planVersion && stepEvidence[id].status !== 'pending')
    if (prerequisite && !prerequisite.passing.includes(status) && (wasPassing || hasDependentEvidence)) {
      for (const dependent of prerequisite.downstream) {
        stepEvidence[dependent] = { planVersion, status: 'pending', detail: '前置阶段已重开，需要重新核对。', invalidatedAt: at }
      }
    }
    return { ...task.runtime, stepEvidence }
  }
  return {
    /** 会话确定要部署某个模型时立即建立任务：界面马上有任务 ID，并从这一刻开始计时。 */
    async ensure(owner, { model } = {}, signal) {
      if (!owner || typeof model !== 'string' || !deploymentModelId.test(model)) return null
      const { tasks: rows = [] } = await request('/tasks?limit=50', { signal })
      const mine = rows.filter((task) => task.mode === 'real' && task.runtime?.deploymentOwner === owner)
      const existing = mine.find((task) => task.model === model && active(task))
      if (existing) return summary(existing)
      const { task } = await request('/tasks', { signal, body: { mode: 'real', model, runtime: { deploymentOwner: owner } } })
      return summary(task)
    },
    async latestRedeployment(owner, sourceTaskId, signal) {
      if (!owner || !isTaskId(sourceTaskId)) throw new Error('请提供当前会话的有效部署任务 ID。')
      const { task } = await request(`/tasks/${sourceTaskId}/redeployment?${new URLSearchParams({ owner })}`, { signal })
      return task ? summary(task) : null
    },
    async discardRedeployment(owner, taskId, signal) {
      const task = await ownedTask(owner, taskId, signal)
      if (!task.runtime.sourceTaskId || !['planning', 'awaiting-approval'].includes(task.status)) {
        throw Object.assign(new Error('只可放弃尚未执行的重新部署任务。'), { statusCode: 409 })
      }
      return update(task, 'cancelled', { ...task.runtime, finishedAt: now(), outcomeEvidence: '用户放弃未执行的重新部署。' }, signal)
    },
    async assertRunning(owner, taskId, planVersion, signal, step) {
      const task = await runningTask(owner, taskId, planVersion, signal)
      if (step) requirePrerequisites(task, step)
      return summary(task)
    },
    async recordDelivery(owner, record, signal) {
      if (record.status === 'cancelled') return
      const task = await runningTask(owner, record.taskId, record.planVersion, signal)
      const reuse = record.action === 'reuse'
      if (reuse && !task.runtime.sourceTaskId) throw new Error('只有重新部署任务可以核验复用远端脚本。')
      const targets = record.targets ?? [record]
      const nodePorts = new Map(task.plan.nodes.map((node) => [node.target, node.port]))
      const history = task.runtime.delivered?.planVersion === task.planVersion ? task.runtime.delivered : undefined
      const distributed = new Set(history?.files)
      const reused = new Set(history?.reusedFiles)
      const expected = new Map(task.plan.distribution.flatMap((row) => row.files.map((file) => [fileKey(row, file), file.sha256])))
      for (const row of targets) {
        if (!reuse && row.status !== 'uploaded' && row.status !== 'verified') continue
        // 端口与已确认方案节点不一致的记录不计入分发进度。
        if (reuse ? row.port !== nodePorts.get(row.target) : row.port !== undefined && row.port !== nodePorts.get(row.target)) continue
        for (const file of row.files) {
          const key = fileKey(row, file)
          if (!expected.has(key) || expected.get(key) !== file.sha256) continue
          if (!reuse) {
            distributed.add(key)
            reused.delete(key)
          } else if (file.status === 'reused' && !distributed.has(key)) {
            distributed.add(key)
            reused.add(key)
          } else if (['missing', 'mismatch', 'unreadable'].includes(file.status)) {
            distributed.delete(key)
            reused.delete(key)
          }
        }
      }
      const files = [...expected.keys()].filter((key) => distributed.has(key))
      const reusedFiles = files.filter((key) => reused.has(key))
      if (!expected.size) return summary(task)
      const done = files.length === expected.size
      const detail = task.runtime.sourceTaskId
        ? `已确认 ${files.length}/${expected.size} 项（上传 ${files.length - reusedFiles.length} 项，核验复用 ${reusedFiles.length} 项）${done ? '' : '；未完成项请查看脚本页'}`
        : done ? `所需脚本已全部分发（${files.length} 项）` : `已确认分发 ${files.length}/${expected.size} 项；未完成项请查看脚本页`
      const runtime = withStep(task, 'distribute', done ? 'success' : 'warning', detail)
      return update(task, task.status, { ...runtime, delivered: { planVersion: task.planVersion, files,
        ...(reusedFiles.length && { reusedFiles }) } }, signal)
    },
    async record(owner, { action, taskId, model, version, section, snapshot, outcome, evidence, plan: input, step, stepStatus, planVersion }, signal, workspace) {
      if (snapshot !== undefined && action !== 'create') throw new Error('本地官方快照仅用于 create。')
      if (action === 'create') {
        if (typeof model !== 'string' || !deploymentModelId.test(model) || typeof version !== 'string' || !version.trim()
          || typeof section !== 'string' || !section.trim()) throw new Error('创建部署任务需要完整模型 ID、官方文档版本和已选章节 ID。')
        const plan = input === undefined ? undefined : validateDeploymentPlan(input)
        if (snapshot !== undefined && !lookupSnapshot) throw new Error('当前插件未启用本地官方快照校验。')
        const result = snapshot === undefined
          ? await lookup(model, { version, section, signal })
          : await lookupSnapshot(model, { version, section, snapshot, workspace, signal })
        if (result.status !== 'selected') throw new Error('未找到所选官方方案，不能创建部署任务。')
        const nextPlan = { framework: ascendFramework, deploymentMode: officialDeploymentMode(result.selected),
          docsVersion: version, section, source: result.selected.url, ...plan,
           ...(result.htmlSha256 && { docsHtmlSha256: result.htmlSha256 }) }
        // 登记模型时已建过任务：补齐方案即可，沿用同一个任务 ID，计时不中断。
        const { tasks: rows = [] } = await request('/tasks?limit=50', { signal })
        const pending = rows.find((task) => task.mode === 'real' && task.runtime?.deploymentOwner === owner
          && task.model === model && active(task) && !task.plan?.nodes)
        if (pending) {
          const saved = await request(`/tasks/${pending.id}/plan`, { body: { plan: nextPlan, expectedVersion: pending.version }, signal })
          return summary(saved.task)
        }
        const { task } = await request('/tasks', { signal, body: { mode: 'real', model, plan: nextPlan, runtime: { deploymentOwner: owner } } })
        return summary(task)
      }
      if (action === 'save_plan') return savePlan(owner, taskId, input, signal)
      if (action === 'redeploy') {
        if (!owner || !isTaskId(taskId)) throw new Error('请提供当前会话的有效来源任务 ID。')
        if ([model, version, section, input, outcome, evidence, step, stepStatus, planVersion].some((value) => value !== undefined)) {
          throw new Error('重新部署仅需来源任务 ID，不接受方案修改或执行参数。')
        }
        const { task } = await request(`/tasks/${taskId}/redeployment`, { body: { owner }, signal })
        return summary(task)
      }
      const task = await ownedTask(owner, taskId, signal)
      if (action === 'status') return summary(task)
      if (action === 'start') {
        requireVersion(task, planVersion)
        if (task.status === 'running') return summary(task)
        const inspection = task.runtime.stepEvidence?.inspect
        if (task.runtime.sourceTaskId && (inspection?.planVersion !== planVersion || inspection.status !== 'success')) {
          throw new Error('重新部署前须完成当前方案的只读预检并记录成功证据。')
        }
        const at = now()
        return update(task, 'running', { ...task.runtime, startedAt: task.runtime.startedAt ?? at, executionStartedAt: at }, signal)
      }
      if (action === 'step') {
        requireVersion(task, planVersion)
        if (!evidenceSteps.has(step) || !evidenceStatuses.has(stepStatus) || !evidenceText(evidence)) throw new Error('需提供可记录的阶段、状态和简短证据。')
        if (step !== 'inspect' && task.status !== 'running') throw new Error('请先调用 start 开始任务，并在实际部署开始后计时。')
        if (step === 'verify' && stepStatus === 'success') throw new Error('验证通过请使用 finish，并填写实际推理依据。')
        requirePrerequisites(task, step)
        return update(task, task.status, withStep(task, step, stepStatus, evidence.trim()), signal)
      }
      if (action === 'finish') {
        if (!outcomes.has(outcome) || !evidenceText(evidence)) throw new Error('结束部署需要结果及简短的验证、失败或取消依据。')
        if (task.planVersion !== planVersion) throw new Error('方案版本已变更，请读取当前任务后再记录。')
        if (task.status === outcome) return summary(task)
        if (!active(task) || (outcome === 'succeeded' && task.status !== 'running')) {
          throw new Error('任务未运行或已结束，不能写入该结果。')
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
