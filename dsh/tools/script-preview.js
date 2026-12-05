import { createHash } from 'node:crypto'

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
    description: '把当前会话已保存到工作区的脚本和配置同步到右侧工作台「脚本」页。提交本次新增或修改的文件，按工作区相对路径保留历史版本，正文使用保存后的原文且不包含凭据。',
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
        if (/[\\:\x00-\x1f]/.test(path) || path.split('/').some((part) => !part || part === '.' || part === '..')) {
          throw new Error('请使用工作区相对路径，例如 deploy/start.sh。')
        }
        if (paths.has(path)) throw new Error(`脚本路径重复：${path}`)
        paths.add(path)
      }
      return { files: files.map(({ path, body }) => ({ path, body, sha256: createHash('sha256').update(body.replace(/\r\n/g, '\n')).digest('hex') })) }
    },
  })
}
