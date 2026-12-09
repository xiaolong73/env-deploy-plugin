import { ascendFramework, officialDeploymentMode } from '../shared/official-summary.js'

export const lookupToolName = 'lookup_ascend_deployment'

export function registerAscendTool(ctx, lookupDeployment) {
  return ctx.tools.register({
    name: lookupToolName,
    description: '查阅 vLLM Ascend 中文官网。默认仅返回章节、代码块 ID 和制品候选，不回传整章正文。',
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
      const result = await lookupDeployment(args.model, {
        version: args.version,
        section: typeof args.section === 'string' ? args.section : undefined,
        preferredTopology: typeof args.topology === 'string' ? args.topology : undefined,
        signal,
      })
      if (result.status !== 'selected') return result
      const outline = (groups) => groups.slice(0, 20).map(({ title, url, blocks }) => ({ title, url,
        blocks: blocks.filter(({ kind }) => kind === 'code').slice(0, 20).map(({ id, language }) => ({ id, language })),
      }))
      return { model: result.model, version: result.version, status: result.status, selected: result.selected,
        sections: outline(result.sections), setup: outline(result.setup),
        resources: Object.fromEntries(Object.entries(result.resources).map(([key, entries]) => [key, entries.slice(0, 10)])),
        detail: '仅列索引：每类最多 20 个小节、每节 20 个块、每类 10 个制品。完整索引和正文请下载快照并按块读取。' }
    },
  })
}
