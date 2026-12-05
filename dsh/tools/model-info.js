const modelIdPattern = '^[A-Za-z0-9][A-Za-z0-9._/+\\-]{0,95}$'
const modelId = new RegExp(modelIdPattern)

export function registerModelInfoTool(ctx) {
  return ctx.tools.register({
    name: 'record_ascend_model',
    description: '用户明确给出或更正待部署模型后，立即登记到当前会话的部署总览，再询问缺失的部署参数。只登记模型，不查询文档、创建部署任务或连接机器。',
    parameters: {
      type: 'object', required: ['model'], additionalProperties: false,
      properties: {
        model: { type: 'string', pattern: modelIdPattern, description: '用户指定的目标模型 ID，保留仓库名、版本和变体。不是当前对话使用的模型。' },
      },
    },
    output: {
      schema: { type: 'object', required: ['model'], properties: { model: { type: 'string' } } },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
      presentationMeta: (_args, result) => ({ modelDeploymentModel: result }),
    },
    execute({ model }, { agent }) {
      if (!agent?.session?.id) throw new Error('请在 DSH 会话中登记待部署模型。')
      if (typeof model !== 'string' || !modelId.test(model)) throw new Error('请提供有效的目标模型 ID。')
      return { model }
    },
  })
}
