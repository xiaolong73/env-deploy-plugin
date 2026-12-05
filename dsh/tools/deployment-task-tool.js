import { deploymentPlanSchema, summarizeApproval } from '../domain/deployment-plan.js'

const toolName = 'record_ascend_deployment_task'
export function registerDeploymentTaskTool(ctx, deploymentTasks) {
  const pending = new Set()
  return ctx.tools.register({
    name: toolName,
    description: '登记真实部署任务、保存拓扑、请求当前方案版本的人工审阅并记录阶段证据。不连接机器或运行脚本。',
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['create', 'save_plan', 'request_approval', 'start', 'step', 'finish', 'status'] },
        model: { type: 'string', description: 'create 时填写完整模型 ID。' },
        version: { type: 'string', description: 'create 时填写所选官方文档版本。' },
        section: { type: 'string', description: 'create 时填写所选官方章节 ID。' },
        plan: { ...deploymentPlanSchema, description: 'create 可附完整方案，save_plan 必填。仅登记已核实的数据；脚本清单记录 LF 规范化的 UTF-8 SHA-256，无需分发时传空数组。' },
        taskId: { type: 'string', description: '除 create 外，填写当前会话的真实部署任务 ID。' },
        planVersion: { type: 'integer', minimum: 1, description: 'request_approval、start、step、finish 绑定当前方案版本。' },
        step: { type: 'string', enum: ['inspect', 'prepare', 'start', 'verify'], description: 'step 记录已获得实际证据的阶段；分发由专用工具记录。' },
        stepStatus: { type: 'string', enum: ['running', 'success', 'warning', 'failed', 'skipped'] },
        outcome: { type: 'string', enum: ['succeeded', 'failed', 'cancelled'], description: '仅在实际推理验证通过时才记录 succeeded。' },
        evidence: { type: 'string', maxLength: 1000, description: 'step、finish 使用，简述实际证据，不传凭据或完整日志。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
      presentationMeta: (_args, result) => ({ modelDeploymentRealTask: result }),
    },
    async execute(args, { agent, callId, signal }) {
      const owner = agent?.session?.id
      if (!owner) throw new Error('请在 DSH 会话中登记真实部署任务。')
      if (args.action !== 'request_approval') return deploymentTasks.record(owner, args, signal)
      const { taskId, planVersion } = args
      const key = JSON.stringify([owner, taskId, planVersion])
      if (pending.has(key)) throw new Error('当前版本已发起审批，请处理对话中的审批卡片。')
      pending.add(key)
      try {
        const task = await deploymentTasks.planForApproval(owner, taskId, planVersion, signal)
        if (task.runtime.planApproval?.planVersion === planVersion && task.runtime.planApproval.state === 'approved') {
          return deploymentTasks.record(owner, { action: 'status', taskId }, signal)
        }
        signal?.throwIfAborted()
        const answer = await ctx.approval.request({ agent, callId, signal, toolName, reason: summarizeApproval(task) })
        signal?.throwIfAborted()
        return await deploymentTasks.markApproval(owner, taskId, planVersion, answer === 'allowed-once' ? 'approved' : 'denied', signal)
      } finally {
        pending.delete(key)
      }
    },
  })
}
