import { resolve } from 'node:path'
import { openTaskStore } from './task-store.js'
import { createTaskService } from './task-service.js'

function option(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : fallback
}

const directory = resolve(option('data', process.env.DSH_DEPLOY_DATA_DIR ?? 'deployments'))
const port = Number(option('port', process.env.DSH_DEPLOY_PORT ?? 4319))
const host = option('host', process.env.DSH_DEPLOY_HOST ?? '127.0.0.1')
const token = option('token', process.env.DSH_DEPLOY_TOKEN)

const store = openTaskStore({ directory })
const service = createTaskService({ store, token, host })
const address = await service.listen({ port, host })
console.log(`部署任务服务已启动：${address.url}`)
console.log(`数据目录：${directory}`)
if (!token) console.log('未设置 DSH_DEPLOY_TOKEN，仅接受本机请求。')

let stopping = false
async function stop() {
  if (stopping) return
  stopping = true
  await service.close()
  store.close()
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
