import { deploymentModelId, deploymentPreviewSchema } from '../domain/deployment-plan.js'
import { validateWorkbenchPreview } from '../domain/workbench-session.js'

export function registerDeploymentPreviewTool(ctx, updateWorkbench) {
  return ctx.tools.register({
    name: 'record_ascend_deployment_plan',
    description: '把对话中已整理的部署方案同步到总览。每次填写当前已知参数。只更新镜像、权重等摘要时可省略 nodes 以保留同一方案的拓扑；变更拓扑时同时提交完整节点及链路。仅供审阅。',
    parameters: {
      type: 'object', required: ['model', 'version', 'section', 'plan'], additionalProperties: false,
      properties: {
        model: { type: 'string', pattern: deploymentModelId.source, description: '完整目标模型 ID。' },
        version: { type: 'string', description: '所选官方文档版本。' },
        section: { type: 'string', minLength: 1, maxLength: 253, description: '所选官方章节 ID，使用 lookup_ascend_deployment 返回的值。' },
        plan: { ...deploymentPreviewSchema, description: '节点与链路、容器镜像、模型权重、启动顺序和验收标准。仅提交已知数据，省略待确认字段及凭据。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
      presentationMeta: (_args, result) => ({ modelDeploymentPreview: result,
        ...(result.workbenchRevision !== undefined && { modelDeploymentWorkbenchRevision: result.workbenchRevision }) }),
    },
    execute(args, { agent, signal }) {
      if (!agent?.session?.id) throw new Error('请在 DSH 会话中登记方案预览。')
      const draftPlan = validateWorkbenchPreview(args)
      return updateWorkbench ? updateWorkbench(agent.session.id, { draftPlan }, signal).then((snapshot) => ({
        ...snapshot.draftPlan, workbenchRevision: snapshot.revision,
        ...(draftPlan.retainTopology && { retainTopology: true }),
      })) : draftPlan
    },
  })
}
