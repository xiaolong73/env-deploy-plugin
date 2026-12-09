import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { approvedPort } from '../domain/deployment-plan.js'
import { validateSshPort, validateTarget } from '../domain/ssh-target.js'
import { localUploadName, uploadDirectory, uploadFileName } from '../domain/upload-path.js'
import { inspectLocalUpload } from '../infrastructure/ssh/local-upload-source.js'

const toolName = 'ssh_scp'
const batchConcurrency = 3
const localHashLimit = 256n * 1024n * 1024n
const maxFiles = 32
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const errorMessage = (error) => error?.message ?? String(error)

const targetParameter = { type: 'string', description: '已配置的 SSH 别名或 user@host。多目标时用 targets。' }
const portParameter = { type: 'integer', minimum: 1, maximum: 65535, description: '用户明确指定的 SSH 端口。省略时沿用目标的 SSH 配置。' }
const fileParameter = {
  type: 'object', required: ['to'], additionalProperties: false,
  properties: {
    from: { type: 'string', minLength: 1, description: '源路径。push 是 DSH Host 本地绝对路径；pull 是远端 Linux 绝对路径。push 时与 body 二选一。' },
    body: { type: 'string', minLength: 1, description: 'push 的文件正文（UTF-8 文本），与 from 二选一。' },
    to: { type: 'string', minLength: 1, description: '目标路径。push 是远端绝对路径（以 / 结尾表示目录，此时需要 name）；pull 是本地绝对路径。' },
    name: { type: 'string', description: 'push 到目录时的远端文件名；省略时取源文件名。' },
  },
}
const filesParameter = { type: 'array', minItems: 1, maxItems: maxFiles, description: `本次传输的文件对，最多 ${maxFiles} 个。`, items: fileParameter }

async function localDigest(path) {
  const source = await inspectLocalUpload(path)
  if (source.identity.size > localHashLimit) throw new Error(`${path} 超过 256 MiB，无法计算 SHA-256；请先在 Host 上手工校验。`)
  const hash = createHash('sha256')
  await new Promise((resolve, reject) => {
    createReadStream(source.path).on('data', (chunk) => hash.update(chunk)).on('error', reject).on('end', resolve)
  })
  return { from: source.path, bytes: Number(source.identity.size), sha256: hash.digest('hex') }
}

/** push 的远端落点：以 / 结尾按目录处理，否则按完整文件路径。 */
function remoteDestination(to, name) {
  if (to.endsWith('/')) {
    if (!name) throw new Error(`${to} 是目录，需要提供远端文件名 name。`)
    return { directory: uploadDirectory(to), name }
  }
  const index = to.lastIndexOf('/')
  return { directory: uploadDirectory(to.slice(0, index) || '/'), name: to.slice(index + 1) }
}

function localDestination(to, name) {
  const target = /[\\/]$/.test(to) ? `${to.replace(/[\\/]+$/, '')}/${name}` : to
  if (!/[\\/]/.test(target)) throw new Error(`本地目标需要是绝对路径：${to}`)
  return target
}

async function bindPushFiles(files) {
  if (!Array.isArray(files) || !files.length || files.length > maxFiles) throw new Error(`push 需要 1–${maxFiles} 个文件。`)
  const bound = []
  for (const file of files) {
    const { from, body, to, name } = file ?? {}
    if (typeof to !== 'string' || !to.startsWith('/')) throw new Error('push 的每个文件需要远端 to 绝对路径。')
    if ((from === undefined) === (body === undefined)) throw new Error(`${to}: from 与 body 必须二选一。`)
    let source
    if (from !== undefined) {
      if (typeof from !== 'string' || !from) throw new Error(`${to}: from 需要是非空的本地绝对路径。`)
      source = await localDigest(from)
    } else {
      if (typeof body !== 'string' || !body.trim()) throw new Error(`${to}: 文件正文不能为空。`)
      const normalized = body.replace(/\r\n/g, '\n')
      source = { bytes: Buffer.byteLength(normalized), sha256: sha256(normalized), body: normalized }
    }
    const fallback = name ?? (source.from !== undefined ? localUploadName(source.from) : undefined)
    const destination = remoteDestination(to, fallback)
    if (!uploadFileName.test(destination.name)) throw new Error(`远端文件名无效：${destination.name}`)
    bound.push({ ...source, to: `${destination.directory}/${destination.name}`, directory: destination.directory, name: destination.name })
  }
  return bound
}

async function bindPullFiles(files) {
  if (!Array.isArray(files) || !files.length || files.length > maxFiles) throw new Error(`pull 需要 1–${maxFiles} 个文件。`)
  const bound = []
  for (const file of files) {
    const { from, to } = file ?? {}
    if (typeof from !== 'string' || !from.startsWith('/') || from.endsWith('/') || typeof to !== 'string' || !to) {
      throw new Error('pull 的每个文件需要远端 from 绝对路径与本地 to 路径。')
    }
    const index = from.lastIndexOf('/')
    const name = from.slice(index + 1)
    if (!uploadFileName.test(name)) throw new Error(`远端文件名无效：${name}`)
    bound.push({ from, to: localDestination(to, name), name })
  }
  return bound
}

function pushGroups(endpoints, bound) {
  const groups = []
  for (const { target, port } of endpoints) {
    const directories = new Map()
    for (const file of bound) {
      const bucket = directories.get(file.directory) ?? []
      bucket.push(file)
      directories.set(file.directory, bucket)
    }
    for (const [directory, files] of directories) groups.push({ target, port, directory, files })
  }
  const seen = new Set()
  for (const { target, directory, files } of groups) {
    for (const { name } of files) {
      const key = `${target}\0${directory}\0${name}`.toLowerCase()
      if (seen.has(key)) throw new Error(`${target}:${directory}/${name} 重复指定。`)
      seen.add(key)
    }
  }
  return groups
}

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
        throw new Error('已确认的任务版本没有可用的分发授权。')
      }
      const nodes = new Map((summary.plan.nodes ?? []).map((node) => [node.target, node]))
      return groups.map((group) => {
        const { target, directory, files } = group
        const matches = distribution.some((entry) => entry?.target === target && entry.destination === directory
          && Array.isArray(entry.files) && files.every(({ name, sha256: digest }) =>
            entry.files.some((file) => file?.name === name && file.sha256 === digest)))
        if (!matches) throw new Error(`${target}:${directory} 的目标目录、文件名或 SHA-256 与已确认的分发授权不一致。`)
        const approved = approvedPort(nodes.get(target), group.port)
        return { ...group, ...(approved !== undefined && { port: approved }) }
      })
    },
  }
}

async function pushGroup(upload, { target, port, directory, files }, verify, signal, { requireReceipt, batch, overwrite = true } = {}) {
  try {
    const uploaded = await upload(target, {
      directory, verify, overwrite,
      files: files.map(({ name, from, body }) => (from !== undefined ? { name, path: from } : { name, body })),
    }, { port, signal })
    if (uploaded?.destination !== directory) throw new Error('后端报告的写入路径与提交的目录不一致')
    if (requireReceipt && (!Array.isArray(uploaded.files) || uploaded.files.length !== files.length
      || !files.every(({ name }) => uploaded.files.some((file) => file?.name === name)))) {
      throw new Error('后端没有报告完整的文件写入清单')
    }
    if (!verify) return { status: 'uploaded' }
    const verified = files.map(({ name, bytes, sha256: digest }) => {
      if (uploaded.files?.find((file) => file?.name === name)?.sha256 !== digest) {
        throw new Error(`${name} 的回读 SHA-256 缺失或不一致`)
      }
      return { name, bytes, sha256: digest }
    })
    return { status: 'verified', files: verified }
  } catch (error) {
    const cancelled = batch && signal?.aborted && (error === signal.reason || error?.name === 'AbortError')
    const hint = overwrite === false
      ? '独占创建失败：远端可能已有同名文件。传 overwrite: true 覆盖，或先删除远端文件后重试。'
      : '部分文件可能已写入，请核对目标目录。'
    return { status: cancelled ? 'cancelled' : 'failed', error: `${errorMessage(error)}。${hint}` }
  }
}

const normalizeHostname = (hostname) => hostname.toLowerCase().replace(/\.$/, '')

async function batchEndpoint(resolveTarget, { target, port }) {
  if (!resolveTarget) return ''
  const endpoint = await resolveTarget(target, { port })
  if (!endpoint?.hostname) throw new Error('SSH 服务未返回目标主机名。')
  validateSshPort(endpoint.port)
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

const metadata = (groups) => groups.flatMap(({ files }) => files.map(({ name, bytes }) => ({ name, bytes })))
const digests = (groups) => groups.flatMap(({ files }) => files.map(({ name, bytes, sha256: digest }) => ({ name, bytes, sha256: digest })))

function recordFor(action, deliveryId, binding, groups, endpoints) {
  const single = new Set(groups.map(({ target }) => target)).size === 1
  if (single) {
    const directories = new Set(groups.map(({ directory }) => directory))
    return {
      mode: 'real', action, deliveryId,
      ...(binding && binding.args),
      target: groups[0].target,
      ...(groups[0].port !== undefined && { port: groups[0].port }),
      ...(directories.size === 1 && { destination: groups[0].directory }),
      status: 'pending', files: metadata(groups),
    }
  }
  return {
    mode: 'real', action, deliveryId,
    ...(binding && binding.args),
    status: 'pending',
    targets: groups.map((group) => ({
      target: group.target, ...(group.port !== undefined && { port: group.port }), destination: group.directory,
      status: 'pending', files: group.files.map(({ name, bytes }) => ({ name, bytes })),
    })),
  }
}

export function registerSshScpTool(ctx, { upload, download, resolveTarget }, deploymentTasks) {
  const transfers = new Map()
  return ctx.tools.register({
    name: toolName,
    description: 'scp 语义的文件传输：把 DSH Host 本地文件或正文推到远端（push），或把远端文件拉回本地（pull）；单次最多 32 个文件，多机用 targets。目录按需创建，push 默认原子覆盖同名文件。传 taskId 与 planVersion 时按已确认方案校验并记录分发进度。',
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['push', 'pull', 'status'] },
        files: filesParameter,
        target: targetParameter,
        port: portParameter,
        targets: {
          type: 'array', minItems: 1, maxItems: 16, description: 'push 多目标：同一批文件写到每台机器的相同远端路径，逐目标返回回执。',
          items: { type: 'object', required: ['target'], additionalProperties: false, properties: { target: targetParameter, port: portParameter } },
        },
        overwrite: { type: 'boolean', description: '默认 true：原子替换同名文件。false 时遇到已存在文件即失败。' },
        verify: { type: 'boolean', description: 'push 后按远端回读的 SHA-256 校验，默认不回读。' },
        deliveryId: { type: 'string', description: 'status 查询使用的传输 ID。' },
        taskId: { type: 'string', description: '可选：已确认的部署任务 ID，与 planVersion 一起提供。' },
        planVersion: { type: 'integer', minimum: 1, description: '可选：已确认的部署方案版本；与 taskId 一起提供。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
      presentationMeta: (_args, result) => ({ modelDeploymentDelivery: result }),
    },
    timeoutMs: 1_800_000,
    async execute(args, { agent, signal }) {
      const { action, target, port, targets, files, verify = false, overwrite = true, deliveryId, taskId, planVersion } = args
      const sessionId = agent?.session?.id
      if (!sessionId) throw new Error('请在 DSH 会话中发起文件传输。')
      if (action === 'status') {
        const entry = transfers.get(deliveryId)
        if (!entry || entry.sessionId !== sessionId) throw new Error('当前会话找不到该传输记录。')
        return structuredClone(entry.record)
      }
      if (action !== 'push' && action !== 'pull') throw new Error('请使用 push、pull 或 status。')
      if (typeof verify !== 'boolean') throw new Error('verify 必须为布尔值。')
      if (typeof overwrite !== 'boolean') throw new Error('overwrite 必须为布尔值。')
      if (target !== undefined && targets !== undefined) throw new Error('target 与 targets 只能二选一。')
      if (target === undefined && targets === undefined) throw new Error('请提供 target 或 targets。')
      const endpoints = targets === undefined ? [{ target, port }] : targets
      if (!Array.isArray(endpoints) || !endpoints.length || endpoints.length > 16) throw new Error('请提供 1–16 台目标。')
      endpoints.forEach((entry) => {
        validateTarget(entry?.target)
        if (entry?.port !== undefined) validateSshPort(entry.port)
      })
      if (new Set(endpoints.map(({ target: name, port: sshPort }) => `${name}\0${sshPort ?? ''}`)).size !== endpoints.length) {
        throw new Error('不能重复指定同一台目标。')
      }
      if (action === 'pull') {
        if (endpoints.length > 1) throw new Error('pull 只支持单个目标。')
        if (taskId !== undefined || planVersion !== undefined) throw new Error('pull 不参与部署任务分发记录。')
        const bound = await bindPullFiles(files)
        const record = { mode: 'real', action, deliveryId: randomUUID(), target: endpoints[0].target, status: 'pending',
          files: bound.map(({ from, to }) => ({ from, to })) }
        transfers.set(record.deliveryId, { sessionId, record })
        try {
          const pulled = await download(endpoints[0].target, { files: bound.map(({ from, to }) => ({ from, to })), overwrite },
            { port: endpoints[0].port, signal })
          Object.assign(record, { status: 'downloaded', files: pulled.files })
          return structuredClone(record)
        } finally {
          if (record.status === 'pending') Object.assign(record, { status: 'failed', error: '传输未完成，请核对本地目标路径。' })
          transfers.set(record.deliveryId, { sessionId, record })
        }
      }

      let groups = pushGroups(endpoints, await bindPushFiles(files))
      const binding = taskBinding(deploymentTasks, sessionId, taskId, planVersion)
      if (binding) {
        groups = await binding.assert(groups, signal)
        binding.args = { taskId, planVersion }
      }
      signal?.throwIfAborted()
      const multiTarget = new Set(groups.map(({ target: name }) => name)).size > 1
      const record = recordFor(action, randomUUID(), binding, groups, endpoints)
      const remember = () => transfers.set(record.deliveryId, { sessionId, record })
      remember()
      const complete = async (payload) => {
        Object.assign(record, payload)
        remember()
        if (binding && typeof deploymentTasks.recordDelivery === 'function') {
          const tracked = structuredClone(record)
          const entries = multiTarget ? tracked.targets : [tracked]
          for (const entry of entries) {
            if (entry.status === 'uploaded' || entry.status === 'verified') entry.files = digests(groups)
          }
          try {
            const deploymentTask = await deploymentTasks.recordDelivery(sessionId, tracked, signal)
            if (deploymentTask) return { ...structuredClone(record), deploymentTask }
          } catch (error) {
            return { ...structuredClone(record), trackingError: errorMessage(error) }
          }
        }
        return structuredClone(record)
      }

      if (!multiTarget) {
        const receipts = []
        for (const group of groups) {
          signal?.throwIfAborted()
          receipts.push(await pushGroup(upload, group, verify, signal, { requireReceipt: Boolean(binding), overwrite }))
        }
        const failed = receipts.find(({ status }) => status === 'failed')
        const cancelled = receipts.find(({ status }) => status === 'cancelled')
        const verified = verify ? digests(groups) : undefined
        return complete({
          status: failed ? 'failed' : cancelled ? 'cancelled' : verify ? 'verified' : 'uploaded',
          ...((failed ?? cancelled)?.error && { error: (failed ?? cancelled).error }),
          ...(verified && { files: verified }),
        })
      }

      record.status = 'uploading'
      remember()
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
        Object.assign(entry, await pushGroup(upload, groups[index], verify, signal, { requireReceipt: true, batch: true, overwrite }))
      })
      let skipped = false
      for (const entry of record.targets) {
        if (entry.status !== 'pending') continue
        entry.status = 'skipped'
        skipped = true
      }
      const completed = record.targets.filter(({ status }) => status === 'uploaded' || status === 'verified').length
      const cancelled = skipped || record.targets.some(({ status }) => status === 'cancelled')
      const status = completed === record.targets.length ? (verify ? 'verified' : 'uploaded')
        : completed > 0 ? 'partial' : cancelled ? 'cancelled' : 'failed'
      const incomplete = completed !== record.targets.length
      const result = { status, ...(incomplete && {
        error: `${signal?.aborted ? '传输已中止。' : '传输未全部完成。'}${skipped ? '未开始的目标已跳过。' : ''}请核对逐目标回执和远端文件后再处理。`,
      }) }
      if (signal?.aborted) {
        Object.assign(record, result)
        remember()
        return { ...structuredClone(record), ...(binding && completed && {
          trackingError: '请求已中止，未同步已确认的分发回执。请按当前方案核对逐目标回执和远端文件。',
        }) }
      }
      return complete(result)
    },
  })
}
