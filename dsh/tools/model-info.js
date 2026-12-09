import { deploymentModelId } from '../domain/deployment-plan.js'
import { validateWorkbenchModel } from '../domain/workbench-session.js'

const tutorialSchema = {
  type: 'object', required: ['title'], additionalProperties: false,
  properties: {
    title: { type: 'string', description: '教程标题、附件名或对话内教程的简短标题，最多 160 个字符。' },
    url: { type: 'string', description: '可选的 HTTP(S) 来源，最多 2048 个字符，不包含凭据或临时授权链接。' },
  },
}

export function registerModelInfoTool(ctx, updateWorkbench, ensureDeploymentTask) {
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
      schema: { type: 'object', required: ['model'], properties: {
        model: { type: 'string' }, tutorial: tutorialSchema, workbenchRevision: { type: 'integer' }, deploymentTask: { type: 'object' },
      } },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
      presentationMeta: (_args, result) => ({ modelDeploymentModel: result,
        ...(result.workbenchRevision !== undefined && { modelDeploymentWorkbenchRevision: result.workbenchRevision }),
        ...(result.deploymentTask && { modelDeploymentRealTask: result.deploymentTask }) }),
    },
    async execute(args, { agent, signal }) {
      if (!agent?.session?.id) throw new Error('请在 DSH 会话中登记待部署模型。')
      const model = validateWorkbenchModel(args)
      const snapshot = updateWorkbench ? await updateWorkbench(agent.session.id, { model }, signal) : undefined
      // 模型一旦确定就建立真实部署任务：界面立即有任务 ID，并从这一刻开始计时。
      const deploymentTask = ensureDeploymentTask
        ? await ensureDeploymentTask(agent.session.id, { model: model.model }, signal).catch(() => null)
        : null
      return { ...(snapshot ? { ...snapshot.model, workbenchRevision: snapshot.revision } : model),
        ...(deploymentTask && { deploymentTask }) }
    },
  })
}
