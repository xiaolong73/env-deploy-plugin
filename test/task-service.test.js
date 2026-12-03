import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createTaskService } from '../dsh/task-service.js'
import { openTaskStore } from '../dsh/task-store.js'

const token = 'test-token'

async function withService(run) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-task-service-'))
  const store = openTaskStore({ directory })
  const service = createTaskService({ store, token, logger: { warn() {} } })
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
  const service = createTaskService({ store, token: '', host: '127.0.0.1', logger: { warn() {} } })
  await assert.rejects(() => service.listen({ port: 0, host: '0.0.0.0' }), /DSH_DEPLOY_TOKEN/)
})
