import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const toolName = 'ascend_script_delivery'
const targetPattern = /^(?:[\w][\w.-]*@)?[a-z\d][a-z\d_.-]*$/i
const filePattern = /^[a-z\d][a-z\d_.-]*\.sh$/i
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

async function withTempDirectory(use) {
  const cwd = await mkdtemp(join(tmpdir(), 'ascend-script-delivery-'))
  try {
    return await use(cwd)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

async function validateScripts(files, signal) {
  await withTempDirectory(async (cwd) => {
    for (const { name, body } of files) {
      await writeFile(join(cwd, name), body, { mode: 0o600 })
      try {
        await run('bash', ['--noprofile', '--norc', '-n', name], {
          cwd, signal, timeout: 10_000, env: { ...process.env, BASH_ENV: '' },
        })
      } catch (error) {
        signal?.throwIfAborted()
        if (error.code === 'ENOENT') throw new Error('DSH 运行环境中需要 Bash 做语法检查。')
        throw new Error(`脚本 ${name} 语法检查失败。${error.stderr?.trim().slice(0, 1000) ?? ''}`)
      }
    }
  })
}

function remotePath(stdout, directory) {
  const prefix = 'Remote working directory: '
  return stdout.split(/\r?\n/).findLast((line) => line.startsWith(prefix))?.slice(prefix.length) ?? directory
}

async function uploadAndVerify(record, files, signal) {
  return withTempDirectory(async (cwd) => {
    await mkdir(join(cwd, 'verified'))
    const batch = [`mkdir ${record.directory}`, `cd ${record.directory}`, 'pwd']
    for (const { name, body } of files) {
      await writeFile(join(cwd, name), body, { mode: 0o600 })
      batch.push(`put ${name}`, `get ${name} verified/${name}`)
    }
    await writeFile(join(cwd, 'delivery.batch'), batch.join('\n') + '\n', { mode: 0o600 })

    const { stdout } = await run('sftp', [
      '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oConnectTimeout=10',
      '-oForwardAgent=no', '-oClearAllForwardings=yes', '-b', 'delivery.batch', '--', record.target,
    ], { cwd, signal, timeout: 45_000, env: { ...process.env, LC_ALL: 'C' } })
    const destination = remotePath(stdout, record.directory)
    for (const file of record.files) {
      const remote = await readFile(join(cwd, 'verified', file.name))
      if (sha256(remote) !== file.sha256) throw new Error(`回读校验失败。${destination}/${file.name} 的 SHA-256 不一致。`)
    }
    return { ...record, status: 'verified', destination, verifiedAt: new Date().toISOString() }
  })
}

export function registerScriptDeliveryTool(ctx) {
  const deliveries = new Map()
  return ctx.tools.register({
    name: toolName,
    description: '普通 Linux 服务器的真实脚本交付验收。prepare 本地检查并固定待交付的 Bash 脚本；transfer 经 DSH 确认后通过 SFTP 上传并回读校验；status 查看交付结果。交付范围仅包含文件。',
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['prepare', 'transfer', 'status'] },
        target: { type: 'string', description: 'prepare 使用的已配置 SSH 别名或 user@host。' },
        deliveryId: { type: 'string', description: 'transfer 或 status 使用的交付 ID。' },
        files: {
          type: 'array', minItems: 1, items: {
            type: 'object', required: ['name', 'body'], additionalProperties: false,
            properties: { name: { type: 'string' }, body: { type: 'string', minLength: 1 } },
          },
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
      presentationMeta: (_args, result) => ({ modelDeploymentDelivery: result }),
    },
    timeoutMs: 180_000,
    async execute({ action, target, files, deliveryId }, exec) {
      const { agent, signal, callId } = exec
      const sessionId = agent?.session.id
      if (!sessionId) throw new Error('请在 DSH 会话中发起脚本交付验收。')
      if (action === 'prepare') {
        if (!targetPattern.test(target ?? '')) throw new Error('请提供已配置的 SSH 别名或 user@host。')
        if (!files?.length || files.some(({ name, body }) => !filePattern.test(name) || !body.trim())
          || new Set(files.map(({ name }) => name.toLowerCase())).size !== files.length) {
          throw new Error('请提供文件名唯一且内容非空的 .sh 脚本。文件名仅用字母、数字、点、下划线或中划线。')
        }
        const scripts = files.map(({ name, body }) => ({ name, body: body.replace(/\r\n/g, '\n') }))
        await validateScripts(scripts, signal)
        const id = randomUUID()
        const directory = `dsh-script-delivery-${id}`
        const record = {
          mode: 'real', status: 'awaiting-transfer', deliveryId: id, target, directory, destination: directory,
          files: scripts.map(({ name, body }) => ({ name, bytes: Buffer.byteLength(body), sha256: sha256(body) })),
        }
        deliveries.set(id, { sessionId, scripts, record, busy: false })
        return record
      }

      const entry = deliveries.get(deliveryId)
      if (!entry || entry.sessionId !== sessionId) throw new Error('当前会话找不到该交付任务。请重新准备脚本。')
      if (action === 'status' || entry.record.status !== 'awaiting-transfer') return entry.record
      if (entry.busy) throw new Error('该任务正在确认或分发。')

      entry.busy = true
      try {
        const approval = await ctx.approval.request({
          agent, callId, signal, toolName,
          reason: `通过 SFTP 上传 ${entry.record.files.map(({ name }) => name).join('、')} 到 ${entry.record.target} 的 SFTP 起始目录下 ${entry.record.directory}，并回读校验。`,
        })
        if (approval !== 'allowed-once') {
          entry.record = { ...entry.record, approval }
          return entry.record
        }
        const { approval: _previousApproval, ...approvedRecord } = entry.record
        signal?.throwIfAborted()
        try {
          entry.record = await uploadAndVerify(approvedRecord, entry.scripts, signal)
        } catch (error) {
          const detail = error.code === 'ENOENT' ? 'DSH 运行环境中需要 OpenSSH SFTP 客户端。'
            : error.stderr?.trim().slice(-1500) || error.message
          entry.record = { ...approvedRecord, status: 'failed', error: detail }
        }
        return entry.record
      } finally {
        entry.busy = false
      }
    },
  })
}
