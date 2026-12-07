import { randomUUID } from 'node:crypto'
import { inspectedMachineFacts, readOnlySshInspection } from '../domain/ssh-inspection.js'
import { remoteUploadFile } from '../domain/upload-path.js'
import { registeredSshEndpoint, safeSshOutput } from '../service/ssh-operations.js'

const hostId = { type: 'string', minLength: 1, maxLength: 253, description: 'list_ascend_ssh_connections 或 connect_ascend_ssh 返回的 target。' }
const id = { type: 'string', minLength: 1, maxLength: 253 }
const context = {
  deploymentId: { ...id, description: '可选的部署关联标识。' },
  instanceId: { ...id, description: '可选的实例关联标识。' },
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

function validateOperationContext({ deploymentId, instanceId }) {
  for (const [value, label] of [[deploymentId, '部署'], [instanceId, '实例']]) {
    if (value === undefined) continue
    if (typeof value !== 'string' || !value.trim() || value.length > id.maxLength || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new Error(`${label}关联标识无效。`)
    }
  }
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
  validateOperationContext(args)
  const endpoint = await registeredSshEndpoint(ssh, args.hostId)
  signal?.throwIfAborted()
  return endpoint
}

export function registerSshExecTool(ctx, ssh, updateWorkbench) {
  return ctx.tools.register({
    name: 'ssh_exec',
    description: '直接在已登记的 SSH 机器上执行短时、非交互命令，无需逐次审批。机器探测填写 stage: inspect，使用受支持的只读状态查询。',
    parameters: {
      type: 'object', required: ['hostId', 'command'], additionalProperties: false,
      properties: {
        hostId,
        command: { type: 'string', minLength: 1, maxLength: commandBytes, description: '非交互 Shell 命令。探测使用 hostname、npu-smi info、ip -4 route get、free -h、df -hP、ss -ltn 等标准查询。' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: maxExecTimeoutMs, description: '连接和执行的超时毫秒数，默认 25000。' },
        stage: { type: 'string', enum: ['inspect'], description: '机器探测填写 inspect。仅运行受支持的只读查询，并同步探测活动到工作台。' },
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
          workbenchRevision: { type: 'integer' },
          workbenchError: textField,
          ...errorField,
        },
      },
      render,
      presentationMeta: ({ hostId, stage, command }, { exitCode, error, workbenchRevision }) => stage === 'inspect' || readOnlySshInspection(command)
        ? { modelDeploymentSshInspection: { target: hostId, exitCode, ...(error && { error }) },
          ...(workbenchRevision !== undefined && { modelDeploymentWorkbenchRevision: workbenchRevision }) } : {},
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
        const inspection = readOnlySshInspection(command)
        if (stage === 'inspect' && !inspection) throw new Error('探测命令不受支持。请拆成标准只读查询，例如 hostname、ip -4 route get 或 npu-smi info。')
        const { target, port, hostname, username } = await operationEndpoint(ssh, args, caller)
        const { stdout, stderr, exitCode, truncated } = await ssh.runDetailed(target, inspection ?? command, {
          port, timeout: timeoutMs, signal: withDeadline(caller.signal, timeoutMs),
        })
        const result = { executionId, success: exitCode === 0, stdout: safeSshOutput(stdout), stderr: safeSshOutput(stderr), exitCode, truncated,
          ...(exitCode === null && { error: 'SSH 命令未返回退出码，请先核对远端状态。' }) }
        const facts = updateWorkbench && inspection && exitCode === 0 && !truncated && inspectedMachineFacts(inspection, stdout)
        if (!facts) return result
        try {
          const snapshot = await updateWorkbench(caller.agent.session.id, { machineObservation: {
            target, address: hostname, username, port, ...facts,
          } }, caller.signal)
          return { ...result, workbenchRevision: snapshot.revision }
        } catch {
          return { ...result, workbenchError: 'SSH 查询已完成，探测结果保存失败。请根据结果补录机器字段。' }
        }
      } catch (error) {
        return { executionId, success: false, stdout: '', stderr: '', exitCode: null, truncated: false, error: errorMessage(error) }
      }
    },
  })
}

export function registerSshUploadTool(ctx, ssh, inspectLocalUpload) {
  return ctx.tools.register({
    name: 'ssh_upload',
    description: '通过 SFTP 将 DSH Host 上的一个本地文件直接上传到已登记机器，无需逐次审批。缺失目录按需创建，传输完成后替换目标路径的已有文件。',
    parameters: {
      type: 'object', required: ['hostId', 'localPath', 'remotePath'], additionalProperties: false,
      properties: {
        hostId,
        localPath: { type: 'string', minLength: 1, maxLength: 4096, description: 'DSH Host 上本地文件的绝对路径。' },
        remotePath: { type: 'string', minLength: 1, maxLength: 1024, description: '远端 Linux 绝对路径，包含文件名。目标文件已存在时会被替换。' },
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
        const { target, port } = await operationEndpoint(ssh, args, caller)
        const source = await inspectLocalUpload(localPath)
        caller.signal?.throwIfAborted()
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
