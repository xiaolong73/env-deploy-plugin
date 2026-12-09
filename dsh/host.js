import { readFile, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadAscendDocs } from './infrastructure/docs/ascend-docs.js'
import { createOfficialSnapshotLookup } from './infrastructure/docs/official-snapshot.js'
import { registerAscendTool } from './tools/ascend-tool.js'
import { registerOfficialScriptTool } from './tools/official-script-tool.js'
import { registerAscendMockTool } from './tools/ascend-mock-tool.js'
import { registerAscendLogTool } from './tools/ascend-log-tool.js'
import { registerSshScpTool } from './tools/ssh-scp.js'
import { createScriptRuns } from './service/script-runs.js'
import { registerScriptRunTool } from './tools/script-run-tool.js'
import { registerSingleNodeDeployTool } from './tools/single-node-deploy.js'
import { createSingleNodeDeploymentService } from './service/single-node-deployment.js'
import { deploymentRunsResource } from './infrastructure/http/single-node-run-view.js'
import { registerMachineConnectionsTool, registerMachineInfoTool } from './tools/machine-info.js'
import { registerModelInfoTool } from './tools/model-info.js'
import { createDeploymentTaskService } from './service/deployment-task.js'
import { createWorkbenchService } from './service/workbench-session.js'
import { workbenchSessionResource } from './infrastructure/http/workbench-session-resource.js'
import { redeploymentResource } from './infrastructure/http/redeployment-resource.js'
import { createLocalTaskClient, requestTaskService } from './infrastructure/http/task-client.js'
import { createTaskRuntime } from './infrastructure/http/task-service.js'
import { registerDeploymentTaskTool } from './tools/deployment-task-tool.js'
import { registerInferenceVerificationTool } from './tools/inference-verification-tool.js'
import { registerDeploymentPreviewTool } from './tools/deployment-preview.js'
import { createMetricsSampler } from './service/metrics-sampler.js'
import { metricsResource } from './infrastructure/http/metrics-resource.js'
import { sshConnectionsResource } from './infrastructure/http/ssh-connections-resource.js'
import { ownerResource } from './infrastructure/http/workbench-access.js'
import { createSshService } from './infrastructure/ssh/ssh-service.js'
import { registerSshLoginTool } from './tools/ssh-login-tool.js'
import { registerSshExecTool } from './tools/ssh-tools.js'
import { registerScriptPreviewTool } from './tools/script-preview.js'
import { liveLogResponse, registerLogWatchTool, registerRealLogQuery } from './tools/live-log-tools.js'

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
export const inject = ['webServer', 'connection', 'skills', 'tools', 'workingDirectory']

async function setupTaskClient(ctx, { stream, targetKey }) {
  if (process.env.DSH_DEPLOY_SERVICE_URL || process.env.DSH_DEPLOY_PORT) return requestTaskService

  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const directory = resolve(process.env.DSH_DEPLOY_DATA_DIR || join(dshHome, 'model-deployment', 'tasks'))
  let store, runtime
  try {
    const { openTaskStore } = await import('./infrastructure/storage/task-store.js')
    store = openTaskStore({ directory })
    runtime = createTaskRuntime({ store, stream, targetKey })
    runtime.resume()
  } catch (cause) {
    await runtime?.close()
    store?.close()
    console.warn('模型部署任务服务启动失败。', cause)
    return async () => {
      throw Object.assign(new Error('无法启动内置任务服务，请检查 DSH_DEPLOY_DATA_DIR 和 DSH 运行时。', { cause }), { statusCode: 503 })
    }
  }
  ctx.effect(() => () => runtime.close().finally(store.close))
  return createLocalTaskClient(runtime.dispatch)
}

export async function apply(ctx) {
  const { lookupDeployment, officialResponse, parseTutorialHtml } = await loadAscendDocs()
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

  // 构建号：前端据此更换 iframe 地址，插件重建后无需手工刷新页面。
  const build = (entryFiles.find(([file]) => file.startsWith('assets/') && file.endsWith('.js'))?.[0] ?? 'dev')
    .replace(/^assets\//, '').replace(/\.js$/, '').replace(/[^\w-]/g, '') || 'dev'
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: `${route}/version`, auth: 'anonymous',
    resource: () => Response.json({ build }, { headers: { 'cache-control': 'no-store' } }),
  }))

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
  const ssh = await createSshService()
  ctx.effect(() => () => ssh.dispose())
  const { dispose: _dispose, listConnections, registerConnection, ...sshOperations } = ssh
  ctx.provide('modelDeploymentSsh', Object.freeze(sshOperations))
  const metrics = createMetricsSampler({ run: ssh.run })
  ctx.effect(() => () => metrics.clear())
  registerAscendTool(ctx, lookupDeployment)
  ctx.effect(() => registerOfficialScriptTool(ctx, lookupDeployment))
  const taskClient = await setupTaskClient(ctx, ssh)
  const workbench = createWorkbenchService(taskClient)
  const deploymentTasks = createDeploymentTaskService({ request: taskClient, lookup: lookupDeployment, lookupSnapshot: createOfficialSnapshotLookup(parseTutorialHtml) })
  ctx.effect(() => registerSshLoginTool(ctx, registerConnection, workbench.update))
  ctx.effect(() => registerModelInfoTool(ctx, workbench.update, deploymentTasks.ensure))
  ctx.effect(() => registerDeploymentPreviewTool(ctx, workbench.update))
  ctx.effect(() => registerAscendMockTool(ctx))
  ctx.effect(() => registerAscendLogTool(ctx))
  ctx.effect(() => registerMachineInfoTool(ctx, workbench.update))
  ctx.effect(() => registerMachineConnectionsTool(ctx, listConnections))
  ctx.effect(() => registerScriptPreviewTool(ctx))
  ctx.effect(() => registerRealLogQuery(ctx, taskClient))
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${route}/logs`, auth: 'required', resource: (request) => liveLogResponse(request, taskClient) }))
  const scriptRuns = createScriptRuns({ launch: ssh.stream })
  ctx.effect(() => () => scriptRuns.dispose())
  const jobs = createSingleNodeDeploymentService({ ssh })
  ctx.effect(() => () => jobs.dispose())
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${route}/runs`, auth: 'required', resource: deploymentRunsResource(scriptRuns, jobs) }))
  ctx.effect(() => registerSshExecTool(ctx, ssh, workbench.update))
  ctx.effect(() => registerSshScpTool(ctx, { upload: ssh.upload, download: ssh.download, resolveTarget: ssh.resolveTarget, inspectRemoteFiles: ssh.inspectRemoteFiles }, deploymentTasks))
  ctx.effect(() => registerScriptRunTool(ctx, scriptRuns, deploymentTasks, ssh.resolveTarget))
  ctx.effect(() => registerSingleNodeDeployTool(ctx, { ssh, jobs }))
  ctx.effect(() => registerDeploymentTaskTool(ctx, deploymentTasks))
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: `${route}/redeployment`, auth: 'required',
    resource: ownerResource(ctx.connection, redeploymentResource(deploymentTasks)),
  }))
  ctx.effect(() => registerInferenceVerificationTool(ctx, ssh))
  ctx.effect(() => registerLogWatchTool(ctx, taskClient))
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${route}/official`, auth: 'required', resource: officialResponse }))
  // 监控页按需采样：只读执行，短 TTL 缓存，需要登录会话。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: `${route}/metrics`, auth: 'required',
    resource: ownerResource(ctx.connection, metricsResource(metrics)),
  }))
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: `${route}/ssh-connections`, auth: 'required',
    resource: ownerResource(ctx.connection, sshConnectionsResource(listConnections)),
  }))
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: `${route}/workbench-session`, auth: 'required',
    resource: ownerResource(ctx.connection, workbenchSessionResource(workbench.read)),
  }))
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
