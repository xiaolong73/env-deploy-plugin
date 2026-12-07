import { approvedPort } from '../domain/deployment-plan.js'
import { validateSshPort, validateTarget } from '../domain/ssh-target.js'
import { scriptPath, sources } from '../domain/script-run.js'

const toolName = 'run_ascend_script'

export function registerScriptRunTool(ctx, tracker, deploymentTasks) {
  return ctx.tools.register({
    name: toolName,
    description: '直接运行宿主机上已审阅的 Bash 脚本，无需逐次审批。在工作台实时跟踪权重下载、镜像拉取或服务启动的输出。绑定任务时校验已确认的方案和执行阶段。',
    parameters: {
      type: 'object', required: ['target', 'path', 'kind'], additionalProperties: false,
      properties: {
        target: { type: 'string', description: '用 list_ascend_ssh_connections 找到的机器 target，或现有 SSH 别名、user@host。' },
        port: { type: 'integer', minimum: 1, maximum: 65535, description: '用户明确指定的 SSH 端口。省略时沿用目标的 SSH 配置。' },
        path: { type: 'string', description: '远端已存在的 .sh 脚本绝对路径。' },
        taskId: { type: 'string', description: '作为真实部署的一部分执行时，绑定部署任务 ID。' },
        planVersion: { type: 'integer', minimum: 1, description: '与 taskId 一起提供当前已确认方案版本。' },
        kind: { type: 'string', enum: ['weights', 'image', 'script'], description: '该脚本的实际用途；同时包含多种操作时选 script。' },
        stage: { type: 'string', enum: ['prepare', 'start', 'verify'], description: '脚本对应的部署阶段，仅在执行确属该阶段时填写。权重下载和镜像拉取默认属于 prepare。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, { viewId: _viewId, ...result }) => [{ type: 'text', text: JSON.stringify(result) }],
      presentationMeta: (_args, { viewId }) => ({ modelDeploymentRunView: { viewId } }),
    },
    async execute({ target, path, kind, stage, taskId, planVersion, port }, { agent, signal }) {
      if (!agent?.session?.id) throw new Error('请在 DSH 会话中运行脚本。')
      validateTarget(target)
      if (port !== undefined) validateSshPort(port)
      scriptPath(path)
      if (!Object.hasOwn(sources, kind)) throw new Error('请选择脚本用途。')
      if (stage !== undefined && !['prepare', 'start', 'verify'].includes(stage)) throw new Error('无效的脚本部署阶段。')
      if ((taskId === undefined) !== (planVersion === undefined)) throw new Error('部署任务 ID 和方案版本须一起填写。')
      const resourceScript = kind === 'weights' || kind === 'image'
      if (resourceScript && stage !== undefined && stage !== 'prepare') throw new Error('权重下载和镜像拉取属于资源准备阶段。')
      const step = resourceScript ? 'prepare' : stage
      if (taskId !== undefined && !step) throw new Error('绑定部署任务的脚本需要填写执行阶段。')
      signal?.throwIfAborted()
      let effectivePort = port
      if (taskId !== undefined) {
        const task = await deploymentTasks.assertApproved(agent.session.id, taskId, planVersion, signal, step)
        const node = task.plan.nodes.find((node) => node.target === target)
        if (!node) throw new Error('脚本目标不在已确认部署节点中。')
        effectivePort = approvedPort(node, port)
      }
      signal?.throwIfAborted()
      return tracker.start(agent.session.id, target, path, kind, {
        port: effectivePort, ...(step !== undefined && { stage: step }), ...(taskId !== undefined && { taskId, planVersion }),
      })
    },
  })
}
