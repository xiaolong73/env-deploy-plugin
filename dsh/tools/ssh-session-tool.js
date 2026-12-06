import { validateTarget } from '../domain/ssh-target.js'
import { sshSessionLimits } from '../service/ssh-sessions.js'

const toolName = 'ascend_ssh_session'

export function registerSshSessionTool(ctx, { sessions, listConnections, resolveTarget }) {
  async function endpoint(target) {
    validateTarget(target)
    const registered = listConnections().find((connection) => connection.target === target)
    if (!registered) throw new Error('请使用 list_ascend_ssh_connections 返回的已登记目标。')
    const { hostname, user: username, port } = await resolveTarget(target, { port: registered.port })
    if (hostname !== registered.address || username !== registered.username || port !== registered.port) {
      throw new Error('SSH 连接身份和登记记录不一致。')
    }
    return { target, hostname, username, port }
  }

  return ctx.tools.register({
    name: toolName,
    description: '直接在已登记的 Linux 机器上执行临时探测或排查命令，例如查看磁盘、网卡、已有镜像或容器状态。无需生成或上传文件。open 审批一次；run 在同一 Bash 中执行命令；close 释放会话。正式部署变更使用审阅过的脚本。',
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['open', 'run', 'close'] },
        target: { type: 'string', maxLength: 253, description: 'open 专用，已登记连接返回的 target。' },
        sessionId: { type: 'string', maxLength: 36, description: 'run 或 close 专用，open 返回的会话 ID。' },
        command: { type: 'string', maxLength: sshSessionLimits.commandBytes, description: 'run 专用。在同一个 Bash 中运行的前台命令，可包含管道或多行文本，无交互输入。' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: sshSessionLimits.maxTimeoutMs, description: 'run 专用，执行超时毫秒数，默认 25000。' },
        stage: { type: 'string', enum: ['inspect'], description: 'run 用于部署环境探测时填 inspect，将执行状态同步到总览。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
      presentationMeta: ({ action, stage }, result) => action === 'run' && stage === 'inspect'
        ? { modelDeploymentSshInspection: { exitCode: result.exitCode } } : {},
    },
    timeoutMs: 180_000,
    async execute({ action, target, sessionId, command, timeoutMs, stage }, { agent, callId, signal }) {
      const owner = agent?.session?.id
      if (!owner) throw new Error('请在 DSH 对话中使用 SSH 会话。')
      signal?.throwIfAborted()
      if (action === 'open' && sessionId === undefined && command === undefined && timeoutMs === undefined && stage === undefined) {
        const requested = await endpoint(target)
        signal?.throwIfAborted()
        const answer = await ctx.approval.request({ agent, callId, signal, toolName,
          reason: `为当前对话打开 ${requested.username}@${requested.hostname}:${requested.port} 的持久 Bash 会话。批准后，本会话可用该账号的权限直接执行命令，用于临时探测和排查。空闲 5 分钟关闭，最长 30 分钟。镜像拉取、权重下载、配置修改及启动继续通过已审阅的部署脚本执行。` })
        if (answer !== 'allowed-once') throw new Error('SSH 会话未获批准。')
        signal?.throwIfAborted()
        const approved = await endpoint(target)
        if (requested.hostname !== approved.hostname || requested.port !== approved.port || requested.username !== approved.username) {
          throw new Error('SSH 目标在审批期间发生变化，请重新打开会话。')
        }
        return sessions.open(owner, approved, signal)
      }
      if (target === undefined && typeof sessionId === 'string' && sessionId.length) {
        if (action === 'run' && (stage === undefined || stage === 'inspect')) return sessions.run(owner, sessionId, command, { timeoutMs, signal })
        if (action === 'close' && command === undefined && timeoutMs === undefined && stage === undefined) return sessions.close(owner, sessionId)
      }
      throw new Error('open 需要 target，run 需要 sessionId 和 command，close 只需要 sessionId。')
    },
  })
}
