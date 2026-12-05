import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { validateTaskSnapshot } from '../dsh/domain/contract.js'
import { openTaskStore } from '../dsh/infrastructure/storage/task-store.js'

const plan = {
  model: 'DeepSeek-V4.1-Flash',
  version: 'v1',
  topology: '1P1D',
  scripts: [{ name: 'prepare.sh', body: 'echo prepare' }],
}

async function withStore(run) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-task-store-'))
  const store = openTaskStore({ directory })
  try {
    await run(store, directory)
  } finally {
    store.close()
    await rm(directory, { recursive: true, force: true })
  }
}

test('创建任务时同步保存初始方案', () => withStore(async (store) => {
  const task = store.createTask({ mode: 'mock', model: 'm', plan })
  assert.equal(task.planVersion, 1)
  assert.deepEqual(task.plan, plan)
  assert.deepEqual(await store.planFile(task.id), plan)
  assert.deepEqual(store.snapshot(task.id).events.map(({ type }) => type), ['task/created', 'plan/saved'])
  assert.throws(() => store.createTask({ id: 'task-bad', mode: 'mock', model: 'm', planVersion: 1 }), /没有方案/)
  assert.throws(() => store.createTask({ id: 'task-bad2', mode: 'mock', model: 'm', plan, planVersion: 0 }), /大于 0/)
}))

test('创建任务并返回符合契约的快照', () => withStore(async (store, directory) => {
  const task = store.createTask({ mode: 'mock', model: 'DeepSeek-V4.1-Flash' })
  assert.equal(task.status, 'planning')
  assert.equal(task.planVersion, 0)
  assert.equal(task.version, 1)
  assert.deepEqual(validateTaskSnapshot(task), [])
  assert.equal(store.getTask(task.id).id, task.id)
  assert.equal(store.taskDirectory(task.id), join(directory, 'deployments', task.id))

  const snapshot = store.snapshot(task.id)
  assert.equal(snapshot.contractVersion, 1)
  assert.deepEqual(snapshot.events.map(({ type }) => type), ['task/created'])
  assert.equal(snapshot.cursor, snapshot.latestSeq)
  assert.equal(snapshot.events[0].contractVersion, 1)
}))

test('保存方案写入任务目录并递增方案版本', () => withStore(async (store, directory) => {
  const task = store.createTask({ mode: 'mock', model: 'DeepSeek-V4.1-Flash' })
  const updated = await store.savePlan(task.id, plan)
  assert.equal(updated.planVersion, 1)
  assert.equal(updated.version, 2)
  assert.deepEqual(updated.plan, plan)
  assert.deepEqual(await store.planFile(task.id), plan)
  const onDisk = JSON.parse(await readFile(join(directory, 'deployments', task.id, 'plan.json'), 'utf8'))
  assert.deepEqual(onDisk, plan)
  assert.ok(store.snapshot(task.id).events.some(({ type, data }) => type === 'plan/saved' && data.planVersion === 1))
}))

test('方案版本冲突不覆盖已保存方案', () => withStore(async (store) => {
  const task = store.createTask({ mode: 'mock', model: 'm' })
  await store.savePlan(task.id, plan, { expectedVersion: 1 })
  await assert.rejects(
    () => store.savePlan(task.id, { ...plan, topology: '2P2D' }, { expectedVersion: 1 }),
    /重新读取/,
  )
  const current = store.getTask(task.id)
  assert.equal(current.planVersion, 1)
  assert.equal(current.plan.topology, '1P1D')
  assert.deepEqual(await store.planFile(task.id), plan)
}))

test('版本不符时拒绝覆盖', () => withStore(async (store) => {
  const task = store.createTask({ mode: 'mock', model: 'm' })
  const running = store.updateTask(task.id, { expectedVersion: 1, status: 'running' })
  assert.equal(running.status, 'running')
  assert.throws(
    () => store.updateTask(task.id, { expectedVersion: 1, status: 'succeeded' }),
    /重新读取/,
  )
  assert.equal(store.getTask(task.id).version, 2)
}))

test('拒绝不合法的状态迁移', () => withStore(async (store) => {
  const task = store.createTask({ mode: 'mock', model: 'm' })
  assert.throws(() => store.updateTask(task.id, { expectedVersion: 1, status: 'succeeded' }), /不能从 planning/)
  assert.throws(() => store.updateTask(task.id, { expectedVersion: 1, runtime: [] }), /runtime/)
  assert.equal(store.getTask(task.id).status, 'planning')
}))

test('拒绝不合法的任务 ID 与模式', () => withStore(async (store) => {
  assert.throws(() => store.createTask({ id: 'Task Demo', mode: 'mock', model: 'm' }), /任务 ID/)
  assert.throws(() => store.createTask({ mode: 'demo', model: 'm' }), /任务模式/)
  assert.throws(() => store.createTask({ mode: 'mock', model: ' ' }), /模型 ID/)
  store.createTask({ id: 'task-dup', mode: 'mock', model: 'm' })
  assert.throws(() => store.createTask({ id: 'task-dup', mode: 'mock', model: 'm' }), /已存在/)
}))

test('确认绑定当前方案版本和脚本摘要', () => withStore(async (store) => {
  const task = store.createTask({ mode: 'mock', model: 'm' })
  await store.savePlan(task.id, plan)
  assert.throws(() => store.recordApproval(task.id, { step: 'prepare', planVersion: 0 }), /方案版本与当前方案不一致/)
  const { digest } = await store.saveScripts(task.id, plan.scripts.map(({ name, body }) => ({ name, body })))
  const approval = store.recordApproval(task.id, { step: 'prepare', planVersion: 1, scriptDigest: digest })
  assert.equal(approval.step, 'prepare')
  assert.equal(approval.scriptDigest, digest)
  assert.deepEqual(store.listApprovals(task.id).map(({ step }) => step), ['prepare'])
  assert.throws(() => store.recordApproval(task.id, { step: 'deploy', planVersion: 1 }), /未知确认步骤/)
}))

test('执行确认必须绑定当前脚本摘要并锁定脚本', () => withStore(async (store) => {
  const task = store.createTask({ mode: 'mock', model: 'm' })
  await store.savePlan(task.id, plan)
  assert.throws(() => store.recordApproval(task.id, { step: 'execute', planVersion: 1 }), /需要先保存/)
  const { digest, planVersion, directory } = await store.saveScripts(task.id, plan.scripts.map(({ name, body }) => ({ name, body })))
  assert.equal(planVersion, 1)
  assert.match(directory, /scripts[\\/]v1-[a-f0-9]{12}$/)
  assert.throws(() => store.recordApproval(task.id, { step: 'execute', planVersion: 1 }), /绑定当前脚本/)
  assert.throws(() => store.recordApproval(task.id, {
    step: 'execute', planVersion: 1, scriptDigest: 'a'.repeat(64),
  }), /摘要与当前保存的脚本不一致/)
  const approval = store.recordApproval(task.id, { step: 'execute', planVersion: 1, scriptDigest: digest })
  assert.equal(approval.scriptDigest, digest)
  await assert.rejects(
    () => store.saveScripts(task.id, [{ name: 'prepare.sh', body: 'echo changed\n' }]),
    /执行确认后不能替换/,
  )
}))

test('方案升级后旧脚本不能用于新版本确认', () => withStore(async (store) => {
  const task = store.createTask({ mode: 'mock', model: 'm' })
  await store.savePlan(task.id, plan)
  const { digest } = await store.saveScripts(task.id, plan.scripts.map(({ name, body }) => ({ name, body })))
  await store.savePlan(task.id, { ...plan, version: 'v2' })
  assert.throws(() => store.recordApproval(task.id, {
    step: 'execute', planVersion: 2, scriptDigest: digest,
  }), /尚未保存本次部署脚本/)
  const next = await store.saveScripts(task.id, plan.scripts.map(({ name, body }) => ({ name, body })))
  assert.equal(next.planVersion, 2)
  assert.doesNotThrow(() => store.recordApproval(task.id, {
    step: 'execute', planVersion: 2, scriptDigest: next.digest,
  }))
}))

test('执行确认后完成的脚本发布必须失败', () => withStore(async (store) => {
  const task = store.createTask({ mode: 'mock', model: 'm' })
  await store.savePlan(task.id, plan)
  const first = await store.saveScripts(task.id, [{ name: 'prepare.sh', body: 'echo A\n' }])
  await assert.rejects(
    store.saveScripts(task.id, [{ name: 'prepare.sh', body: 'echo B\n' }], {
      beforePublish: async () => {
        store.recordApproval(task.id, { step: 'execute', planVersion: 1, scriptDigest: first.digest })
      },
    }),
    /执行确认后不能替换/,
  )
  const latest = store.latestScripts(task.id)
  assert.equal(latest.digest, first.digest)
  assert.equal(latest.directory, first.directory)
  assert.equal(await readFile(join(first.directory, 'prepare.sh'), 'utf8'), 'echo A\n')
  const entries = await readdir(join(store.taskDirectory(task.id), 'scripts'))
  assert.equal(entries.some((name) => name.startsWith('.pending-')), false)
}))

test('两个连接共享存储时确认后完成的发布也失败', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-task-race-'))
  const writer = openTaskStore({ directory })
  const publisher = openTaskStore({ directory })
  try {
    const task = writer.createTask({ mode: 'mock', model: 'm' })
    await writer.savePlan(task.id, plan)
    const first = await writer.saveScripts(task.id, [{ name: 'prepare.sh', body: 'echo A\n' }])
    await assert.rejects(
      publisher.saveScripts(task.id, [{ name: 'prepare.sh', body: 'echo B\n' }], {
        beforePublish: async () => {
          writer.recordApproval(task.id, { step: 'execute', planVersion: 1, scriptDigest: first.digest })
        },
      }),
      /执行确认后不能替换/,
    )
    assert.equal(writer.latestScripts(task.id).digest, first.digest)
    assert.equal(publisher.latestScripts(task.id).digest, first.digest)
    assert.equal(await readFile(join(first.directory, 'prepare.sh'), 'utf8'), 'echo A\n')
  } finally {
    writer.close()
    publisher.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('保存脚本期间方案更新则拒绝发布', () => withStore(async (store) => {
  const task = store.createTask({ mode: 'mock', model: 'm' })
  await store.savePlan(task.id, plan)
  await assert.rejects(
    store.saveScripts(task.id, [{ name: 'prepare.sh', body: 'echo A\n' }], {
      beforePublish: async () => {
        await store.savePlan(task.id, { ...plan, version: 'v2' })
      },
    }),
    /方案已更新/,
  )
  assert.equal(store.latestScripts(task.id), undefined)
}))

test('执行确认核对磁盘上的脚本内容', () => withStore(async (store) => {
  const task = store.createTask({ mode: 'mock', model: 'm' })
  await store.savePlan(task.id, plan)
  const saved = await store.saveScripts(task.id, [{ name: 'prepare.sh', body: 'echo A\n' }])
  await writeFile(join(saved.directory, 'prepare.sh'), 'tampered\n')
  assert.throws(() => store.recordApproval(task.id, {
    step: 'execute', planVersion: 1, scriptDigest: saved.digest,
  }), /文件内容与保存记录不一致/)
}))

test('重试保存不覆盖已发布目录', () => withStore(async (store) => {
  const task = store.createTask({ mode: 'mock', model: 'm' })
  const first = await store.saveScripts(task.id, [{ name: 'prepare.sh', body: 'echo A\n' }])
  await writeFile(join(first.directory, 'prepare.sh'), 'sentinel\n')
  const retry = await store.saveScripts(task.id, [{ name: 'prepare.sh', body: 'echo A\n' }])
  assert.equal(retry.directory, first.directory)
  assert.equal(await readFile(join(first.directory, 'prepare.sh'), 'utf8'), 'sentinel\n')
}))

test('脚本摘要稳定且随内容变化', () => withStore(async (store) => {
  const task = store.createTask({ mode: 'mock', model: 'm' })
  const files = [{ name: 'prepare.sh', body: 'echo one\n' }]
  const first = await store.saveScripts(task.id, files)
  const second = await store.saveScripts(task.id, files)
  assert.equal(first.digest, second.digest)
  assert.match(first.digest, /^[a-f0-9]{64}$/)
  assert.match(first.directory, /scripts[\\/]v0-[a-f0-9]{12}$/)
  assert.equal(first.directory, second.directory)
  assert.equal(first.planVersion, 0)
  assert.equal(first.files[0].bytes, Buffer.byteLength('echo one\n'))
  const changed = await store.saveScripts(task.id, [{ name: 'prepare.sh', body: 'echo two\n' }])
  assert.notEqual(changed.digest, first.digest)
  assert.notEqual(changed.directory, first.directory)
  await assert.rejects(() => store.saveScripts(task.id, [{ name: '../escape.sh', body: 'x' }]), /脚本文件名/)
}))

test('运行态与步骤变化推进事件游标', () => withStore(async (store) => {
  const task = store.createTask({ mode: 'mock', model: 'm' })
  const cursor = store.snapshot(task.id).cursor
  store.updateTask(task.id, { expectedVersion: 1, runtime: { statusLabel: '准备资源' } })
  let events = store.snapshot(task.id, { since: cursor }).events
  assert.deepEqual(events.map(({ type }) => type), ['task/updated'])
  assert.deepEqual(events[0].data.fields, ['runtime'])

  store.updateTask(task.id, { expectedVersion: 2, stepStatuses: { inspect: 'success' } })
  events = store.snapshot(task.id, { since: cursor }).events
  assert.deepEqual(events.at(-1).data.fields, ['stepStatuses'])
  assert.deepEqual(events.at(-1).data.stepStatuses, { inspect: 'success' })

  store.updateTask(task.id, { expectedVersion: 3, runtime: { statusLabel: '准备资源' } })
  const unchanged = store.snapshot(task.id, { since: cursor }).events
  assert.equal(unchanged.length, events.length)
  assert.equal(unchanged.at(-1).data.fields.includes('runtime'), false)
}))

test('日志按任务目录追加并记录事件', () => withStore(async (store) => {
  const task = store.createTask({ mode: 'mock', model: 'm' })
  await store.appendLog(task.id, 'prefill.log', 'line one\n')
  const result = await store.appendLog(task.id, 'prefill.log', 'line two\n')
  assert.equal(await readFile(result.path, 'utf8'), 'line one\nline two\n')
  assert.ok(store.snapshot(task.id).events.some(({ type }) => type === 'log/appended'))
  await assert.rejects(() => store.appendLog(task.id, 'prefill.txt', 'x'), /\.log/)
}))

test('重连后从游标续读，不重复返回历史事件', () => withStore(async (store, directory) => {
  const task = store.createTask({ mode: 'mock', model: 'm' })
  store.addEvent(task.id, { type: 'log/appended', data: { name: 'a.log' } })
  const first = store.snapshot(task.id)
  assert.equal(first.events.length, 2)

  store.close()
  const reopened = openTaskStore({ directory })
  try {
    const resumed = reopened.snapshot(task.id, { since: first.cursor })
    assert.deepEqual(resumed.events, [])
    assert.equal(resumed.cursor, first.cursor)

    reopened.addEvent(task.id, { type: 'log/appended', data: { name: 'b.log' } })
    const next = reopened.snapshot(task.id, { since: first.cursor })
    assert.equal(next.events.length, 1)
    assert.equal(next.events[0].seq, first.cursor + 1)
    assert.equal(next.cursor, next.events[0].seq)
  } finally {
    reopened.close()
  }
}))

test('游标超出最新事件时回到最新序号', () => withStore(async (store) => {
  const task = store.createTask({ mode: 'mock', model: 'm' })
  const snapshot = store.snapshot(task.id, { since: 999 })
  assert.deepEqual(snapshot.events, [])
  assert.equal(snapshot.cursor, snapshot.latestSeq)
}))

test('未知任务、未知事件与分页参数被拒绝', () => withStore(async (store) => {
  assert.equal(store.getTask('task-missing'), undefined)
  assert.throws(() => store.requireTask('task-missing'), /未找到/)
  const task = store.createTask({ mode: 'mock', model: 'm' })
  assert.throws(() => store.addEvent(task.id, { type: 'task/unknown' }), /未知事件类型/)
  assert.throws(() => store.snapshot(task.id, { since: -1 }), /事件游标/)
  assert.throws(() => store.snapshot(task.id, { limit: 0 }), /分页条数/)
}))
