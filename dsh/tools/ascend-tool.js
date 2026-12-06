import { ascendFramework, officialDeploymentMode } from '../shared/official-summary.js'

export const lookupToolName = 'lookup_ascend_deployment'

export function registerAscendTool(ctx, lookupDeployment) {
  return ctx.tools.register({
    name: lookupToolName,
    description: '查阅用户选定版本的 vLLM Ascend 中文官网，返回原始代码块及其 ID、部署配置、镜像和权重候选。生成官方部署脚本时，把所选代码块 ID 交给 prepare_ascend_official_scripts 做参数替换。',
    parameters: {
      type: 'object',
      required: ['model', 'version'],
      additionalProperties: false,
      properties: {
        model: { type: 'string', description: '完整模型 ID，例如 DeepSeek-V4.1-Flash。' },
        version: { type: 'string', description: '用户已确认的中文文档版本，例如 v0.30.0。' },
        topology: { type: 'string', description: '可选，用户指定的 PD 拓扑，例如 2P1D。' },
        section: { type: 'string', description: '可选，用户选定的章节 id。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
      presentationMeta: (_args, result) => result.status === 'selected'
        ? { modelDeploymentSection: { model: result.model, version: result.version, section: result.selected.id,
          framework: ascendFramework, deploymentMode: officialDeploymentMode(result.selected), source: result.selected.url } }
        : {},
    },
    timeoutMs: 35_000,
    async execute(args, { signal }) {
      if (!args || typeof args.model !== 'string' || typeof args.version !== 'string') throw new Error('请提供模型名称和用户选定的文档版本')
      return lookupDeployment(args.model, {
        version: args.version,
        section: typeof args.section === 'string' ? args.section : undefined,
        preferredTopology: typeof args.topology === 'string' ? args.topology : undefined,
        signal,
      })
    },
  })
}
