import { deploymentModelId, deploymentPreviewSchema, validateDeploymentPreview } from '../domain/deployment-plan.js'
import { validAscendVersion } from '../shared/ascend-versions.js'

export function registerDeploymentPreviewTool(ctx) {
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
      presentationMeta: (_args, result) => ({ modelDeploymentPreview: result }),
    },
    execute({ model, version, section, plan }, { agent }) {
      if (!agent?.session?.id) throw new Error('请在 DSH 会话中登记方案预览。')
      if (typeof model !== 'string' || !deploymentModelId.test(model) || typeof version !== 'string' || !validAscendVersion(version)
        || typeof section !== 'string' || !section.trim() || section.length > 253 || /[\x00-\x1f\x7f]/.test(section)) {
        throw new Error('请提供有效的模型 ID、官方文档版本和所选章节 ID。')
      }
      return { model, version, section: section.trim(), plan: validateDeploymentPreview(plan), ...(plan.nodes === undefined && { retainTopology: true }) }
    },
  })
}
