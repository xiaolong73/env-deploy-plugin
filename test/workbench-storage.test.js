import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createLocalTaskClient } from '../dsh/infrastructure/http/task-client.js'
import { createTaskRuntime } from '../dsh/infrastructure/http/task-service.js'
import { ownerResource } from '../dsh/infrastructure/http/workbench-access.js'
import { workbenchSessionResource } from '../dsh/infrastructure/http/workbench-session-resource.js'
import { workbenchTargetId } from '../dsh/infrastructure/ssh/ssh-workbench-store.js'
import { openTaskStore } from '../dsh/infrastructure/storage/task-store.js'
import { createWorkbenchService } from '../dsh/service/workbench-session.js'
import { registerDeploymentPreviewTool } from '../dsh/tools/deployment-preview.js'
import { registerMachineInfoTool } from '../dsh/tools/machine-info.js'
import { registerModelInfoTool } from '../dsh/tools/model-info.js'
import { registerSshLoginTool } from '../dsh/tools/ssh-login-tool.js'
import { registerSshExecTool } from '../dsh/tools/ssh-tools.js'

test('登记工具将机器和部署草稿按会话增量保存，重开存储后可恢复', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-workbench-'))
  const store = openTaskStore({ directory })
  const runtime = createTaskRuntime({ store, stream: () => assert.fail('此流程无需执行远端命令') })
  t.after(async () => {
    await runtime.close()
    store.close()
    await rm(directory, { recursive: true, force: true })
  })
  const request = createLocalTaskClient(runtime.dispatch)
  const workbench = createWorkbenchService(request)
  const ctx = { tools: { register: (spec) => spec } }
  const sessionId = 'workbench-session'
  const caller = { agent: { session: { id: sessionId } } }
  const record = registerMachineInfoTool(ctx, workbench.update)
  const selectModel = registerModelInfoTool(ctx, workbench.update)
  const preview = registerDeploymentPreviewTool(ctx, workbench.update)
  const initial = await record.execute({ machines: [{ target: 'node-a', role: 'prefill' }, { target: 'node-b' }] }, caller)
  const id = initial.machines[0].id
  assert.equal(initial.workbenchRevision, 1)
  assert.equal(await workbench.read('other-session'), null)

  const hostname = '192.0.2.10'
  const target = workbenchTargetId({ hostname, port: 22, username: 'ops' })
  const login = registerSshLoginTool(ctx, async ({ hostname, username, port }) => ({ id: target, target, address: hostname, username, port }), workbench.update)
  const connected = await login.execute({ machineId: id, hostname, username: 'ops', password: 'fixture-password' }, caller)
  assert.equal(connected.machines[0].machineId, id)
  assert.equal(connected.workbenchRevision, 2)

  await Promise.all([
    record.execute({ machines: [{ id, privateIp: '10.0.0.10', networkInterface: 'eth0' }] }, caller),
    record.execute({ machines: [{ target: 'node-a', npuCount: 8 }, { id: 'm-node-b', hostname: 'decode-1' }] }, caller),
  ])
  const latest = await workbench.read(sessionId)
  assert.deepEqual(latest.machines, {
    [id]: { id, target, address: hostname, username: 'ops', port: 22, role: 'prefill', privateIp: '10.0.0.10', networkInterface: 'eth0', npuCount: 8 },
    'm-node-b': { id: 'm-node-b', target: 'node-b', hostname: 'decode-1' },
  })
  assert.equal(latest.revision, 4)
  assert.equal((await record.execute({ machines: [{ id, npuCount: 8 }] }, caller)).workbenchRevision, 4)
  await assert.rejects(request(`/workbench-sessions/${sessionId}`, { method: 'PATCH', body: {
    expectedRevision: 3, patch: { machines: [{ id, npuCount: 2 }] },
  } }), { statusCode: 409 })
  await assert.rejects(workbench.update(sessionId, { machines: [{ id, npuCount: 2 }, { target: 'node-c', password: 'secret' }] }), { statusCode: 400 })
  assert.equal((await workbench.read(sessionId)).revision, 4)

  const route = 'ip -4 route get 10.24.0.1'
  const addresses = 'ip -br -4 addr show scope global'
  const outputs = new Map([
    [route, { exitCode: 0, stdout: '10.24.0.1 dev bond0 src 10.24.0.10 uid 1000\n    cache\n' }],
    [addresses, { exitCode: 0, stdout: 'lo UNKNOWN 127.0.0.1/8\neth1@if7 UP 172.16.0.10/24 192.0.2.10/24\n' }],
    ['ip route get 10.1.0.1', { exitCode: 2, stdout: '' }],
  ])
  const exec = registerSshExecTool(ctx, {
    listConnections: () => connected.machines,
    resolveTarget: async () => ({ hostname, user: 'ops', port: 22 }),
    async runDetailed(_target, command) { return { stderr: '', truncated: false, ...outputs.get(command) } },
  }, workbench.update)
  const unrelated = await exec.execute({ hostId: target, command: route }, { agent: { session: { id: 'other-session' } } })
  assert.equal(unrelated.success, true)
  assert.equal(unrelated.workbenchRevision, undefined)
  assert.equal(await workbench.read('other-session'), null)
  const observed = await exec.execute({ hostId: target, command: route }, caller)
  assert.equal(observed.workbenchRevision, 5)
  assert.equal(exec.output.presentationMeta({ hostId: target, command: route }, observed).modelDeploymentWorkbenchRevision, 5)
  assert.equal((await exec.execute({ hostId: target, command: addresses, stage: 'inspect' }, caller)).workbenchRevision, 6)
  assert.equal((await exec.execute({ hostId: target, command: route }, caller)).workbenchRevision, 6)
  assert.equal((await exec.execute({ hostId: target, command: 'ip route get 10.1.0.1' }, caller)).workbenchRevision, undefined)

  const model = { model: 'DeepSeek-Flash', tutorial: { title: '部署手册' } }
  await selectModel.execute(model, caller)
  await selectModel.execute({ model: model.model }, caller)
  const selection = { model: model.model, version: 'v0.30.0', section: 'a3' }
  const nodes = [{ target, role: 'prefill' }]
  await preview.execute({ ...selection, plan: { nodes } }, caller)
  await preview.execute({ ...selection, plan: { image: 'local:v1' } }, caller)

  const reopened = openTaskStore({ directory })
  try {
    const snapshot = reopened.getWorkbench(sessionId)
    assert.equal(snapshot.schemaVersion, 1)
    assert.equal(snapshot.revision, 9)
    assert.ok(snapshot.updatedAt)
    assert.deepEqual(snapshot.machines, { ...latest.machines, [id]: { ...latest.machines[id],
      privateIps: ['10.24.0.10', '172.16.0.10'], networkInterfaces: ['bond0', 'eth1'],
    } })
    assert.deepEqual(snapshot.model, model)
    assert.deepEqual(snapshot.draftPlan, { ...selection, plan: { nodes, links: [], image: 'local:v1' } })
    assert.equal(reopened.getWorkbench('other-session'), null)
    assert.ok(!JSON.stringify(snapshot).includes('fixture-password'))
    const resource = ownerResource({ admit: () => ({ rejection: 401 }) }, workbenchSessionResource(workbench.read))
    const url = `http://localhost/model-deployment/workbench-session?sessionId=${sessionId}`
    assert.equal((await resource(new Request(url))).status, 401)
    const owner = { principal: { kind: 'owner' } }
    const response = await resource(new Request(url), owner)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await response.json(), { snapshot })
    assert.equal((await resource(new Request(url, { method: 'PATCH' }), owner)).status, 405)
  } finally {
    reopened.close()
  }
})
