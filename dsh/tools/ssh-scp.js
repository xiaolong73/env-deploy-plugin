import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { approvedPort } from '../domain/deployment-plan.js'
import { validateSshPort, validateTarget } from '../domain/ssh-target.js'
import { localUploadName, uploadDirectory, uploadFileName } from '../domain/upload-path.js'
import { inspectLocalUpload } from '../infrastructure/ssh/local-upload-source.js'

const toolName = 'ssh_scp'
const batchConcurrency = 3
const localHashLimit = 256n * 1024n * 1024n
const reuseGroupTimeoutMs = 120_000
const maxFiles = 32
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const errorMessage = (error) => error?.message ?? String(error)

const targetParameter = {
  type: 'string',
  description: '请填 list_ascend_ssh_connections 返回的 target（形如 ssh-<32 位十六进制>），或 ssh-trust.json / DSH_DEPLOY_SSH_TRUST 里登记的别名。'
    + '直接填 IP 或主机名时，只有该地址已接入工作台、或在 ssh-trust 中登记过才能取到凭据，否则会报「没有可用凭据」。'
    + '绑定部署任务时，这里解析到的机器必须与方案 distribution 登记的同一台一致（按主机名:端口比较，写法不同也可）；多目标时用 targets。',
}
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

/** 目标解析到的主机身份：同一台机器无论写成别名还是 IP，都应得到同一个身份。 */
async function machineIdentity(resolveTarget, target, port) {
  if (typeof resolveTarget !== 'function' || typeof target !== 'string') return undefined
  try {
    const endpoint = await resolveTarget(target, { port })
    return endpoint?.hostname ? `${normalizeHostname(endpoint.hostname)}\0${endpoint.port}` : undefined
  } catch {
    return undefined
  }
}

function taskBinding(deploymentTasks, owner, taskId, planVersion, resolveTarget) {
  if (taskId === undefined && planVersion === undefined) return null
  if (typeof taskId !== 'string' || !taskId.trim() || !Number.isSafeInteger(planVersion) || planVersion < 1) {
    throw new Error('任务关联需要同时提供 taskId 和正整数 planVersion。')
  }
  if (typeof deploymentTasks?.assertRunning !== 'function') throw new Error('当前未启用部署任务授权。')
  async function summary(signal) {
    signal?.throwIfAborted()
    const result = await deploymentTasks.assertRunning(owner, taskId, planVersion, signal)
    signal?.throwIfAborted()
    if (result?.id !== taskId || result.planVersion !== planVersion || !Array.isArray(result.plan?.distribution)) {
      throw new Error('已确认的任务版本没有可用的分发授权。')
    }
    return result
  }
  return {
    summary,
    async assert(groups, signal) {
      const { plan: { distribution, nodes: currentNodes } } = await summary(signal)
      const nodes = new Map((currentNodes ?? []).map((node) => [node.target, node]))
      const authorized = await Promise.all(distribution.map(async (entry) => ({ entry, identity: await machineIdentity(resolveTarget, entry?.target) })))
      return Promise.all(groups.map(async (group) => {
        const { target, directory, files } = group
        const identity = await machineIdentity(resolveTarget, target, group.port)
        const match = authorized.find(({ entry, identity: expected }) => entry?.destination === directory
          && Array.isArray(entry.files) && files.every(({ name, sha256: digest }) =>
            entry.files.some((file) => file?.name === name && file.sha256 === digest))
          && (entry.target === target || (identity !== undefined && identity === expected)))
        if (!match) {
          const known = distribution.filter((entry) => entry?.destination === directory).map((entry) => entry.target)
          throw new Error(`${target}:${directory} 的目标目录、文件名或 SHA-256 与已确认的分发授权不一致。`
            + `方案在该目录登记的是 ${known.length ? known.join('、') : '（没有登记该目录）'}，本次目标是 ${target}。`)
        }
        const node = nodes.get(match.entry.target) ?? nodes.get(target)
        const approved = approvedPort(node, group.port)
        return { ...group, trackedTarget: match.entry.target, ...(approved !== undefined && { port: approved }) }
      }))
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
/** 回执使用方案登记的目标，避免同一台机器换一种写法就丢失分发进度。 */
const trackedTarget = (group) => group.trackedTarget ?? group.target

function recordFor(action, deliveryId, binding, groups) {
  const single = new Set(groups.map(({ target }) => target)).size === 1
  if (single) {
    const directories = new Set(groups.map(({ directory }) => directory))
    return {
      mode: 'real', action, deliveryId,
      ...(binding && binding.args),
      target: trackedTarget(groups[0]),
      ...(groups[0].trackedTarget && groups[0].trackedTarget !== groups[0].target && { requestedTarget: groups[0].target }),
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
      target: trackedTarget(group), ...(group.port !== undefined && { port: group.port }), destination: group.directory,
      status: 'pending', files: group.files.map(({ name, bytes }) => ({ name, bytes })),
    })),
  }
}

async function reuseDistribution({ args, sessionId, signal, deploymentTasks, inspectRemoteFiles, resolveTarget, transfers }) {
  if (Object.keys(args).some((key) => !['action', 'taskId', 'planVersion'].includes(key))) {
    throw new Error('reuse 只接受 taskId 和 planVersion，目标、端口、路径和 SHA-256 均来自任务分发清单。')
  }
  const { taskId, planVersion } = args
  const binding = taskBinding(deploymentTasks, sessionId, taskId, planVersion, resolveTarget)
  if (!binding) throw new Error('reuse 需要同时提供 taskId 和 planVersion。')
  signal?.throwIfAborted()
  const current = await deploymentTasks.record(sessionId, { action: 'status', taskId }, signal)
  signal?.throwIfAborted()
  if (current?.id !== taskId || current.planVersion !== planVersion || !Array.isArray(current.plan?.distribution)
    || !['planning', 'awaiting-approval', 'running'].includes(current.status)) {
    throw new Error('仅可核验待执行或正在执行的当前部署方案版本。')
  }
  const { sourceTaskId, plan } = current.status === 'running' ? await binding.summary(signal) : current
  if (typeof sourceTaskId !== 'string' || !sourceTaskId || sourceTaskId === taskId) throw new Error('仅有来源任务的重新部署可以执行 reuse。')
  if (!plan.distribution.length) throw new Error('当前方案无需分发，不需要执行 reuse。')
  if (typeof inspectRemoteFiles !== 'function' || typeof deploymentTasks.recordDelivery !== 'function') {
    throw new Error('当前未启用远端文件只读核验或部署分发记录。')
  }
  const nodes = new Map(plan.nodes.map((node) => [node.target, node]))
  const rows = plan.distribution.map(({ target, destination, files }) => {
    const node = nodes.get(target)
    validateTarget(target)
    if (!node || uploadDirectory(destination) !== destination || files.some(({ name, sha256: digest }) =>
      !uploadFileName.test(name) || !/^[a-f0-9]{64}$/.test(digest))) throw new Error('已保存的分发清单无效。')
    const port = approvedPort(node)
    if (port !== undefined) validateSshPort(port)
    return { target, ...(port !== undefined && { port }), destination, status: 'pending', files: files.map(({ name, sha256 }) => ({ name, sha256, status: 'pending' })) }
  })
  const record = { mode: 'real', action: 'reuse', deliveryId: randomUUID(), taskId, planVersion, status: 'checking', recorded: false, targets: rows }
  transfers.set(record.deliveryId, { sessionId, record })
  const setStatus = (row, status) => row.files.forEach((file) => { if (file.status === 'pending') file.status = status })

  const resolved = await Promise.all(rows.map(async (row, index) => {
    try {
      return { index, endpoint: await batchEndpoint(resolveTarget, row) }
    } catch {
      if (!signal?.aborted) setStatus(row, 'unreadable')
      return null
    }
  }))
  await runBatch(resolved.filter(Boolean), signal, async (index) => {
    const row = rows[index]
    try {
      const deadline = AbortSignal.timeout(reuseGroupTimeoutMs)
      const readSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
      const reads = await inspectRemoteFiles(row.target, { directory: row.destination, files: row.files.map(({ name }) => ({ name })) },
        { port: row.port, signal: readSignal })
      for (const file of row.files) {
        const outcomes = reads.filter(({ name }) => name === file.name)
        const outcome = outcomes.length === 1 ? outcomes[0] : undefined
        if (!outcome) file.status = signal?.aborted ? 'skipped' : 'unreadable'
        else if (outcome.status === 'missing') file.status = 'missing'
        else if (outcome.status || !/^[a-f0-9]{64}$/.test(outcome.sha256)) file.status = 'unreadable'
        else file.status = outcome.sha256 === file.sha256 ? 'reused' : 'mismatch'
      }
    } catch {
      setStatus(row, signal?.aborted ? 'skipped' : 'unreadable')
    }
  })
  for (const row of rows) {
    setStatus(row, 'skipped')
    const matched = row.files.filter(({ status }) => status === 'reused').length
    row.status = matched === row.files.length ? 'reused' : matched ? 'partial'
      : row.files.every(({ status }) => status === 'skipped') ? 'skipped' : 'failed'
  }
  record.status = signal?.aborted ? 'cancelled' : rows.every(({ status }) => status === 'reused') ? 'reused'
    : rows.some(({ status }) => status === 'reused' || status === 'partial') ? 'partial' : 'failed'
  if (signal?.aborted) {
    record.trackingError = '核验已中止，未同步分发证据；请重试只读核验。'
  } else if (current.status === 'running') {
    try {
      const { recorded: _recorded, ...receipt } = record
      const deploymentTask = await deploymentTasks.recordDelivery(sessionId, structuredClone(receipt), signal)
      if (deploymentTask) Object.assign(record, { recorded: true, deploymentTask })
    } catch (error) {
      record.trackingError = errorMessage(error)
    }
  }
  return structuredClone(record)
}

export function registerSshScpTool(ctx, { upload, download, inspectRemoteFiles, resolveTarget }, deploymentTasks) {
  const transfers = new Map()
  return ctx.tools.register({
    name: toolName,
    description: 'scp 文件传输及复部署只读核验：push 推到远端，pull 拉回本地，reuse 回读当前复部署清单中的远端文件。push 可选绑定任务记录分发进度；reuse 只接受 taskId 和 planVersion，任务运行前只预检，运行后将匹配项计入分发。',
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['push', 'pull', 'reuse', 'status'] },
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
        taskId: {
          type: 'string',
          description: '可选，与 planVersion 成对提供。提供后进入严格授权：本次 push 的每台目标、目录、文件名和 SHA-256 必须与方案 distribution 完全一致，'
            + '否则报「与已确认的分发授权不一致」；同时上传回执会记入方案的分发进度（脚本页可见）。'
            + '不提供时只做文件传输，不计入分发进度，随后 record_ascend_deployment_task 的 prepare/start 会因「请先完成当前方案的全部脚本分发」阻塞。'
            + '任务已 start 后，方案只能重新绑定分发目标；如需改目录、文件名或 SHA-256，请新建任务。',
        },
        planVersion: { type: 'integer', minimum: 1, description: '可选：已确认的方案版本，必须与 taskId 一起提供；版本不符会拒绝传输，请先读任务状态确认当前 planVersion。' },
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
      if (action === 'reuse') return reuseDistribution({ args, sessionId, signal, deploymentTasks, inspectRemoteFiles, resolveTarget, transfers })
      if (action !== 'push' && action !== 'pull') throw new Error('请使用 push、pull、reuse 或 status。')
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
      const binding = taskBinding(deploymentTasks, sessionId, taskId, planVersion, resolveTarget)
      if (binding) {
        groups = await binding.assert(groups, signal)
        binding.args = { taskId, planVersion }
      }
      signal?.throwIfAborted()
      const multiTarget = new Set(groups.map(({ target: name }) => name)).size > 1
      const record = recordFor(action, randomUUID(), binding, groups)
      const remember = () => transfers.set(record.deliveryId, { sessionId, record })
      remember()
      const complete = async (payload, receipts) => {
        Object.assign(record, payload)
        remember()
        if (binding && typeof deploymentTasks.recordDelivery === 'function') {
          const tracked = structuredClone(record)
          if (groups.length === 1) {
            if (tracked.status === 'uploaded' || tracked.status === 'verified') tracked.files = digests(groups)
          } else {
            tracked.targets = groups.map((group, index) => ({
              target: trackedTarget(group), ...(group.port !== undefined && { port: group.port }), destination: group.directory,
              status: receipts[index].status, files: digests([group]),
            }))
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
        const succeeded = groups.filter((_, index) => ['uploaded', 'verified'].includes(receipts[index].status))
        return complete({
          status: failed || cancelled ? (succeeded.length ? 'partial' : failed ? 'failed' : 'cancelled') : verify ? 'verified' : 'uploaded',
          ...((failed ?? cancelled)?.error && { error: (failed ?? cancelled).error }),
          ...(verify && { files: digests(succeeded) }),
          ...(groups.length > 1 && (failed || cancelled) && { targets: groups.map((group, index) => ({
            target: group.target, ...(group.port !== undefined && { port: group.port }), destination: group.directory,
            files: metadata([group]), ...receipts[index],
          })) }),
        }, receipts)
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
      return complete(result, record.targets)
    },
  })
}
