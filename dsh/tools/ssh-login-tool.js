import { conversationSshCredentials } from '../domain/ssh-conversation.js'
import { matchingSshConnections, validateSshEndpoint } from '../domain/ssh-target.js'

export function registerSshLoginTool(ctx, requests, listConnections) {
  return ctx.tools.register({
    name: 'connect_ascend_ssh_password',
    description: '为已确认的机器解析或建立 SSH 密码连接。request 先复用本机保存的匹配连接，再检查当前对话中是否有匹配的密码。仅对缺少凭据的目标显示密码卡片。只有返回 awaiting-credentials 时才调用 wait。获得 ready 或 partial 后使用返回的 target。',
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
              port: { type: 'integer', minimum: 1, maximum: 65535, description: '对话明确指定的 SSH 端口。省略时沿用唯一匹配的已保存连接端口，新连接默认 22。' },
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
      const savedConnections = listConnections()
      let messages
      const machines = []
      const failed = []
      const credentials = []
      const pendingTargets = []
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
        else pendingTargets.push(target)
      }
      if (credentials.length) {
        const result = await requests.connect(credentials, signal)
        machines.push(...result.machines)
        failed.push(...result.failed)
      }
      if (!machines.length && !failed.length) return requests.open({ sessionId, targets: pendingTargets, username })
      const incomplete = failed.length || pendingTargets.length
      return {
        status: incomplete ? (machines.length ? 'partial' : 'failed') : 'ready',
        machines, failed, ...(pendingTargets.length && { pendingTargets }),
      }
    },
  })
}
