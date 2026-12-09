import { createHash } from 'node:crypto'
import { deploymentModelId } from '../domain/deployment-plan.js'
import { replaceOfficialParameters } from '../domain/official-script.js'
import { workspaceScriptPath } from '../domain/script-run.js'
import { validAscendVersion } from '../shared/ascend-versions.js'

const text = { type: 'string', minLength: 1 }
const sha256 = (body) => createHash('sha256').update(body).digest('hex')

export function renderOfficialScripts(guide, files) {
  if (!Array.isArray(files) || !files.length || files.length > 32) throw new Error('请提供 1–32 个待预览文件。')
  const paths = files.map((file) => workspaceScriptPath(file?.path))
  if (new Set(paths).size !== paths.length) throw new Error('每个输出文件需要唯一的工作区路径。')
  if (guide.status !== 'selected') throw new Error('未找到所选官方章节，请先查询教程并确认章节。')
  const blocks = new Map()
  for (const { title, url, blocks: entries } of [...guide.sections, ...guide.setup]) {
    for (const { kind, id, text } of entries) {
      if (kind !== 'code') continue
      if (blocks.has(id)) throw new Error('官方代码块 ID 不唯一，请核对所选章节。')
      blocks.set(id, { text, title, url })
    }
  }
  return { files: files.map(({ path, blockId, replacements }) => {
    const block = blocks.get(blockId)
    if (!block) throw new Error('该代码块不在所选章节或其前提条件中，请核对原文块 ID。')
    if (replacements !== undefined && (!Array.isArray(replacements) || replacements.length > 64)) throw new Error('每个文件最多可替换 64 处参数。')
    const { body, changes } = replaceOfficialParameters(block.text, replacements)
    return { path, body, sha256: sha256(body), sourceSha256: sha256(block.text), blockId, changes,
      document: { title: block.title, url: block.url } }
  }) }
}

export function registerOfficialScriptTool(ctx, lookupDeployment) {
  return ctx.tools.register({
    name: 'prepare_ascend_official_scripts',
    description: '基于 lookup_ascend_deployment 返回的选定章节和代码块 ID 生成部署脚本预览。逐处替换明确的原文参数，其余代码保持原样。返回完整正文、原文章节、替换行和 SHA-256，并同步到「脚本」页供审阅。',
    parameters: {
      type: 'object', required: ['model', 'version', 'section', 'files'], additionalProperties: false,
      properties: {
        model: text, version: text, section: text,
        files: { type: 'array', minItems: 1, maxItems: 32, items: {
          type: 'object', required: ['path', 'blockId'], additionalProperties: false,
          properties: {
            path: { ...text, description: '产出的工作区相对路径，优先沿用教程里的文件名。' },
            blockId: { ...text, description: '选定章节或前提条件中，kind 为 code 的原文块 ID。' },
            replacements: { type: 'array', maxItems: 64, items: { type: 'object', required: ['from', 'to'], additionalProperties: false,
              properties: { from: { ...text, description: '需要替换的精确原文。' }, to: { ...text, description: '已经确认的环境参数。' },
                line: { type: 'integer', minimum: 1, description: '可选，原文代码块内从 1 开始的行号。原文重复时用它定位。' } },
            } },
          },
        } },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
      presentationMeta: (_args, result) => ({ modelDeploymentScripts: result }),
    },
    timeoutMs: 35_000,
    async execute({ model, version, section, files }, { agent, signal }) {
      if (!agent?.session?.id) throw new Error('请在 DSH 会话中准备官方部署脚本。')
      if (typeof model !== 'string' || !deploymentModelId.test(model) || typeof version !== 'string' || !validAscendVersion(version)
        || typeof section !== 'string' || !section.trim() || !Array.isArray(files) || !files.length || files.length > 32) {
        throw new Error('请选择官方教程的模型、版本和章节，并填写 1–32 个待预览文件。')
      }
      const guide = await lookupDeployment(model, { version, section, signal })
      return renderOfficialScripts(guide, files)
    },
  })
}
