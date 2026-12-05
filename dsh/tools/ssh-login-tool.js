import { conversationSshCredentials } from '../domain/ssh-conversation.js'

export function registerSshLoginTool(ctx, requests) {
  return ctx.tools.register({
    name: 'connect_ascend_ssh_password',
    description: '用 SSH 密码登录已确认的机器。用 request 提交用户给出的地址、端口和账号。本机直接复用当前对话中用户已给出的同一目标密码，工具参数无需传密码。仅返回 awaiting-credentials 时才显示密码卡片并调用 wait。获得 ready 或 partial 后，对成功机器使用返回的 target。',
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['request', 'wait'] },
        requestId: { type: 'string' },
        username: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$' },
        targets: {
          type: 'array', minItems: 1, maxItems: 16, items: {
            type: 'object', required: ['hostname'], additionalProperties: false,
            properties: {
              hostname: { type: 'string', maxLength: 253, description: '从对话提取的实际主机名或 IPv4。' },
              port: { type: 'integer', minimum: 1, maximum: 65535, description: '对话指定的 SSH 端口，省略时为 22。' },
            },
          },
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, { token: _token, ...result }) => [{ type: 'text', text: JSON.stringify(result) }],
      presentationMeta: (_args, result) => ({ modelDeploymentSshLogin: result }),
    },
    timeoutMs: 310000,
    async execute({ action, requestId, targets, username }, { agent, signal }) {
      const session = agent?.session
      const sessionId = session?.id
      if (!sessionId) throw new Error('请在 DSH 会话中发起 SSH 密码登录。')
      if (action === 'wait') {
        if (!requestId) throw new Error('等待 SSH 连接时须提供 requestId。')
        return { requestId, ...await requests.wait(sessionId, requestId, signal) }
      }
      if (!Array.isArray(targets) || !targets.length || targets.length > 16) throw new Error('请选择 1 到 16 台已确认的目标机器。')
      signal?.throwIfAborted()
      const messages = session.deriveMessages?.() ?? []
      const credentials = []
      const pendingTargets = []
      for (const target of targets) {
        const match = conversationSshCredentials(messages, target, username)
        if (match) credentials.push(match)
        else pendingTargets.push(target)
      }
      if (credentials.length) {
        const result = await requests.connect(credentials, signal)
        if (!pendingTargets.length) return result
        return { ...result, status: result.machines.length ? 'partial' : 'failed', pendingTargets }
      }
      return requests.open({ sessionId, targets, username })
    },
  })
}
