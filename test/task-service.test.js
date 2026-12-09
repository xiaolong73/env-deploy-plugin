import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createLocalTaskClient } from '../dsh/infrastructure/http/task-client.js'
import { createTaskRuntime, createTaskService } from '../dsh/infrastructure/http/task-service.js'
import { openTaskStore } from '../dsh/infrastructure/storage/task-store.js'
import { createLogCollectors } from '../dsh/service/log-watch.js'
import { liveLogResponse, registerLogWatchTool, registerRealLogQuery } from '../dsh/tools/live-log-tools.js'

const token = 'test-token'
const unusedStream = () => assert.fail('此测试不应发起日志采集')

async function withService(run) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-task-service-'))
  const store = openTaskStore({ directory })
  const service = createTaskService({ store, token, stream: unusedStream, logger: { warn() {} } })
  const { url } = await service.listen({ port: 0 })
  const call = async (path, init = {}) => {
    const response = await fetch(`${url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...init.headers },
    })
    return { status: response.status, body: await response.json() }
  }
  try {
    await run({ call, store, service, url })
  } finally {
    await service.close()
    store.close()
    await rm(directory, { recursive: true, force: true })
  }
}

test('健康检查无需令牌', () => withService(async ({ url }) => {
  const response = await fetch(`${url}/health`)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true, contractVersion: 1 })
}))

test('缺少或错误令牌时拒绝访问', () => withService(async ({ url }) => {
  const missing = await fetch(`${url}/tasks/task-demo`)
  assert.equal(missing.status, 401)
  const wrong = await fetch(`${url}/tasks/task-demo`, { headers: { authorization: 'Bearer wrong' } })
  assert.equal(wrong.status, 401)
}))

test('创建、读取并按游标续读任务', () => withService(async ({ call }) => {
  const created = await call('/tasks', { method: 'POST', body: JSON.stringify({ mode: 'mock', model: 'DeepSeek-V4.1-Flash' }) })
  assert.equal(created.status, 201)
  const { id } = created.body.task
  assert.match(id, /^task-/)

  const first = await call(`/tasks/${id}`)
  assert.equal(first.status, 200)
  assert.equal(first.body.task.model, 'DeepSeek-V4.1-Flash')
  assert.equal(first.body.events.length, 1)

  await call(`/tasks/${id}/events`, { method: 'POST', body: JSON.stringify({ type: 'log/appended', data: { name: 'a.log' } }) })
  const resumed = await call(`/tasks/${id}?since=${first.body.cursor}`)
  assert.equal(resumed.body.events.length, 1)
  assert.equal(resumed.body.events[0].type, 'log/appended')
}))

test('重复任务 ID 返回 409', () => withService(async ({ call }) => {
  const body = JSON.stringify({ id: 'task-dup', mode: 'mock', model: 'm' })
  assert.equal((await call('/tasks', { method: 'POST', body })).status, 201)
  assert.equal((await call('/tasks', { method: 'POST', body })).status, 409)
}))

test('保存方案后确认绑定方案版本', () => withService(async ({ call }) => {
  const { body } = await call('/tasks', { method: 'POST', body: JSON.stringify({ mode: 'mock', model: 'm' }) })
  const id = body.task.id
  const plan = { model: 'm', scripts: [] }
  const saved = await call(`/tasks/${id}/plan`, { method: 'POST', body: JSON.stringify({ plan, expectedVersion: 1 }) })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.task.planVersion, 1)

  const approval = await call(`/tasks/${id}/approvals`, {
    method: 'POST', body: JSON.stringify({ step: 'prepare', planVersion: 1 }),
  })
  assert.equal(approval.status, 201)
  assert.equal(approval.body.approval.step, 'prepare')

  const stale = await call(`/tasks/${id}/approvals`, {
    method: 'POST', body: JSON.stringify({ step: 'execute', planVersion: 0 }),
  })
  assert.equal(stale.status, 409)
}))

test('创建任务可携带初始方案', () => withService(async ({ call }) => {
  const created = await call('/tasks', {
    method: 'POST', body: JSON.stringify({ mode: 'mock', model: 'm', plan: { model: 'm' } }),
  })
  assert.equal(created.status, 201)
  assert.equal(created.body.task.planVersion, 1)
  assert.deepEqual(created.body.task.plan, { model: 'm' })
}))

test('修改任务和保存方案必须携带版本前置条件', () => withService(async ({ call }) => {
  const { body } = await call('/tasks', { method: 'POST', body: JSON.stringify({ mode: 'mock', model: 'm' }) })
  const id = body.task.id
  const patch = await call(`/tasks/${id}`, { method: 'PATCH', body: JSON.stringify({ status: 'running' }) })
  assert.equal(patch.status, 428)
  const plan = await call(`/tasks/${id}/plan`, { method: 'POST', body: JSON.stringify({ plan: { model: 'm' } }) })
  assert.equal(plan.status, 428)
  assert.equal((await call(`/tasks/${id}`, { method: 'PATCH', body: JSON.stringify({ expectedVersion: 1, status: 'running' }) })).status, 200)
}))

test('并发写入返回 409，未知接口返回 404', () => withService(async ({ call }) => {
  const { body } = await call('/tasks', { method: 'POST', body: JSON.stringify({ mode: 'mock', model: 'm' }) })
  const id = body.task.id
  const first = await call(`/tasks/${id}`, { method: 'PATCH', body: JSON.stringify({ expectedVersion: 1, status: 'running' }) })
  assert.equal(first.status, 200)
  const stale = await call(`/tasks/${id}`, { method: 'PATCH', body: JSON.stringify({ expectedVersion: 1, status: 'succeeded' }) })
  assert.equal(stale.status, 409)
  assert.match(stale.body.error, /重新读取/)

  assert.equal((await call('/tasks/task-missing')).status, 404)
  assert.equal((await call(`/tasks/${id}/unknown`, { method: 'POST', body: '{}' })).status, 404)
}))

test('非回环地址必须配置令牌', async () => {
  const store = { createTask() {}, snapshot() {} }
  assert.throws(() => createTaskService({ store, token: '', host: '0.0.0.0' }), /DSH_DEPLOY_TOKEN/)
  const service = createTaskService({ store, token: '', host: '127.0.0.1', stream: unusedStream, logger: { warn() {} } })
  await assert.rejects(() => service.listen({ port: 0, host: '0.0.0.0' }), /DSH_DEPLOY_TOKEN/)
})

test('日志采集记录 SSH 流打开失败，并能停止重连', () => {
  const logs = []
  let attempts = 0
  const collectors = createLogCollectors({
    logCheckpoint: () => undefined,
    appendLogRecord: (_taskId, log) => logs.push(log),
  }, () => {
    attempts++
    throw new Error('ssh2 不可用，请检查插件的 ssh2 依赖。')
  })
  const watch = { taskId: 'task-test', sources: [{ target: 'node', kind: 'docker', name: 'api' }] }
  collectors.start(watch)
  assert.equal(attempts, 1)
  assert.deepEqual(logs.map(({ level }) => level), ['ERROR', 'WARN'])
  collectors.close()
  collectors.start(watch)
  assert.equal(attempts, 2)
  collectors.close()
})

test('内置服务无需监听端口，Host 重启后恢复已登记的采集任务', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-embedded-tasks-'))
  const processes = []
  const stream = (target) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), kill() { this.stopped = true },
    })
    processes.push({ child, target })
    return child
  }
  let store, runtime
  function start() {
    store = openTaskStore({ directory })
    runtime = createTaskRuntime({ store, stream })
    runtime.resume()
    return createLocalTaskClient(runtime.dispatch)
  }
  const ctx = { tools: { register: (tool) => tool }, approval: { request: async () => 'allowed-once' } }
  const exec = { agent: { session: { id: 'session-local' } } }
  try {
    const service = start()
    const { task } = await service('/tasks', { body: { mode: 'mock', model: 'm' } })
    const watch = registerLogWatchTool(ctx, service)
    const { taskId, viewKey } = await watch.execute({
      action: 'start', model: 'm', sources: [{ target: 'ssh-node', componentId: 'prefill', kind: 'docker', name: 'vllm' }],
    }, exec)
    assert.equal(processes[0].target, 'ssh-node')
    processes[0].child.stdout.write('2026-01-01T01:02:03.001000000Z INFO first line\n')
    await runtime.close()
    assert.equal(processes[0].child.stopped, true)
    await assert.rejects(service('/health'), { statusCode: 503 })
    store.close()

    const reopened = start()
    assert.equal((await reopened(`/tasks/${task.id}`)).task.model, 'm')
    assert.equal(processes.length, 2)
    const response = await liveLogResponse(new Request(`http://test/logs?taskId=${taskId}`, { headers: { 'x-log-view': viewKey } }), reopened)
    assert.equal(response.status, 200)
    const { logs, active } = await response.json()
    assert.equal(active, true)
    assert.equal(logs[0].message, 'INFO first line')
    await registerLogWatchTool(ctx, reopened).execute({ action: 'stop', taskId }, exec)
    assert.equal(processes[1].child.stopped, true)
  } finally {
    await runtime?.close()
    store?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('内置服务恢复跨会话日志订阅时按已解析的 SSH 身份复用跟读', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-shared-log-watch-'))
  const store = openTaskStore({ directory })
  const streams = []
  const stream = (target, command, options) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(),
      kill() { this.stopped = true },
    })
    streams.push({ target, command, options, child })
    return child
  }
  const targetKey = (target, { port = 22 } = {}) => JSON.stringify([
    'ops', target === 'node-alias' ? 'node.test' : target, port, 'credential-ref',
  ])
  const source = (target) => ({ target, machineId: target, componentId: 'api', kind: 'file', name: '/var/log/api.log' })
  let runtime
  try {
    const first = store.createTask({ model: 'm', mode: 'real', logWatch: { owner: 'a', sources: [source('node-alias')] } })
    const second = store.createTask({ model: 'm', mode: 'real', logWatch: { owner: 'b', sources: [source('node.test')] } })
    runtime = createTaskRuntime({ store, stream, targetKey })
    runtime.resume()
    assert.equal(streams.length, 1)
    assert.equal(streams[0].options.purpose, 'log')
    const service = createLocalTaskClient(runtime.dispatch)
    const a = store.logView(first.id, 'a')
    const b = store.logView(second.id, 'b')
    streams[0].child.stdout.write('first shared line\n')
    assert.throws(() => store.readLogRecords(second.id, a.viewKey), /日志|授权/)
    assert.equal(store.readLogRecords(first.id, a.viewKey).logs[0].message, 'first shared line')
    assert.equal(store.readLogRecords(second.id, b.viewKey).logs[0].message, 'first shared line')
    await service(`/tasks/${first.id}/stop-log-watch`, { body: { owner: 'a' } })
    assert.equal(streams[0].child.stopped, undefined)
    streams[0].child.stdout.write('only active task gets this\n')
    assert.equal(store.readLogRecords(first.id, a.viewKey).logs.length, 1)
    assert.equal(store.readLogRecords(second.id, b.viewKey).logs.length, 2)
    await service(`/tasks/${second.id}/stop-log-watch`, { body: { owner: 'b' } })
    assert.equal(streams[0].child.stopped, true)
  } finally {
    await runtime?.close()
    store.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('多机采集、工作台续读、诊断补查及停止后的归档', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-log-watch-'))
  const store = openTaskStore({ directory })
  const processes = []
  const stream = (target, args) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() {} })
    processes.push({ child, target, args })
    return child
  }
  const service = createTaskService({ store, token, stream })
  const { url } = await service.listen({ port: 0 })
  const previous = [process.env.DSH_DEPLOY_SERVICE_URL, process.env.DSH_DEPLOY_TOKEN]
  process.env.DSH_DEPLOY_SERVICE_URL = url
  process.env.DSH_DEPLOY_TOKEN = token
  const ctx = { tools: { register: (tool) => tool }, approval: { request: async () => 'allowed-once' } }
  const watch = registerLogWatchTool(ctx)
  const query = registerRealLogQuery(ctx)
  const exec = { agent: { session: { id: 'session-a' } } }
  try {
    const sources = [
      { target: 'node-a', componentId: 'prefill', kind: 'docker', name: 'p' },
      { target: 'node-b', componentId: 'decode', kind: 'file', name: '/var/log/decode.log' },
    ]
    await assert.rejects(watch.execute({ action: 'start', model: 'm', sources: [{ ...sources[0], name: 'a; touch x' }] }, exec))
    const view = await watch.execute({ action: 'start', model: 'm', sources }, exec)
    const { taskId, viewKey } = view
    assert.equal(processes.length, 2)
    assert.deepEqual(processes.map(({ target }) => target), ['node-a', 'node-b'])
    assert(!watch.output.render({}, view)[0].text.includes(viewKey))
    const read = async (params = '', key = viewKey) => {
      const result = await liveLogResponse(new Request(`http://test/logs?taskId=${taskId}&${params}`, { headers: { 'x-log-view': key } }))
      return { status: result.status, ...await result.json() }
    }
    processes[0].child.stdout.write('2026-01-01T01:02:03.001000000Z INFO request_id=req-1 中文\n')
    const first = await read()
    assert.equal(first.logs[0].machineId, 'node-a')
    processes[1].child.stdout.write('ERROR request_id=req-1 password=secret123\n')
    processes[1].child.stdout.write('  堆栈下一行\n')
    const next = await read(`after=${first.cursor}`)
    assert.equal(next.logs.length, 2)
    assert.equal(next.logs[0].machineId, 'node-b')
    assert.match(next.logs[0].message, /REDACTED/)
    assert(!next.logs[0].message.includes('secret123'))
    assert.equal(next.logs[1].message, '  堆栈下一行')
    assert.equal((await read(`before=${next.first}&limit=1`)).logs[0].id, first.logs[0].id)
    assert.equal((await read('', 'invalid')).status, 404)
    assert.equal((await query.execute({ taskId, requestId: 'req-1' }, exec)).logs.length, 2)
    assert.equal((await query.execute({ taskId, machineId: 'node-b', requestId: 'req-1' }, exec)).logs.length, 1)
    await assert.rejects(query.execute({ taskId }, { agent: { session: { id: 'session-b' } } }), /当前会话/)
    processes[0].child.emit('close', 255)
    await new Promise((resolve) => setTimeout(resolve, 1100))
    assert(processes[2].args.includes('--since'))
    processes[2].child.stdout.write('2026-01-01T01:02:03.001000000Z INFO request_id=req-1 中文\n')
    processes[2].child.stdout.write('2026-01-01T01:02:03.002000000Z INFO request_id=req-2 恢复\n')
    assert.equal((await query.execute({ taskId, requestId: 'req-1' }, exec)).logs.length, 2)
    assert.equal((await query.execute({ taskId, requestId: 'req-2' }, exec)).logs.length, 1)
    await watch.execute({ action: 'stop', taskId }, exec)
    assert.equal((await read()).active, false)
    const reopened = openTaskStore({ directory })
    try {
      assert.equal(reopened.logView(taskId, 'session-a').viewKey, viewKey)
      assert.equal(reopened.activeLogWatches().length, 0)
      assert.equal(reopened.readLogRecords(taskId, viewKey, { requestId: 'req-1' }).logs.length, 2)
    } finally { reopened.close() }
  } finally {
    for (const [i, key] of ['DSH_DEPLOY_SERVICE_URL', 'DSH_DEPLOY_TOKEN'].entries()) {
      if (previous[i] === undefined) delete process.env[key]
      else process.env[key] = previous[i]
    }
    await service.close()
    store.close()
    await rm(directory, { recursive: true, force: true })
  }
})
