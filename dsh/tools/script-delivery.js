import { createHash, randomUUID } from 'node:crypto'
import { approvedPort } from '../domain/deployment-plan.js'
import { validateSshPort, validateTarget } from '../domain/ssh-target.js'
import { uploadDirectory, uploadFileName } from '../domain/upload-path.js'

const toolName = 'ascend_script_delivery'
const batchConcurrency = 3
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const errorMessage = (error) => error?.message ?? String(error)
const groupKey = (target, destination, port) => `${target}\0${port ?? ''}\0${destination}`

const targetParameter = { type: 'string', description: '上传目标的已配置 SSH 别名或 user@host。' }
const portParameter = { type: 'integer', minimum: 1, maximum: 65535, description: '用户明确指定的 SSH 端口。省略时沿用目标的 SSH 配置。' }
const destinationParameter = { type: 'string', description: '用户已明确指定的远端绝对目录。缺失目录按需创建。' }
const filesParameter = {
  type: 'array', minItems: 1, maxItems: 32, items: {
    type: 'object', required: ['name', 'body'], additionalProperties: false,
    properties: { name: { type: 'string' }, body: { type: 'string', minLength: 1 } },
  },
}

function bindTarget(input) {
  const { target, destination, files, port } = input ?? {}
  validateTarget(target)
  if (port !== undefined) validateSshPort(port)
  const directory = uploadDirectory(destination)
  if (!Array.isArray(files) || !files.length || files.length > 32) throw new Error('每组需提供 1–32 个 .sh 脚本。')
  const seen = new Set()
  // Snapshot the normalized bytes before any asynchronous plan validation or upload.
  const scripts = Array.from(files, (file) => {
    const { name, body } = file ?? {}
    if (typeof name !== 'string' || !uploadFileName.test(name) || seen.has(name.toLowerCase())
      || typeof body !== 'string' || !body.trim()) {
      throw new Error('请提供文件名唯一且内容非空的 .sh 脚本。文件名仅用字母、数字、点、下划线或中划线。')
    }
    seen.add(name.toLowerCase())
    const normalized = body.replace(/\r\n/g, '\n')
    return { name, body: normalized, bytes: Buffer.byteLength(normalized), sha256: sha256(normalized) }
  })
  return { target, ...(port !== undefined && { port }), directory, scripts }
}

const fileMetadata = ({ scripts }) => scripts.map(({ name, bytes }) => ({ name, bytes }))

function taskBinding(deploymentTasks, owner, taskId, planVersion) {
  if (taskId === undefined && planVersion === undefined) return null
  if (typeof taskId !== 'string' || !taskId.trim() || !Number.isSafeInteger(planVersion) || planVersion < 1) {
    throw new Error('任务关联需要同时提供 taskId 和正整数 planVersion。')
  }
  if (typeof deploymentTasks?.assertRunning !== 'function') throw new Error('当前未启用部署任务授权。')
  return {
    async assert(groups, signal) {
      signal?.throwIfAborted()
      const summary = await deploymentTasks.assertRunning(owner, taskId, planVersion, signal)
      signal?.throwIfAborted()
      const distribution = summary?.plan?.distribution
      if (summary?.id !== taskId || summary.planVersion !== planVersion || !Array.isArray(distribution)) {
        throw new Error('已确认的任务版本没有可用的脚本分发授权。')
      }
      const nodes = new Map((summary.plan.nodes ?? []).map((node) => [node.target, node]))
      return groups.map((group) => {
        const { target, directory, scripts } = group
        // A subset is permitted, but a single approved group must cover every requested file.
        const matches = distribution.some((entry) => entry?.target === target && entry.destination === directory
          && Array.isArray(entry.files) && scripts.every(({ name, sha256 }) =>
            entry.files.some((file) => file?.name === name && file.sha256 === sha256)))
        if (!matches) throw new Error(`${target}:${directory} 的目标目录、脚本名称或 SHA-256 与已确认的分发授权不一致。`)
        // 远程写入的端口取自已确认方案的节点，调用方不能临时改成计划外的端口。
        const approved = approvedPort(nodes.get(target), group.port)
        return { ...group, ...(approved !== undefined && { port: approved }) }
      })
    },
  }
}

async function transfer(upload, { target, port, directory, scripts }, verify, signal, { requireReceipt, batch } = {}) {
  try {
    const uploaded = await upload(target, { directory, files: scripts.map(({ name, body }) => ({ name, body })), verify }, { port, signal })
    if (uploaded?.destination !== directory) throw new Error('后端报告的写入路径与提交的目录不一致')
    if (requireReceipt && (!Array.isArray(uploaded.files) || uploaded.files.length !== scripts.length
      || !scripts.every(({ name }) => uploaded.files.some((file) => file?.name === name)))) {
      throw new Error('后端没有报告完整的文件写入清单')
    }
    if (!verify) return { status: 'uploaded', destination: uploaded.destination }
    const files = scripts.map(({ name, bytes, sha256 }) => {
      if (uploaded.files?.find((file) => file?.name === name)?.sha256 !== sha256) {
        throw new Error(`${name} 的回读 SHA-256 缺失或不一致`)
      }
      return { name, bytes, sha256 }
    })
    return { status: 'verified', files, verifiedAt: new Date().toISOString() }
  } catch (error) {
    const cancelled = batch && signal?.aborted && (error === signal.reason || error?.name === 'AbortError')
    return { status: cancelled ? 'cancelled' : 'failed', error: `${errorMessage(error)}。部分文件可能已写入，请核对目标目录。` }
  }
}

const normalizeHostname = (hostname) => hostname.toLowerCase().replace(/\.$/, '')

async function batchEndpoint(resolveTarget, { target, port }) {
  // Without endpoint metadata, do not assume differently named targets are distinct.
  if (!resolveTarget) return ''
  const endpoint = await resolveTarget(target, { port })
  if (!endpoint?.hostname) throw new Error('SSH 服务未返回目标主机名。')
  validateSshPort(endpoint.port)
  // Connection pool keys also include credentials; uploads to the same host/port
  // can touch shared paths even if they use different login identities.
  return `${normalizeHostname(endpoint.hostname)}\0${endpoint.port}`
}

async function runBatch(queue, signal, run) {
  const active = new Set()
  async function worker() {
    while (!signal?.aborted) {
      const next = queue.findIndex(({ endpoint }) => !active.has(endpoint))
      if (next === -1) return
      const [{ endpoint, index }] = queue.splice(next, 1)
      active.add(endpoint)
      try {
        await run(index)
      } finally {
        active.delete(endpoint)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(batchConcurrency, queue.length) }, worker))
}

export function registerScriptDeliveryTool(ctx, { upload, resolveTarget }, deploymentTasks) {
  const deliveries = new Map()
  return ctx.tools.register({
    name: toolName,
    description: '直接分发部署脚本或用户明确要求交付的 Bash 文件，无需逐次审批。已有同名文件会被保留。绑定任务时按已确认的方案校验目标、路径和脚本哈希。',
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['upload', 'batch_upload', 'status'] },
        target: targetParameter,
        port: portParameter,
        destination: destinationParameter,
        files: filesParameter,
        targets: {
          type: 'array', minItems: 1, maxItems: 16, description: 'batch_upload 使用：每组指定唯一的 SSH 目标和目录组合，以及待上传脚本。同一批次内不同 SSH 端点可并行，建议每轮分发只提交一次，不要并行调用。',
          items: {
            type: 'object', required: ['target', 'destination', 'files'], additionalProperties: false,
            properties: { target: targetParameter, port: portParameter, destination: destinationParameter, files: filesParameter },
          },
        },
        verify: { type: 'boolean', description: '仅在用户明确请求回读 SHA-256 校验时设为 true，默认不回读。批量时适用于所有目标。' },
        deliveryId: { type: 'string', description: '查询状态使用的上传 ID。' },
        taskId: { type: 'string', description: '可选的已确认部署任务 ID；与 planVersion 一起提供。' },
        planVersion: { type: 'integer', minimum: 1, description: '已确认部署方案版本；与 taskId 一起提供。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
      presentationMeta: (_args, result) => ({
        modelDeploymentDelivery: result,
        ...(result.deploymentTask && { modelDeploymentRealTask: result.deploymentTask }),
      }),
    },
    timeoutMs: 180_000,
    async execute(args, { agent, signal }) {
      const { action, target, destination, verify = false, files, targets, deliveryId, taskId, planVersion, port } = args
      const sessionId = agent?.session?.id
      if (!sessionId) throw new Error('请在 DSH 会话中发起脚本上传。')
      if (action === 'status') {
        const entry = deliveries.get(deliveryId)
        if (!entry || entry.sessionId !== sessionId) throw new Error('当前会话找不到该上传记录。')
        return structuredClone(entry.record)
      }
      if (action !== 'upload' && action !== 'batch_upload') throw new Error('请使用 upload 或 batch_upload 发起上传。')
      const batch = action === 'batch_upload'
      if (typeof verify !== 'boolean') throw new Error('verify 必须为布尔值。')
      if (batch ? target !== undefined || destination !== undefined || files !== undefined || port !== undefined : targets !== undefined) {
        throw new Error('upload 使用 target、port、destination、files；batch_upload 仅使用 targets 指定分发清单。')
      }
      if (batch && (!Array.isArray(targets) || !targets.length || targets.length > 16)) throw new Error('请提供 1–16 组批量上传目标。')
      let groups = batch ? Array.from(targets, bindTarget) : [bindTarget({ target, destination, files, port })]
      if (groups.reduce((count, group) => count + group.scripts.length, 0) > 32) throw new Error('一次最多分发 32 个文件项。')
      if (new Set(groups.map((group) => groupKey(group.target, group.directory, group.port))).size !== groups.length) {
        throw new Error('批量上传不能重复指定相同的目标和目录。')
      }
      const binding = taskBinding(deploymentTasks, sessionId, taskId, planVersion)
      signal?.throwIfAborted()
      if (binding) groups = await binding.assert(groups, signal)
      signal?.throwIfAborted()

      const record = {
        mode: 'real', deliveryId: randomUUID(),
        ...(binding && { taskId, planVersion }),
        ...(batch
          ? { action, status: 'pending', targets: groups.map((group) => ({
            target: group.target, ...(group.port !== undefined && { port: group.port }), destination: group.directory, status: 'pending', files: fileMetadata(group),
          })) }
          : { target, ...(groups[0].port !== undefined && { port: groups[0].port }), destination: groups[0].directory, files: fileMetadata(groups[0]) }),
      }
      const remember = () => deliveries.set(record.deliveryId, { sessionId, record })
      const updateRecord = (result) => {
        Object.assign(record, result)
        remember()
      }
      const finish = (result) => {
        updateRecord(result)
        return structuredClone(record)
      }
      const completeTransfer = async (result) => {
        updateRecord(result)
        if (binding && typeof deploymentTasks.recordDelivery === 'function') {
          const tracked = structuredClone(record)
          const entries = batch ? tracked.targets : [tracked]
          for (const [i, entry] of entries.entries()) {
            // The task service locks the submitted bytes; local digests are not readback evidence.
            if (entry.status === 'uploaded') {
              entry.files = groups[i].scripts.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 }))
            }
          }
          try {
            const deploymentTask = await deploymentTasks.recordDelivery(sessionId, tracked, signal)
            if (deploymentTask) return finish({ deploymentTask })
          } catch (error) {
            return finish({ trackingError: errorMessage(error) })
          }
        }
        return structuredClone(record)
      }
      if (!batch) {
        return completeTransfer(await transfer(upload, groups[0], verify, signal, { requireReceipt: Boolean(binding) }))
      }

      record.status = 'uploading'
      remember()
      // Resolve all endpoints locally after plan authorization, before opening any upload.
      const resolved = await Promise.all(groups.map(async (group, index) => {
        try {
          return { index, endpoint: await batchEndpoint(resolveTarget, group) }
        } catch (error) {
          if (!signal?.aborted) Object.assign(record.targets[index], { status: 'failed', error: errorMessage(error) })
          return null
        }
      }))
      await runBatch(resolved.filter(Boolean), signal, async (index) => {
        const entry = record.targets[index]
        entry.status = 'uploading'
        Object.assign(entry, await transfer(upload, groups[index], verify, signal, { requireReceipt: true, batch: true }))
      })

      let skipped = false
      for (const entry of record.targets) {
        if (entry.status !== 'pending') continue
        entry.status = 'skipped'
        skipped = true
      }
      const completed = record.targets.filter(({ status }) => status === 'uploaded' || status === 'verified').length
      const cancelled = skipped || record.targets.some(({ status }) => status === 'cancelled')
      const status = completed === groups.length ? (verify ? 'verified' : 'uploaded')
        : completed > 0 ? 'partial' : cancelled ? 'cancelled' : 'failed'
      const result = { status, ...(cancelled && {
        error: `分发已中止。${skipped ? '未开始的目标已跳过。' : ''}请核对逐目标回执和远端文件后再处理。`,
      }) }
      // Cancellation can race with an in-flight receipt. Preserve it locally,
      // but do not submit task evidence under an aborted request.
      if (signal?.aborted) return finish({ ...result, ...(binding && completed && {
        trackingError: '请求已中止，未同步已确认的分发回执。请按当前方案核对逐目标回执和远端文件。',
      }) })
      return completeTransfer(result)
    },
  })
}
