import { conversationSshCredentials } from '../domain/ssh-conversation.js'
import { matchingSshConnections, validateSshEndpoint } from '../domain/ssh-target.js'
import { connectSshTargets } from '../service/ssh-login.js'

export function registerSshLoginTool(ctx, { registerConnection, listConnections }) {
  return ctx.tools.register({
    name: 'connect_ascend_ssh_password',
    description: '复用已保存的 SSH 连接，或使用当前对话中用户已给出的账号和密码直接登录。使用成功返回的 target。',
    parameters: {
      type: 'object', required: ['targets'], additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['request'] },
        username: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$' },
        targets: {
          type: 'array', minItems: 1, maxItems: 16, items: {
            type: 'object', required: ['hostname'], additionalProperties: false,
            properties: {
              hostname: { type: 'string', maxLength: 253, description: '从对话提取的实际主机名或 IPv4。' },
              port: { type: 'integer', minimum: 1, maximum: 65535, description: '对话明确指定的 SSH 端口。省略时沿用唯一匹配的已保存连接端口，新连接默认 22。' },
            },
          },
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
      presentationMeta: (_args, result) => ({ modelDeploymentSshLogin: result }),
    },
    timeoutMs: 30000,
    async execute({ targets, username }, { agent, signal }) {
      const session = agent?.session
      if (!session?.id) throw new Error('请在 DSH 会话中发起 SSH 登录。')
      if (!Array.isArray(targets) || !targets.length || targets.length > 16) throw new Error('请选择 1 到 16 台已确认的目标机器。')
      signal?.throwIfAborted()
      const savedConnections = listConnections()
      let messages
      const machines = []
      const failed = []
      const credentials = []
      const endpoints = new Set()
      for (const target of targets) {
        const { hostname, port } = validateSshEndpoint({ hostname: target.hostname, port: target.port ?? 22, username: username ?? 'root' })
        const saved = matchingSshConnections(savedConnections, { address: hostname, port: target.port, username })
        const connection = saved.length === 1 ? saved[0] : undefined
        const key = `${hostname}:${connection?.port ?? port}`
        if (endpoints.has(key)) throw new Error('同一个地址和端口只需要连接一次。')
        endpoints.add(key)
        if (connection) {
          machines.push(connection)
          continue
        }
        messages ??= session.deriveMessages?.() ?? []
        const match = conversationSshCredentials(messages, { hostname, port }, username)
        if (match) credentials.push(match)
        else if (saved.length > 1) failed.push({ hostname, port: target.port, error: '有多个匹配的 SSH 连接，请确认登录账号和端口。' })
        else failed.push({ hostname, port, error: '当前对话中的 SSH 凭据无法匹配该机器。' })
      }
      if (credentials.length) {
        const result = await connectSshTargets(credentials, registerConnection, signal)
        machines.push(...result.machines)
        failed.push(...result.failed)
      }
      return {
        status: failed.length ? (machines.length ? 'partial' : 'failed') : 'ready',
        machines, failed,
      }
    },
  })
}
