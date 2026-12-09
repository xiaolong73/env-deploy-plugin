import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { registerSshScpTool } from '../dsh/tools/ssh-scp.js'
import { inspectRemoteFiles } from '../dsh/infrastructure/ssh/ssh2-sftp.js'

const agent = { session: { id: 'session' } }
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
const reuseRequest = { action: 'reuse', taskId: 'redeploy', planVersion: 2 }
const plan = {
  nodes: [{ target: 'ascend-1', port: 2222 }, { target: 'ascend-2' }],
  distribution: [
    { target: 'ascend-1', destination: '/deploy/scripts', files: ['ok.sh', 'gone.sh', 'changed.sh'].map((name) => ({ name, sha256: digest(name) })) },
    { target: 'ascend-2', destination: '/deploy/proxy', files: [{ name: 'proxy.sh', sha256: digest('proxy.sh') }] },
  ],
}

function taskHarness(overrides = {}) {
  const task = { id: 'redeploy', sourceTaskId: 'previous', planVersion: 2, status: 'running', plan, ...overrides }
  const deliveries = []
  return { deliveries,
    async record(owner, args) {
      assert.equal(owner, 'session')
      assert.deepEqual(args, { action: 'status', taskId: 'redeploy' })
      return task
    },
    async assertRunning(owner, id, version) {
      assert.equal(owner, 'session')
      assert.equal(id, task.id)
      assert.equal(version, task.planVersion)
      assert.equal(task.status, 'running')
      return task
    },
    async recordDelivery(owner, payload) {
      assert.equal(owner, 'session')
      deliveries.push(payload)
      return { id: task.id }
    },
  }
}

function createTool(tasks, overrides) {
  return registerSshScpTool({ tools: { register: (definition) => definition } }, {
    upload: () => assert.fail('must not write'), download: () => assert.fail('must not download'),
    resolveTarget: async (target) => ({ hostname: target, port: 22 }), ...overrides,
  }, tasks)
}

const matchingReads = async (_target, { files }) => files.map(({ name }) => ({ name, sha256: digest(name) }))

test('reuse 核验完全按保存清单，保留混合逐文件结果但不泄露远端错误', async () => {
  const tasks = taskHarness()
  const reads = []
  const tool = createTool(tasks, { inspectRemoteFiles: async (target, { directory, files }, { port }) => {
    reads.push({ target, directory, files, port })
    if (target === 'ascend-2') throw new Error('sensitive backend data')
    return [{ name: 'ok.sh', sha256: digest('ok.sh') }, { name: 'gone.sh', status: 'missing' }, { name: 'changed.sh', sha256: digest('changed') }]
  } })
  const result = await tool.execute(reuseRequest, { agent })
  assert.equal(result.status, 'partial')
  assert.equal(result.recorded, true)
  assert.deepEqual(reads.sort((a, b) => a.target.localeCompare(b.target)), plan.distribution.map(({ target, destination, files }, index) => ({
    target, directory: destination, files: files.map(({ name }) => ({ name })), port: plan.nodes[index].port,
  })))
  assert.deepEqual(result.targets.flatMap((row) => row.files.map(({ status }) => status)), ['reused', 'missing', 'mismatch', 'unreadable'])
  assert.equal(result.targets[0].files[2].sha256, digest('changed.sh'))
  assert.doesNotMatch(JSON.stringify(result), /sensitive backend data/)
  assert.deepEqual(tasks.deliveries[0].targets, result.targets)
  assert.equal(tasks.deliveries[0].action, 'reuse')
  assert.deepEqual(await tool.execute({ action: 'status', deliveryId: result.deliveryId }, { agent }), result)
})

test('reuse 预检与取消不写分发证据', async () => {
  const draft = taskHarness({ status: 'planning' })
  const draftTool = createTool(draft, { inspectRemoteFiles: matchingReads })
  const preview = await draftTool.execute(reuseRequest, { agent })
  assert.equal(preview.status, 'reused')
  assert.equal(preview.recorded, false)
  assert.deepEqual(draft.deliveries, [])
  const running = taskHarness()
  const controller = new AbortController()
  const tool = createTool(running, { inspectRemoteFiles: async () => { controller.abort(); return [] } })
  const cancelled = await tool.execute(reuseRequest, { agent, signal: controller.signal })
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.recorded, false)
  assert.ok(cancelled.targets.every((row) => row.files.every(({ status }) => status === 'skipped')))
  assert.deepEqual(running.deliveries, [])
})

test('reuse 拒绝自定义范围、非复部署、旧版本与终态任务', async () => {
  const create = (overrides) => createTool(taskHarness(overrides), { inspectRemoteFiles: () => assert.fail('must not read') })
  for (const extra of [{ target: 'elsewhere' }, { files: [] }, { port: 1234 }, { targets: [] }]) {
    await assert.rejects(create().execute({ ...reuseRequest, ...extra }, { agent }), /只接受 taskId 和 planVersion/)
  }
  await assert.rejects(create({ sourceTaskId: undefined }).execute(reuseRequest, { agent }), /仅有来源任务/)
  await assert.rejects(create({ planVersion: 3 }).execute(reuseRequest, { agent }), /当前部署方案版本/)
  await assert.rejects(create({ status: 'succeeded' }).execute(reuseRequest, { agent }), /当前部署方案版本/)
})

test('单目标补发按目录记录成功项，不把失败目录的文件计入分发', async () => {
  const tasks = taskHarness({ plan: { ...plan, distribution: [plan.distribution[0], {
    target: 'ascend-1', destination: '/deploy/config', files: [{ name: 'proxy.sh', sha256: digest('proxy.sh') }],
  }] } })
  const tool = createTool(tasks, { upload: async (_target, { directory, files }) => {
    if (directory.endsWith('/config')) throw new Error('unavailable')
    return { destination: directory, files }
  } })
  const { status, targets } = await tool.execute({ ...reuseRequest, action: 'push', target: 'ascend-1', files: [
    { body: 'gone.sh', to: '/deploy/scripts/gone.sh' }, { body: 'proxy.sh', to: '/deploy/config/proxy.sh' },
  ] }, { agent })
  assert.equal(status, 'partial')
  assert.deepEqual(targets.map(({ status }) => status), ['uploaded', 'failed'])
  assert.deepEqual(tasks.deliveries[0].targets.map(({ destination, status, files }) => [destination, status, files.map(({ name }) => name)]),
    [['/deploy/scripts', 'uploaded', ['gone.sh']], ['/deploy/config', 'failed', ['proxy.sh']]])
})

function transportHarness(paths) {
  const opened = []
  const closed = []
  let endCount = 0
  let releaseCount = 0
  const attributes = (path) => {
    if (!paths.has(path)) throw Object.assign(new Error('missing'), { code: 2 })
    const value = paths.get(path)
    return { isDirectory: () => value === 'directory', isFile: () => Buffer.isBuffer(value), mtime: 42, size: value.length }
  }
  const client = { sftp(callback) {
    const operations = {
      lstat: attributes,
      fstat: attributes,
      realpath: (path) => path,
      open: (path, flags) => { assert.equal(flags, 'r'); opened.push(path); return path },
      read: (path, buffer, offset, length, position) => paths.get(path).copy(buffer, offset, position, Math.min(position + length, paths.get(path).length)),
      close: (path) => { closed.push(path) },
    }
    callback(null, { ...Object.fromEntries(Object.entries(operations).map(([name, run]) => [name, (...args) => {
      const done = args.pop()
      try { done(null, run(...args)) } catch (error) { done(error) }
    }])), end() { endCount++ } })
  } }
  return { acquire: () => ({ client, release() { releaseCount++ } }), opened, closed, counts: () => [endCount, releaseCount] }
}

test('SFTP 分块哈希原始字节，拒绝符号链接和非文件，关闭只读句柄', async () => {
  const bytes = Buffer.concat([Buffer.alloc(70000, 0x8f), Buffer.from('\r\n')])
  const harness = transportHarness(new Map([['/deploy', 'directory'], ['/deploy/scripts', 'directory'],
    ['/deploy/scripts/raw.sh', bytes], ['/deploy/scripts/empty.sh', Buffer.alloc(0)], ['/deploy/scripts/link.sh', 'symlink'],
  ]))
  const files = ['raw.sh', 'empty.sh', 'link.sh', 'missing.sh'].map((name) => ({ name }))
  assert.deepEqual(await inspectRemoteFiles(harness.acquire, { directory: '/deploy/scripts', files }), [
    { name: 'raw.sh', sha256: digest(bytes) }, { name: 'empty.sh', sha256: digest('') },
    { name: 'link.sh', status: 'unreadable' }, { name: 'missing.sh', status: 'missing' },
  ])
  assert.deepEqual(harness.opened, ['/deploy/scripts/raw.sh', '/deploy/scripts/empty.sh'])
  assert.deepEqual(harness.opened, harness.closed)
  assert.deepEqual(harness.counts(), [1, 1])
  assert.deepEqual(await inspectRemoteFiles(harness.acquire, { directory: '/no-such-dir', files }), files.map(({ name }) => ({ name, status: 'missing' })))
  assert.deepEqual(await inspectRemoteFiles(harness.acquire, { directory: '/deploy/scripts/link.sh', files }), files.map(({ name }) => ({ name, status: 'unreadable' })))
})
