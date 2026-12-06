import { createHash } from 'node:crypto'
import { workspaceScriptPath } from '../domain/script-run.js'

const file = {
  type: 'object',
  required: ['path', 'body'],
  additionalProperties: false,
  properties: {
    path: { type: 'string', minLength: 1, description: '脚本在当前工作区内的相对路径。' },
    body: { type: 'string', minLength: 1, description: '保存后的完整文件正文。' },
  },
}

export function registerScriptPreviewTool(ctx) {
  return ctx.tools.register({
    name: 'record_ascend_scripts',
    description: '把当前会话已保存到工作区的脚本和配置同步到「脚本」页。正文使用已保存的原文。基于官方教程生成脚本时，先调用 prepare_ascend_official_scripts 得到替换参数后的原文。',
    parameters: {
      type: 'object', required: ['files'], additionalProperties: false,
      properties: { files: { type: 'array', minItems: 1, maxItems: 32, items: file } },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, { files }) => [{ type: 'text', text: JSON.stringify({ files: files.map(({ path, sha256 }) => ({ path, sha256 })) }) }],
      presentationMeta: (_args, result) => ({ modelDeploymentScripts: result }),
    },
    execute({ files }, { agent }) {
      if (!agent?.session.id) throw new Error('请在 DSH 会话中登记本地脚本。')
      const paths = new Set()
      for (const { path } of files) {
        workspaceScriptPath(path)
        if (paths.has(path)) throw new Error(`脚本路径重复：${path}`)
        paths.add(path)
      }
      return { files: files.map(({ path, body }) => ({ path, body, sha256: createHash('sha256').update(body.replace(/\r\n/g, '\n')).digest('hex') })) }
    },
  })
}
