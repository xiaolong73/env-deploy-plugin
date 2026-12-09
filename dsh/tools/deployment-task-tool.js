import { deploymentPlanSchema } from '../domain/deployment-plan.js'

const toolName = 'record_ascend_deployment_task'
export function registerDeploymentTaskTool(ctx, deploymentTasks) {
  return ctx.tools.register({
    name: toolName,
    description: '登记真实部署任务、复制历史方案或记录阶段证据。redeploy 仅创建同机器、同参数的待规划任务，不连接机器、不运行脚本，不沿用执行证据。',
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['create', 'redeploy', 'latest_redeployment', 'discard_redeployment', 'save_plan', 'start', 'step', 'finish', 'status'] },
        model: { type: 'string', description: 'create 时填写完整模型 ID。' },
        version: { type: 'string', description: 'create 时填写所选官方文档版本。' },
        section: { type: 'string', description: 'create 时填写所选官方章节 ID。' },
        snapshot: {
          type: 'object', required: ['directory', 'htmlSha256'], additionalProperties: false,
          description: '仅 create 使用。传 Python 选章返回的 snapshotRef，离线验证章节；不传则在线校验。',
          properties: {
            directory: { type: 'string', minLength: 1, maxLength: 240, description: '当前会话工作区内的快照相对目录。' },
            htmlSha256: { type: 'string', pattern: '^[a-f0-9]{64}$', description: '完整官网 HTML 的 SHA-256。' },
          },
        },
        plan: { ...deploymentPlanSchema, description: 'create 可附完整方案，save_plan 必填。仅登记已核实的数据；脚本清单记录 LF 规范化的 UTF-8 SHA-256，无需分发时传空数组。' },
        taskId: { type: 'string', description: '除 create 外填写当前会话的真实部署任务 ID；redeploy 传入已结束的来源任务 ID，返回新 id 和 sourceTaskId；latest_redeployment 查询来源任务的最近一次重新部署；discard_redeployment 传入尚未执行的重新部署草稿 ID。' },
        planVersion: { type: 'integer', minimum: 1, description: 'start、step、finish 绑定当前方案版本。' },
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
    async execute(args, { agent, signal }) {
      const owner = agent?.session?.id
      if (!owner) throw new Error('请在 DSH 会话中登记真实部署任务。')
      if (args.action === 'latest_redeployment' || args.action === 'discard_redeployment') {
        if (Object.keys(args).some((key) => key !== 'taskId' && key !== 'action')) throw new Error('此操作仅接受 taskId。')
        if (args.action === 'latest_redeployment') {
          return await deploymentTasks.latestRedeployment(owner, args.taskId, signal) ?? { task: null }
        }
        return deploymentTasks.discardRedeployment(owner, args.taskId, signal)
      }
      if (args.snapshot === undefined) return deploymentTasks.record(owner, args, signal)
      if (args.action !== 'create') throw new Error('本地官方快照仅用于 create。')
      const workspace = ctx.workingDirectory?.get(agent.session)
      if (!workspace) throw new Error('无法确定当前会话工作区；不会读取快照或自动改为在线查询。')
      return deploymentTasks.record(owner, args, signal, workspace)
    },
  })
}
