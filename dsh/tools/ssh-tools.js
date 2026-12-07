import { randomUUID } from 'node:crypto'
import { readOnlySshInspection } from '../domain/ssh-inspection.js'
import { remoteUploadFile } from '../domain/upload-path.js'
import { registeredSshEndpoint, safeSshOutput } from '../service/ssh-operations.js'

const hostId = { type: 'string', minLength: 1, maxLength: 253, description: 'list_ascend_ssh_connections 或 connect_ascend_ssh 返回的 target。' }
const id = { type: 'string', minLength: 1, maxLength: 253 }
const context = {
  deploymentId: { ...id, description: '可选的部署关联标识，仅用于说明本次操作的上下文。' },
  instanceId: { ...id, description: '可选的实例关联标识，仅用于说明本次操作的上下文。' },
}
const resultFields = {
  executionId: { type: 'string' },
  success: { type: 'boolean' },
}
const errorField = { error: { type: 'string' } }
const textField = { type: 'string' }
const render = (_args, result) => [{ type: 'text', text: JSON.stringify(result) }]
const commandBytes = 16 * 1024
const defaultExecTimeoutMs = 25_000
const maxExecTimeoutMs = 120_000
const uploadTimeoutMs = 9 * 60_000

function approvalContext({ deploymentId, instanceId }) {
  const fields = []
  for (const [value, label] of [[deploymentId, '部署'], [instanceId, '实例']]) {
    if (value === undefined) continue
    if (typeof value !== 'string' || !value.trim() || value.length > id.maxLength || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new Error(`${label}关联标识无效。`)
    }
    fields.push(`${label} ${value}`)
  }
  return fields.length ? `关联${fields.join('，')}。` : ''
}

function errorMessage(error) {
  if (error?.name === 'TimeoutError') return 'SSH 操作超时，请先核对远端状态。'
  if (error?.name === 'AbortError') return 'SSH 操作已取消，请先核对远端状态。'
  return safeSshOutput(error instanceof Error ? error.message : String(error)).slice(0, 2000)
}

function withDeadline(signal, ms) {
  const deadline = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, deadline]) : deadline
}

async function operationEndpoint(ssh, args, { agent, signal }) {
  if (!agent?.session?.id) throw new Error('请在 DSH 对话中使用 SSH 工具。')
  signal?.throwIfAborted()
  const correlation = approvalContext(args)
  const endpoint = await registeredSshEndpoint(ssh, args.hostId)
  signal?.throwIfAborted()
  return { ...endpoint, correlation }
}

async function approveOperation(ctx, ssh, toolName, args, caller, reason, preflight) {
  const { agent, callId, signal } = caller
  const { target, hostname, username, port, correlation } = await operationEndpoint(ssh, args, caller)
  const prepared = await preflight?.()
  signal?.throwIfAborted()
  const answer = await ctx.approval.request({ agent, callId, signal, toolName,
    reason: `${reason(`${username}@${hostname}:${port}`, prepared)}${correlation}` })
  if (answer !== 'allowed-once') throw new Error('SSH 操作未获批准。')
  signal?.throwIfAborted()
  const current = await registeredSshEndpoint(ssh, target)
  if (hostname !== current.hostname || username !== current.username || port !== current.port) {
    throw new Error('SSH 目标在审批期间发生变化，请重新提交。')
  }
  signal?.throwIfAborted()
  return { target, port, prepared }
}

export function registerSshExecTool(ctx, ssh) {
  const name = 'ssh_exec'
  return ctx.tools.register({
    name,
    description: '在已登记的 SSH 机器上执行短时、非交互命令。填写 stage: inspect 时，受支持的只读机器状态查询直接执行，其他命令走 DSH 审批。连接由插件管理。',
    parameters: {
      type: 'object', required: ['hostId', 'command'], additionalProperties: false,
      properties: {
        hostId,
        command: { type: 'string', minLength: 1, maxLength: commandBytes, description: '免审批探测可用 hostname、npu-smi info、ip -4 route get、free -h、df -hP、ss -ltn 等标准查询，或用 && 连接多个受支持的查询。' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: maxExecTimeoutMs, description: '连接和执行的超时毫秒数，默认 25000。' },
        stage: { type: 'string', enum: ['inspect'], description: '用于机器探测时填写 inspect，将探测活动同步到工作台。' },
        ...context,
      },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        required: ['executionId', 'success', 'stdout', 'stderr', 'exitCode', 'truncated'],
        properties: {
          ...resultFields,
          stdout: textField,
          stderr: textField,
          // DSH accepts oneOf for nullable fields in tool output schemas.
          exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
          truncated: { type: 'boolean' },
          ...errorField,
        },
      },
      render,
      presentationMeta: ({ hostId, stage }, { exitCode }) => stage === 'inspect'
        ? { modelDeploymentSshInspection: { target: hostId, exitCode } } : {},
    },
    timeoutMs: 180_000,
    async execute(args, caller) {
      const executionId = randomUUID()
      const { command, stage, timeoutMs = defaultExecTimeoutMs } = args
      try {
        if (stage !== undefined && stage !== 'inspect') throw new Error('仅支持 inspect 探测阶段。')
        if (typeof command !== 'string' || !command.trim() || command.includes('\0')
          || Buffer.byteLength(command) > commandBytes) throw new Error('请提供非空的 Shell 命令，长度不超过 16 KiB。')
        if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > maxExecTimeoutMs) {
          throw new Error('SSH 命令超时须为 1000–120000 毫秒。')
        }
        const inspection = stage === 'inspect' ? readOnlySshInspection(command) : null
        const { target, port } = inspection
          ? await operationEndpoint(ssh, args, caller)
          : await approveOperation(ctx, ssh, name, args, caller, (endpoint) =>
            `在 ${endpoint} 执行非交互命令 ${JSON.stringify(safeSshOutput(command))}。超时 ${timeoutMs} 毫秒。`)
        const { stdout, stderr, exitCode, truncated } = await ssh.runDetailed(target, inspection ?? command, {
          port, timeout: timeoutMs, signal: withDeadline(caller.signal, timeoutMs),
        })
        return { executionId, success: exitCode === 0, stdout: safeSshOutput(stdout), stderr: safeSshOutput(stderr), exitCode, truncated,
          ...(exitCode === null && { error: 'SSH 命令未返回退出码，请先核对远端状态。' }) }
      } catch (error) {
        return { executionId, success: false, stdout: '', stderr: '', exitCode: null, truncated: false, error: errorMessage(error) }
      }
    },
  })
}

export function registerSshUploadTool(ctx, ssh, inspectLocalUpload) {
  const name = 'ssh_upload'
  return ctx.tools.register({
    name,
    description: '经一次 DSH 审批，通过 SFTP 将 DSH Host 上的一个本地文件上传到已登记机器的指定文件路径。缺失目录按需创建，同名文件保留。',
    parameters: {
      type: 'object', required: ['hostId', 'localPath', 'remotePath'], additionalProperties: false,
      properties: {
        hostId,
        localPath: { type: 'string', minLength: 1, maxLength: 4096, description: 'DSH Host 上本地文件的绝对路径。' },
        remotePath: { type: 'string', minLength: 1, maxLength: 1024, description: '远端 Linux 绝对路径，包含目标文件名。' },
        ...context,
      },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        required: ['executionId', 'success', 'remotePath', 'bytesTransferred'],
        properties: { ...resultFields, remotePath: textField, bytesTransferred: { type: 'integer', description: 'SFTP 已确认写入的字节数。' }, ...errorField },
      },
      render,
    },
    timeoutMs: 600_000,
    async execute(args, caller) {
      const executionId = randomUUID()
      const { localPath, remotePath } = args
      try {
        remoteUploadFile(remotePath)
        const { target, port, prepared: source } = await approveOperation(ctx, ssh, name, args, caller, (endpoint, file) =>
          `上传本地文件 ${JSON.stringify(file.path)}（${file.identity.size} 字节）到 ${endpoint} 的 ${JSON.stringify(remotePath)}。按需创建目录，同名文件保留。`,
        () => inspectLocalUpload(localPath))
        const bytesTransferred = await ssh.uploadLocalFile(target, { source, remotePath }, {
          port, signal: withDeadline(caller.signal, uploadTimeoutMs),
        })
        return { executionId, success: true, remotePath, bytesTransferred }
      } catch (error) {
        return { executionId, success: false, remotePath, bytesTransferred: error?.bytesTransferred ?? 0, error: errorMessage(error) }
      }
    },
  })
}
