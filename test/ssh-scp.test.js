import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { registerSshScpTool } from '../dsh/tools/ssh-scp.js'

const sessionId = 'session-1'
const agent = { session: { id: sessionId } }
const digest = (value) => createHash('sha256').update(value).digest('hex')

function createTool({ upload, download, resolveTarget, deploymentTasks } = {}) {
  let definition
  const ctx = { tools: { register: (value) => (definition = value) } }
  registerSshScpTool(ctx, {
    upload: upload ?? (async (target, request) => ({
      destination: request.directory,
      files: request.files.map((file) => ({ name: file.name, sha256: digest(file.body ?? 'local') })),
    })),
    download: download ?? (async (_target, request) => ({ files: request.files })),
    resolveTarget: resolveTarget ?? (async (target) => ({ hostname: target, port: 22 })),
  }, deploymentTasks)
  return definition
}

test('push 把正文写到完整远端文件路径', async () => {
  const calls = []
  const tool = createTool({ upload: async (target, request, options) => {
    calls.push({ target, request, options })
    return { destination: request.directory, files: request.files.map(({ name }) => ({ name, sha256: digest('x') })) }
  } })
  const result = await tool.execute({ action: 'push', target: 'ascend-1', files: [{ body: '#!/bin/bash\necho hi\n', to: '/tmp/poc/script/probe.sh' }] }, { agent })
  assert.equal(result.status, 'uploaded')
  assert.equal(result.target, 'ascend-1')
  assert.equal(result.destination, '/tmp/poc/script')
  assert.deepEqual(result.files, [{ name: 'probe.sh', bytes: 20 }])
  assert.equal(calls[0].request.directory, '/tmp/poc/script')
  assert.equal(calls[0].request.overwrite, true)
  assert.equal(calls[0].request.verify, false)
  assert.deepEqual(calls[0].request.files, [{ name: 'probe.sh', body: '#!/bin/bash\necho hi\n' }])
})

test('push 送到目录时补上远端文件名，正文按 LF 归一化', async () => {
  const calls = []
  const tool = createTool({ upload: async (_target, request) => {
    calls.push(request)
    return { destination: request.directory, files: request.files.map(({ name, body }) => ({ name, sha256: digest(body) })) }
  } })
  const result = await tool.execute({ action: 'push', target: 'ascend-1', files: [{ body: 'a\r\nb', to: '/tmp/poc/script/', name: 'run.bash' }] }, { agent })
  assert.equal(result.status, 'uploaded')
  assert.equal(result.files[0].bytes, 3)
  assert.deepEqual(calls[0].files, [{ name: 'run.bash', body: 'a\nb' }])
})

test('push 支持当前机器上的文件，远端文件名取自本地文件名', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-scp-'))
  const local = join(root, 'weights.txt')
  writeFileSync(local, 'hello\n')
  const calls = []
  const tool = createTool({ upload: async (_target, request) => {
    calls.push(request)
    return { destination: request.directory, files: request.files.map(({ name }) => ({ name, sha256: digest('hello\n') })) }
  } })
  const result = await tool.execute({ action: 'push', target: 'ascend-1', files: [{ from: local, to: '/tmp/poc/script/' }] }, { agent })
  assert.equal(result.status, 'uploaded')
  assert.deepEqual(result.files, [{ name: 'weights.txt', bytes: 6 }])
  assert.equal(calls[0].files[0].name, 'weights.txt')
  assert.match(calls[0].files[0].path, /weights\.txt$/)
  rmSync(root, { recursive: true, force: true })
})

test('push 拒绝重复端点、相对路径、二选一来源与非法文件名', async () => {
  const tool = createTool()
  await assert.rejects(tool.execute({ action: 'push', targets: [{ target: 'a' }, { target: 'a' }], files: [{ body: 'x', to: '/tmp/x' }] }, { agent }), /不能重复指定同一台目标/)
  await assert.rejects(tool.execute({ action: 'push', target: 'a', files: [{ body: 'x', to: 'tmp/x' }] }, { agent }), /远端 to 绝对路径/)
  await assert.rejects(tool.execute({ action: 'push', target: 'a', files: [{ body: 'x', from: 'y', to: '/tmp/x' }] }, { agent }), /from 与 body 必须二选一/)
  await assert.rejects(tool.execute({ action: 'push', target: 'a', files: [{ body: 'x', to: '/tmp/poc/script/' }] }, { agent }), /是目录，需要提供远端文件名/)
  await assert.rejects(tool.execute({ action: 'push', target: 'a', files: [{ body: 'x', to: '/tmp/bad name.sh' }] }, { agent }), /远端文件名无效/)
  await assert.rejects(tool.execute({ action: 'push', files: [{ body: 'x', to: '/tmp/x' }] }, { agent }), /请提供 target 或 targets/)
  await assert.rejects(tool.execute({ action: 'push', target: 'a', files: Array.from({ length: 33 }, (_, index) => ({ body: 'x', to: `/tmp/x${index}` })) }, { agent }), /1–32 个文件/)
})

test('push 中止时不调用传输', async () => {
  const controller = new AbortController()
  controller.abort()
  let called = false
  const tool = createTool({ upload: async () => { called = true } })
  await assert.rejects(tool.execute({ action: 'push', target: 'a', files: [{ body: 'x', to: '/tmp/x' }] }, { agent, signal: controller.signal }), /abort/i)
  assert.equal(called, false)
})

test('verify 通过时返回回读校验过的文件清单', async () => {
  const tool = createTool({ upload: async (_target, request) => ({
    destination: request.directory,
    files: request.files.map((file) => ({ name: file.name, sha256: digest(file.body) })),
  }) })
  const result = await tool.execute({ action: 'push', target: 'a', verify: true, files: [{ body: 'ok\n', to: '/tmp/x.sh' }] }, { agent })
  assert.equal(result.status, 'verified')
  assert.equal(result.files[0].sha256, digest('ok\n'))
})

test('verify 发现远端回读不一致时报失败', async () => {
  const tool = createTool({ upload: async (_target, request) => ({
    destination: request.directory,
    files: request.files.map((file) => ({ name: file.name, sha256: digest('other') })),
  }) })
  const result = await tool.execute({ action: 'push', target: 'a', verify: true, files: [{ body: 'ok\n', to: '/tmp/x.sh' }] }, { agent })
  assert.equal(result.status, 'failed')
  assert.match(result.error, /回读 SHA-256 缺失或不一致/)
})

test('overwrite:false 失败时给出独占创建提示', async () => {
  const tool = createTool({ upload: async () => { throw new Error('远端写入失败：failure') } })
  const result = await tool.execute({ action: 'push', target: 'a', overwrite: false, files: [{ body: 'x', to: '/tmp/x' }] }, { agent })
  assert.equal(result.status, 'failed')
  assert.match(result.error, /独占创建失败：远端可能已有同名文件。传 overwrite: true 覆盖/)
})

test('多目标把同一批文件写到每台机器，并逐目标返回回执', async () => {
  const calls = []
  const tool = createTool({ upload: async (target, request) => {
    calls.push(target)
    return { destination: request.directory, files: request.files.map((file) => ({ name: file.name, sha256: digest(file.body) })) }
  } })
  const result = await tool.execute({
    action: 'push',
    targets: [{ target: 'ascend-1', port: 2200 }, { target: 'ascend-2' }],
    files: [{ body: 'x', to: '/tmp/poc/script/a.sh' }, { body: 'y', to: '/tmp/poc/script/b.sh' }],
  }, { agent })
  assert.equal(result.status, 'uploaded')
  assert.equal(result.targets.length, 2)
  assert.deepEqual(result.targets.map(({ target }) => target), ['ascend-1', 'ascend-2'])
  assert.deepEqual(result.targets[0].files.map(({ name }) => name), ['a.sh', 'b.sh'])
  assert.equal(result.target, undefined)
  assert.deepEqual(calls.sort(), ['ascend-1', 'ascend-2'])
})

test('多目标部分失败时返回 partial 与逐目标错误', async () => {
  const tool = createTool({
    upload: async (target, request) => {
      if (target === 'ascend-2') throw new Error('ssh 不可达')
      return { destination: request.directory, files: request.files.map((file) => ({ name: file.name, sha256: digest(file.body) })) }
    },
    resolveTarget: async (target) => ({ hostname: `${target}.internal`, port: 22 }),
  })
  const result = await tool.execute({ action: 'push', targets: [{ target: 'ascend-1' }, { target: 'ascend-2' }], files: [{ body: 'x', to: '/tmp/x.sh' }] }, { agent })
  assert.equal(result.status, 'partial')
  assert.equal(result.targets[0].status, 'uploaded')
  assert.equal(result.targets[1].status, 'failed')
  assert.match(result.targets[1].error, /部分文件可能已写入/)
  assert.match(result.error, /请核对逐目标回执/)
})

test('多目标中止后未开始的目标标记 skipped', async () => {
  const controller = new AbortController()
  const tool = createTool({
    upload: async (target, request) => {
      if (target === 'ascend-2') {
        controller.abort()
        const error = new Error('aborted')
        error.name = 'AbortError'
        throw error
      }
      return { destination: request.directory, files: request.files.map((file) => ({ name: file.name, sha256: digest(file.body) })) }
    },
    resolveTarget: async (target) => ({ hostname: `${target}.internal`, port: 22 }),
  })
  const result = await tool.execute({ action: 'push', targets: [{ target: 'ascend-1' }, { target: 'ascend-2' }, { target: 'ascend-3' }], files: [{ body: 'x', to: '/tmp/x.sh' }] }, { agent, signal: controller.signal })
  assert.equal(result.status, 'partial')
  assert.equal(result.targets[1].status, 'cancelled')
  assert.equal(result.targets[2].status, 'skipped')
  assert.match(result.error, /传输已中止/)
})

test('绑定任务时按方案校验并记录分发回执', async () => {
  const sha = digest('x')
  const recorded = []
  let assertArgs
  const deploymentTasks = {
    async assertRunning(owner, taskId, planVersion) {
      assertArgs = [owner, taskId, planVersion]
      return { id: taskId, planVersion, plan: {
        nodes: [{ target: 'ascend-1', port: 2222 }],
        distribution: [{ target: 'ascend-1', destination: '/tmp/poc/script', files: [{ name: 'a.sh', sha256: sha }] }],
      } }
    },
    async recordDelivery(owner, task) {
      recorded.push({ owner, task })
      return { id: task.taskId }
    },
  }
  const ports = []
  const tool = createTool({
    deploymentTasks,
    upload: async (_target, request, options) => {
      ports.push(options.port)
      return { destination: request.directory, files: request.files.map((file) => ({ name: file.name, sha256: sha })) }
    },
  })
  const result = await tool.execute({ action: 'push', target: 'ascend-1', taskId: 'task-1', planVersion: 2, files: [{ body: 'x', to: '/tmp/poc/script/a.sh' }] }, { agent })
  assert.equal(result.status, 'uploaded')
  assert.deepEqual(assertArgs, [sessionId, 'task-1', 2])
  assert.deepEqual(ports, [2222])
  assert.equal(result.deploymentTask.id, 'task-1')
  assert.deepEqual(recorded[0].task.files, [{ name: 'a.sh', bytes: 1, sha256: sha }])
  assert.equal(recorded[0].task.status, 'uploaded')
})

test('绑定任务的目标目录或哈希与方案不一致时拒绝传输', async () => {
  let called = false
  const deploymentTasks = {
    async assertRunning(_owner, taskId, planVersion) {
      return { id: taskId, planVersion, plan: {
        nodes: [{ target: 'ascend-1' }],
        distribution: [{ target: 'ascend-1', destination: '/tmp/poc/script', files: [{ name: 'a.sh', sha256: digest('other') }] }],
      } }
    },
  }
  const tool = createTool({ deploymentTasks, upload: async () => { called = true } })
  await assert.rejects(tool.execute({ action: 'push', target: 'ascend-1', taskId: 'task-1', planVersion: 1, files: [{ body: 'x', to: '/tmp/poc/script/a.sh' }] }, { agent }), /与已确认的分发授权不一致/)
  assert.equal(called, false)
  await assert.rejects(tool.execute({ action: 'push', target: 'ascend-1', taskId: 'task-1', files: [{ body: 'x', to: '/tmp/a.sh' }] }, { agent }), /同时提供 taskId/)
})

test('pull 把远端文件拉回本地', async () => {
  const calls = []
  const tool = createTool({ download: async (target, request, options) => {
    calls.push({ target, request, options })
    return { files: [{ from: '/tmp/poc/model/config.json', to: '/home/u/config.json' }] }
  } })
  const result = await tool.execute({ action: 'pull', target: 'ascend-1', files: [{ from: '/tmp/poc/model/config.json', to: '/home/u/config.json' }] }, { agent })
  assert.equal(result.status, 'downloaded')
  assert.equal(calls[0].request.files[0].from, '/tmp/poc/model/config.json')
  await assert.rejects(tool.execute({ action: 'pull', targets: [{ target: 'a' }, { target: 'b' }], files: [{ from: '/x', to: '/y' }] }, { agent }), /pull 只支持单个目标/)
  await assert.rejects(tool.execute({ action: 'pull', target: 'a', taskId: 't', planVersion: 1, files: [{ from: '/x', to: '/y' }] }, { agent }), /pull 不参与部署任务分发记录/)
})

test('status 可以按 deliveryId 查询并隔离会话', async () => {
  const tool = createTool()
  const result = await tool.execute({ action: 'push', target: 'a', files: [{ body: 'x', to: '/tmp/x.sh' }] }, { agent })
  const status = await tool.execute({ action: 'status', deliveryId: result.deliveryId }, { agent })
  assert.equal(status.status, 'uploaded')
  await assert.rejects(tool.execute({ action: 'status', deliveryId: result.deliveryId }, { agent: { session: { id: 'other' } } }), /找不到该传输记录/)
})

test('presentationMeta 供工作台渲染传输结果', () => {
  const tool = createTool()
  const record = { mode: 'real', status: 'uploaded', target: 'a', files: [] }
  assert.deepEqual(tool.output.presentationMeta({}, record), { modelDeploymentDelivery: record })
  assert.equal(tool.output.render({}, record)[0].type, 'text')
})

test('绑定任务时同一台机器换一种写法也能分发，并按方案登记的目标记录回执', async () => {
  const recorded = []
  const deploymentTasks = {
    async assertRunning(_owner, taskId, planVersion) {
      return { id: taskId, planVersion, plan: {
        nodes: [{ target: 'ssh-2b1c' }],
        distribution: [{ target: 'ssh-2b1c', destination: '/tmp/poc/script', files: [{ name: 'a.sh', sha256: digest('x\n') }] }],
      } }
    },
    async recordDelivery(_owner, record) {
      recorded.push(record)
      return { id: record.taskId }
    },
  }
  const tool = createTool({
    deploymentTasks,
    resolveTarget: async (target) => ({ hostname: target === 'ssh-2b1c' ? '192.168.2.217' : target, port: 22 }),
    upload: async (_target, request) => ({ destination: request.directory,
      files: request.files.map(({ name }) => ({ name, sha256: digest('x\n') })) }),
  })
  const result = await tool.execute({ action: 'push', target: '192.168.2.217', taskId: 'task-1', planVersion: 1,
    verify: true, files: [{ body: 'x\n', to: '/tmp/poc/script/a.sh' }] }, { agent })
  assert.equal(result.status, 'verified')
  assert.equal(result.target, 'ssh-2b1c')
  assert.equal(result.requestedTarget, '192.168.2.217')
  assert.equal(recorded[0].target, 'ssh-2b1c')
  assert.equal(recorded[0].requestedTarget, '192.168.2.217')
  assert.deepEqual(recorded[0].files, [{ name: 'a.sh', bytes: 2, sha256: digest('x\n') }])
})

test('绑定任务时换成另一台机器仍然拒绝，并指出方案在该目录登记的目标', async () => {
  let called = false
  const deploymentTasks = {
    async assertRunning(_owner, taskId, planVersion) {
      return { id: taskId, planVersion, plan: {
        nodes: [{ target: 'ssh-2b1c' }],
        distribution: [{ target: 'ssh-2b1c', destination: '/tmp/poc/script', files: [{ name: 'a.sh', sha256: digest('x\n') }] }],
      } }
    },
  }
  const tool = createTool({ deploymentTasks, upload: async () => { called = true } })
  await assert.rejects(
    tool.execute({ action: 'push', target: 'ssh-other', taskId: 'task-1', planVersion: 1, files: [{ body: 'x\n', to: '/tmp/poc/script/a.sh' }] }, { agent }),
    (error) => /分发授权不一致/.test(error.message) && /方案在该目录登记的是 ssh-2b1c/.test(error.message),
  )
  assert.equal(called, false)
})
