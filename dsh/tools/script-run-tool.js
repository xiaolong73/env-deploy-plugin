import { approvedPort } from '../domain/deployment-plan.js'
import { validateSshPort, validateTarget } from '../domain/ssh-target.js'
import { scriptPath, sources } from '../domain/script-run.js'
import { MAX_ACTIVE_SCRIPT_RUNS } from '../service/script-runs.js'
import { createScriptRunWaves } from '../service/script-run-waves.js'

const toolName = 'run_ascend_script'
const maxRuns = MAX_ACTIVE_SCRIPT_RUNS
const steps = ['prepare', 'start', 'verify']
const batchSteps = ['prepare', 'start']
const token = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const runId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const jobFields = {
  target: { type: 'string', description: '已登记的 SSH 目标。' },
  port: { type: 'integer', minimum: 1, maximum: 65535, description: '用户明确指定的 SSH 端口；省略时沿用已登记配置。' },
  path: { type: 'string', description: '已审阅并存在于宿主机的 .sh 脚本绝对路径。' },
  kind: { type: 'string', enum: Object.keys(sources), description: '实际用途；包含多种操作时选 script。' },
}
const list = (pattern) => ({ type: 'array', minItems: 1, maxItems: maxRuns, uniqueItems: true,
  items: { type: 'string', pattern: pattern.source } })
const validToken = (value, pattern) => typeof value === 'string' && pattern.test(value)

function requireKeys(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !allowed.includes(key))) {
    throw new Error('参数不符合当前运行操作。')
  }
}

function tokens(value, pattern, label) {
  if (!Array.isArray(value) || !value.length || value.length > maxRuns || new Set(value).size !== value.length
    || !Array.from(value).every((id) => validToken(id, pattern))) throw new Error(`${label} 必须包含 1–${maxRuns} 个不同的有效标识。`)
  return [...value]
}

function validateJob({ target, port, path, kind }, stage) {
  validateTarget(target)
  if (port !== undefined) validateSshPort(port)
  scriptPath(path)
  if (!Object.hasOwn(sources, kind)) throw new Error('请选择脚本用途。')
  if (stage !== undefined && !steps.includes(stage)) throw new Error('无效的脚本部署阶段。')
  const resourceScript = kind === 'weights' || kind === 'image'
  if (resourceScript && stage !== undefined && stage !== 'prepare') throw new Error('权重下载和镜像拉取属于资源准备阶段。')
  return { target, port, path, kind, step: resourceScript ? 'prepare' : stage }
}

function approvedNode(task, target) {
  const node = task?.plan?.nodes?.find((node) => node.target === target)
  if (!node) throw new Error(`脚本目标 ${target} 不在已确认部署节点中。`)
  return node
}

function physicalHosts(node, endpoint) {
  // Do not resolve DNS or probe machines. Compare only known SSH metadata and confirmed plan identifiers.
  return [...new Set([node.target.split('@').at(-1), node.address, node.privateIp, node.publicIp, endpoint?.hostname]
    .filter(Boolean).map((host) => host.toLowerCase().replace(/\.$/, '')))]
}

export function registerScriptRunTool(ctx, tracker, deploymentTasks, resolveTarget) {
  const waves = createScriptRunWaves(tracker)
  return ctx.tools.register({
    name: toolName,
    description: '异步运行已审阅的宿主机 Bash 脚本，或并行提交一个明确指定的资源准备/启动批次。批次不会自动推进或重试；脚本成功退出不代表服务就绪。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['run', 'batch', 'status'], description: '默认 run（填写 target、path、kind）；batch 提交一个并行批次；status 只读。' },
        ...jobFields,
        taskId: { type: 'string', description: '部署任务 ID。batch 必填；单脚本绑定任务时填写。' },
        planVersion: { type: 'integer', minimum: 1, description: '与 taskId 一起提供当前已确认方案版本。' },
        stage: { type: 'string', enum: steps, description: 'batch 必须指定 prepare 或 start；单脚本的镜像拉取和权重下载默认 prepare。' },
        runs: { type: 'array', minItems: 1, maxItems: maxRuns, description: 'batch 必填。一次提交整个并行批次，同一主机仅一个脚本；不会自动拆分。',
          items: { type: 'object', required: ['target', 'path', 'kind'], additionalProperties: false, properties: jobFields } },
        requestId: { type: 'string', pattern: token.source, description: 'batch 必填：本会话中本批次的固定标识。status 可按此标识查询。' },
        after: { ...list(token), description: 'batch 可选：同一任务版本明确依赖的批次标识。各前置脚本须已成功退出，否则不会启动。' },
        runIds: { ...list(runId), description: 'status 查询的运行 ID 列表，与 requestId 二选一。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, { viewId: _viewId, ...result }) => [{ type: 'text', text: JSON.stringify(result) }],
      presentationMeta: (_args, { viewId }) => viewId ? { modelDeploymentRunView: { viewId } } : {},
    },
    async execute(args, { agent, signal }) {
      const owner = agent?.session?.id
      if (!owner) throw new Error('请在 DSH 会话中运行脚本。')
      signal?.throwIfAborted()
      const { action = 'run', requestId, runIds, taskId, planVersion, stage } = args
      if (action === 'status') {
        requireKeys(args, ['action', 'requestId', 'runIds'])
        if ((requestId === undefined) === (runIds === undefined)) throw new Error('请选择 requestId 或 runIds 查询运行状态。')
        if (requestId !== undefined && !validToken(requestId, token)) throw new Error('无效的 requestId。')
        return waves.status(owner, { requestId, runIds: runIds === undefined ? undefined : tokens(runIds, runId, 'runIds') })
      }
      if (action === 'batch') {
        requireKeys(args, ['action', 'requestId', 'taskId', 'planVersion', 'stage', 'runs', 'after'])
        if (!validToken(requestId, token)) throw new Error('批量运行需要有效且固定的 requestId。')
        if (typeof taskId !== 'string' || !taskId.trim() || taskId.length > 128 || !Number.isSafeInteger(planVersion) || planVersion < 1) {
          throw new Error('批量运行需要当前 taskId 和正整数 planVersion。')
        }
        if (!batchSteps.includes(stage)) throw new Error('批量运行仅支持 prepare 或 start 阶段。')
        if (!Array.isArray(args.runs) || !args.runs.length || args.runs.length > maxRuns) throw new Error(`批次需要 1–${maxRuns} 条脚本。`)
        const after = args.after === undefined ? [] : tokens(args.after, token, 'after').sort()
        if (after.includes(requestId)) throw new Error('批次不能依赖自身。')
        const jobs = Array.from(args.runs, (input) => {
          requireKeys(input, Object.keys(jobFields))
          const job = validateJob(input, stage)
          if (job.path.length > 1024) throw new Error('远端脚本路径过长。')
          return job
        })
        const fingerprint = JSON.stringify([taskId, planVersion, stage, after, jobs])
        const replay = waves.replay(owner, requestId, fingerprint)
        if (replay) return replay
        if (typeof deploymentTasks?.assertRunning !== 'function') throw new Error('当前未启用部署任务授权。')
        const task = await deploymentTasks.assertRunning(owner, taskId, planVersion, signal, stage)
        if (task?.id !== taskId || task.planVersion !== planVersion) throw new Error('当前任务版本不可用于批量运行。')
        const approved = jobs.map((job) => {
          const node = approvedNode(task, job.target)
          return { ...job, node, port: approvedPort(node, job.port) }
        })
        signal?.throwIfAborted()
        const bound = await Promise.all(approved.map(async ({ node, ...job }) => {
          const endpoint = await resolveTarget?.(job.target, { port: job.port })
          const hosts = physicalHosts(node, endpoint)
          return { ...job, hosts }
        }))
        signal?.throwIfAborted()
        const seen = new Set()
        for (const { hosts } of bound) {
          if (hosts.some((host) => seen.has(host))) throw new Error('同一批次不能包含同一主机上的多个脚本。')
          for (const host of hosts) seen.add(host)
        }
        return waves.startWave(owner, { requestId, fingerprint, taskId, planVersion, stage, after, jobs: bound })
      }
      if (action !== 'run') throw new Error('无效的脚本运行操作。')
      requireKeys(args, ['action', ...Object.keys(jobFields), 'taskId', 'planVersion', 'stage'])
      const { target, path, port, kind, step } = validateJob(args, stage)
      if ((taskId === undefined) !== (planVersion === undefined)) throw new Error('部署任务 ID 和方案版本须一起填写。')
      if (taskId !== undefined && !step) throw new Error('绑定部署任务的脚本需要填写执行阶段。')
      let effectivePort = port
      if (taskId !== undefined) {
        const task = await deploymentTasks.assertRunning(owner, taskId, planVersion, signal, step)
        effectivePort = approvedPort(approvedNode(task, target), port)
      }
      signal?.throwIfAborted()
      return tracker.start(owner, target, path, kind, {
        port: effectivePort, ...(step !== undefined && { stage: step }), ...(taskId !== undefined && { taskId, planVersion }),
      })
    },
  })
}
