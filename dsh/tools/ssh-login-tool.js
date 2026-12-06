import { attachmentSshCredentials, conversationSshCredentials } from '../domain/ssh-conversation.js'
import { matchingSshConnections, validateSshEndpoint } from '../domain/ssh-target.js'
import { connectSshTargets, readSshAttachment } from '../service/ssh-login.js'

export function registerSshLoginTool(ctx, { registerConnection, listConnections, readAttachment }) {
  return ctx.tools.register({
    name: 'connect_ascend_ssh_password',
    description: '复用已保存的 SSH 连接，或用用户在对话正文或上传的 TXT 附件里提供的凭据登录。传 targets 或 attachmentName，同时传入时仅连接指定目标。使用成功返回的 target。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['request'] },
        attachmentName: { type: 'string', minLength: 1, maxLength: 255, description: '当前对话中用户上传的 TXT 附件原文件名。Host 读文件，无需传文件内容或密码。' },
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
    async execute({ targets, username, attachmentName }, { agent, signal }) {
      const session = agent?.session
      if (!session?.id) throw new Error('请在 DSH 会话中发起 SSH 登录。')
      signal?.throwIfAborted()
      let messages
      const getMessages = () => messages ??= session.deriveMessages?.() ?? []
      const fileCredentials = attachmentName === undefined ? undefined
        : attachmentSshCredentials(await readSshAttachment(getMessages(), attachmentName, readAttachment, signal))
      const requested = targets ?? fileCredentials
      if (!Array.isArray(requested) || !requested.length || requested.length > 16) throw new Error('请选择 1 到 16 台已确认的目标机器，或指定机器信息 TXT 附件。')
      const savedConnections = listConnections()
      const machines = []
      const failed = []
      const credentials = []
      const endpoints = new Set()
      for (const target of requested) {
        const account = username ?? target.username
        const { hostname, port } = validateSshEndpoint({ hostname: target.hostname, port: target.port ?? 22, username: account ?? 'root' })
        const inFile = fileCredentials?.filter((entry) => entry.hostname === hostname
          && (target.port === undefined || entry.port === port) && (account === undefined || entry.username === account))
        if (inFile && inFile.length !== 1) {
          failed.push({ hostname, port: target.port, error: 'TXT 附件中没有唯一匹配的 SSH 目标。' })
          continue
        }
        const fromFile = inFile?.[0]
        const saved = matchingSshConnections(savedConnections, { address: hostname, port: fromFile?.port ?? target.port, username: fromFile?.username ?? username })
        const connection = saved.length === 1 ? saved[0] : undefined
        const key = `${hostname}:${connection?.port ?? fromFile?.port ?? port}`
        if (endpoints.has(key)) throw new Error('同一个地址和端口只需要连接一次。')
        endpoints.add(key)
        if (connection) {
          machines.push(connection)
          continue
        }
        const match = fromFile ?? conversationSshCredentials(getMessages(), { hostname, port }, username)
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
