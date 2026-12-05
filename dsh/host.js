import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { loadAscendDocs } from './ascend-docs.js'
import { registerAscendTool } from './ascend-tool.js'
import { registerAscendMockTool } from './ascend-mock-tool.js'
import { registerAscendLogTool } from './ascend-log-tool.js'
import { registerScriptDeliveryTool } from './script-delivery.js'
import { registerMachineInfoTool } from './machine-info.js'
import { registerScriptPreviewTool } from './script-preview.js'
import { liveLogResponse, registerLogWatchTool, registerRealLogQuery } from './live-log-tools.js'

const route = '/model-deployment'
const dist = new URL('../dist/', import.meta.url)
const contentTypes = new Map([
  ['css', 'text/css; charset=utf-8'],
  ['js', 'text/javascript; charset=utf-8'],
])
const headers = {
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
}

export const name = 'model-deployment'
export const inject = ['webServer', 'skills', 'tools']

export async function apply(ctx) {
  const { lookupDeployment, officialResponse } = await loadAscendDocs()
  const assets = new Map()
  const entryFiles = [
    ['index.html', 'text/html; charset=utf-8'],
    ['favicon.png', 'image/png'],
  ]
  try {
    for (const file of await readdir(new URL('assets/', dist), { withFileTypes: true })) {
      const type = contentTypes.get(file.name.split('.').pop())
      if (file.isFile() && type) entryFiles.push([`assets/${file.name}`, type])
    }
    await Promise.all(entryFiles.map(async ([file, type]) => {
      const url = file === 'index.html' ? `${route}/` : `${route}/${file}`
      assets.set(url, { type, body: await readFile(new URL(file, dist)) })
    }))
  } catch (error) {
    throw new Error('模型部署前端产物加载失败。请安装 npm pack 生成的 .tgz。若通过本地链接加载插件，请在源码目录运行 npm run build。', { cause: error })
  }

  const { default: { registerSshService } } = await import('../dist/host/ssh.cjs')
  registerSshService(ctx)

  for (const name of ['vllm-ascend-deployment', 'vllm-ascend-log-diagnosis']) {
    const skillDirectory = new URL(`../skills/${name}/`, import.meta.url)
    const skillFile = new URL('SKILL.md', skillDirectory)
    const skill = await readFile(skillFile, 'utf8')
    const [, metadata, content] = skill.split(/^---\r?$/m)
    ctx.effect(() => ctx.skills.register({
      name,
      description: metadata.match(/^description: (.+)$/m)[1],
      content: content.trim(),
      path: fileURLToPath(skillFile),
      resourceBase: { kind: 'directory', path: fileURLToPath(skillDirectory) },
      source: 'runtime',
    }))
  }
  registerAscendTool(ctx, lookupDeployment)
  ctx.effect(() => registerAscendMockTool(ctx))
  ctx.effect(() => registerAscendLogTool(ctx))
  ctx.effect(() => registerMachineInfoTool(ctx))
  ctx.effect(() => registerScriptPreviewTool(ctx))
  ctx.effect(() => registerRealLogQuery(ctx))
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${route}/logs`, auth: 'required', resource: liveLogResponse }))
  ctx.inject(['approval'], (deliveryCtx) => {
    deliveryCtx.effect(() => registerLogWatchTool(deliveryCtx))
    deliveryCtx.effect(() => registerScriptDeliveryTool(deliveryCtx))
  })
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${route}/official`, auth: 'required', resource: officialResponse }))
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: route,
    // Only assets built from the mock UI are served here.
    auth: 'anonymous',
    async resource(request) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, HEAD' } })
      }
      const url = new URL(request.url)
      if (url.pathname === route) {
        return new Response(null, { status: 308, headers: { ...headers, location: `./model-deployment/${url.search}` } })
      }
      const asset = assets.get(url.pathname)
      if (!asset) return new Response(null, { status: 404, headers })
      return new Response(request.method === 'HEAD' ? null : asset.body, {
        headers: { ...headers, 'content-type': asset.type, 'content-length': String(asset.body.length) },
      })
    },
  }))
}
