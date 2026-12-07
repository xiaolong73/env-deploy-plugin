import { SSH_PASSWORD_MAX_LENGTH, SSH_PRIVATE_KEY_MAX_LENGTH } from '../domain/ssh-target.js'
import { connectSshTarget } from '../service/ssh-login.js'

export function registerSshLoginTool(ctx, registerConnection, updateWorkbench) {
  return ctx.tools.register({
    name: 'connect_ascend_ssh',
    description: '使用已提取的凭据连接一台 SSH 机器并返回后续操作所用的 target。提供 password 或 privateKey。已有登记时可传其 machineId，保留同一条机器记录。',
    parameters: {
      type: 'object', required: ['hostname', 'username'], additionalProperties: false,
      properties: {
        machineId: { type: 'string', maxLength: 255, description: 'record_ascend_machines 返回的机器 id，接入已有记录时使用。' },
        hostname: { type: 'string', minLength: 1, maxLength: 253, description: '实际主机名或 IPv4 地址。' },
        port: { type: 'integer', minimum: 1, maximum: 65535, description: 'SSH 端口，默认 22。' },
        username: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$' },
        password: { type: 'string', minLength: 1, maxLength: SSH_PASSWORD_MAX_LENGTH, description: '密码认证使用的密码。与 privateKey 二选一。' },
        privateKey: { type: 'string', minLength: 1, maxLength: SSH_PRIVATE_KEY_MAX_LENGTH, description: '私钥认证使用的未加密私钥全文，保留换行。与 password 二选一。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
      presentationMeta: (_args, result) => ({ modelDeploymentSshLogin: result,
        ...(result.workbenchRevision !== undefined && { modelDeploymentWorkbenchRevision: result.workbenchRevision }) }),
    },
    timeoutMs: 30000,
    async execute(request, { agent, signal }) {
      if (!agent?.session?.id) throw new Error('请在 DSH 会话中发起 SSH 登录。')
      const result = await connectSshTarget(request, registerConnection, signal)
      if (!updateWorkbench || result.status !== 'ready') return result
      const [{ target, address, port, username }] = result.machines
      try {
        const snapshot = await updateWorkbench(agent.session.id, { machines: [{ target, address, port, username,
          ...(request.machineId !== undefined && { id: request.machineId }),
        }] }, signal)
        const machineId = Object.values(snapshot.machines).find((row) => row.target === target)?.id
        return { ...result, machines: result.machines.map((machine) => ({ ...machine, machineId })), workbenchRevision: snapshot.revision }
      } catch {
        return { ...result, workbenchError: 'SSH 已接入，机器清单保存失败。请用返回的 target 再登记这台机器。' }
      }
    },
  })
}
