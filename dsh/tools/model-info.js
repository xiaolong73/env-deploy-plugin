import { deploymentModelId } from '../domain/deployment-plan.js'

const tutorialSchema = {
  type: 'object', required: ['title'], additionalProperties: false,
  properties: {
    title: { type: 'string', description: '教程标题、附件名或对话内教程的简短标题，最多 160 个字符。' },
    url: { type: 'string', description: '可选的 HTTP(S) 来源，最多 2048 个字符，不包含凭据或临时授权链接。' },
  },
}

export function registerModelInfoTool(ctx) {
  return ctx.tools.register({
    name: 'record_ascend_model',
    description: '在当前会话的部署总览登记目标模型和用户提供的教程来源。登记只保存已知输入。补充或更换教程时，传相同的模型 ID 和最新教程。',
    parameters: {
      type: 'object', required: ['model'], additionalProperties: false,
      properties: {
        model: { type: 'string', pattern: deploymentModelId.source, description: '用户指定的目标模型 ID，保留仓库名、版本和变体。不是当前对话使用的模型。' },
        tutorial: tutorialSchema,
      },
    },
    output: {
      schema: { type: 'object', required: ['model'], properties: { model: { type: 'string' }, tutorial: tutorialSchema } },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
      presentationMeta: (_args, result) => ({ modelDeploymentModel: result }),
    },
    execute({ model, tutorial }, { agent }) {
      if (!agent?.session?.id) throw new Error('请在 DSH 会话中登记待部署模型。')
      if (typeof model !== 'string' || !deploymentModelId.test(model)) throw new Error('请提供有效的目标模型 ID。')
      if (tutorial === undefined) return { model }
      const title = typeof tutorial?.title === 'string' ? tutorial.title.trim() : ''
      if (!title || title.length > 160 || /[\x00-\x1f\x7f]/.test(title)) throw new Error('请提供教程的简短标题。')
      if (tutorial.url === undefined) return { model, tutorial: { title } }
      const url = typeof tutorial.url === 'string' && tutorial.url.length <= 2048 && /^https?:\/\//i.test(tutorial.url) &&
        !/[\x00-\x20\x7f]/.test(tutorial.url) ? URL.parse(tutorial.url) : null
      if (!url || url.username || url.password) throw new Error('请提供不含凭据的 HTTP 或 HTTPS 教程链接。')
      return { model, tutorial: { title, url: url.href } }
    },
  })
}
