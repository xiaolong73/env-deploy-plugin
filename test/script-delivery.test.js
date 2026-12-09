import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { registerScriptDeliveryTool } from '../dsh/tools/script-delivery.js'
import { ensureSftpUploadDirectory, uploadFiles } from '../dsh/infrastructure/ssh/ssh2-sftp.js'

const session = { agent: { session: { id: 'test-session' } } }
const input = { action: 'upload', target: 'ops@host', destination: '/opt/deploy/scripts', files: [{ name: 'start.sh', body: '#!/bin/sh\r\n' }] }
const digest = createHash('sha256').update('#!/bin/sh\n').digest('hex')

function harness({ hash = digest } = {}) {
  const events = []
  const ssh = {
    async upload(target, args) {
      events.push({ target, ...args })
      return { destination: args.directory, files: [{ name: 'start.sh', sha256: hash }] }
    },
  }
  const ctx = { tools: { register: (tool) => tool } }
  return { events, tool: registerScriptDeliveryTool(ctx, ssh) }
}

test('直接上传到指定目录，默认不要求回读', async () => {
  const { tool, events } = harness()
  const result = await tool.execute(input, session)
  assert.equal(result.status, 'uploaded')
  assert.equal(result.destination, input.destination)
  assert.deepEqual(events, [{ target: input.target, directory: input.destination, files: [{ name: 'start.sh', body: '#!/bin/sh\n' }], verify: false }])
  assert.equal(result.files[0].sha256, undefined)
  assert.deepEqual(await tool.execute({ action: 'status', deliveryId: result.deliveryId }, session), result)
})

test('取消或目录无效时不会上传', async () => {
  const { tool, events } = harness()
  for (const destination of [undefined, 'scripts', '/opt/../root', '/opt//scripts', '/']) {
    await assert.rejects(tool.execute({ ...input, destination }, session), /目录/)
  }
  await assert.rejects(tool.execute(input, { ...session, signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.deepEqual(events, [])
})

test('只有显式请求且回读一致时返回校验值', async () => {
  const { tool, events } = harness()
  const result = await tool.execute({ ...input, verify: true }, session)
  assert.equal(result.status, 'verified')
  assert.equal(events[0].verify, true)
  assert.equal(result.files[0].sha256, digest)
  const mismatch = await harness({ hash: 'wrong' }).tool.execute({ ...input, verify: true }, session)
  assert.equal(mismatch.status, 'failed')
  assert.match(mismatch.error, /可能已写入/)
  assert.equal(mismatch.files[0].sha256, undefined)
})

const batchInput = () => ({
  action: 'batch_upload',
  targets: [
    { target: 'ops@alpha', destination: '/opt/deploy/scripts', files: [{ name: 'start.sh', body: '#!/bin/sh\r\n' }] },
    { target: 'ops@beta', destination: '/srv/deploy', files: [{ name: 'verify.sh', body: 'echo 昇腾\r\n' }] },
  ],
})
const statusOf = (deliveryId) => ({ action: 'status', deliveryId })
const receipt = ({ directory, files }) => ({
  destination: directory, files: files.map(({ name, body }) => ({ name, sha256: createHash('sha256').update(body).digest('hex') })),
})
const taskLink = { taskId: 'task-1', planVersion: 2 }

const resolveEndpoint = (target, { port = 22 }) => ({ hostname: target.split('@').at(-1), port })
const targetsFor = (...hosts) => hosts.map((host, index) => ({
  ...batchInput().targets[0], target: `ops@${host}`, destination: `/deploy/group-${index}`,
}))

function batchHarness({ transfer = (_target, args) => receipt(args), tasks, resolveTarget = resolveEndpoint } = {}) {
  const events = []
  const ctx = { tools: { register: (tool) => tool } }
  const tool = registerScriptDeliveryTool(ctx, {
    resolveTarget,
    upload: async (target, args, options) => (events.push({ target, ...args, ...options }), transfer(target, args, options)),
  }, tasks)
  return { events, tool }
}

function approvedTask(args = batchInput()) {
  return {
    id: taskLink.taskId, planVersion: taskLink.planVersion,
    plan: { distribution: args.targets.map(({ target, destination, files }) => ({
      target, destination,
      files: files.map(({ name, body }) => ({ name, sha256: createHash('sha256').update(body.replace(/\r\n/g, '\n')).digest('hex') })),
    })) },
  }
}

test('批次按校验时的清单直接上传，查询对会话隔离且不泄露脚本正文', async () => {
  const args = batchInput()
  const { tool, events } = batchHarness({ transfer(_target, upload) {
    args.targets[1].target = 'ops@other'
    args.targets[0].destination = '/wrong'
    args.targets[0].files[0].body = 'changed'
    return receipt(upload)
  } })
  const result = await tool.execute(args, session)
  assert.deepEqual(events.map(({ target, directory, files, verify }) => ({ target, directory, files, verify })), [
    { target: 'ops@alpha', directory: '/opt/deploy/scripts', files: [{ name: 'start.sh', body: '#!/bin/sh\n' }], verify: false },
    { target: 'ops@beta', directory: '/srv/deploy', files: [{ name: 'verify.sh', body: 'echo 昇腾\n' }], verify: false },
  ])
  assert.deepEqual(result, {
    mode: 'real', action: 'batch_upload', deliveryId: result.deliveryId, status: 'uploaded',
    targets: [
      { target: 'ops@alpha', destination: '/opt/deploy/scripts', status: 'uploaded', files: [{ name: 'start.sh', bytes: 10 }] },
      { target: 'ops@beta', destination: '/srv/deploy', status: 'uploaded', files: [{ name: 'verify.sh', bytes: Buffer.byteLength('echo 昇腾\n') }] },
    ],
  })
  assert.deepEqual(tool.output.presentationMeta(args, result), { modelDeploymentDelivery: result })
  await assert.rejects(tool.execute(statusOf(result.deliveryId), { agent: { session: { id: 'stranger' } } }), /找不到/)
  const snapshot = await tool.execute(statusOf(result.deliveryId), session)
  assert.deepEqual(snapshot, result)
  snapshot.targets.pop()
  assert.deepEqual(await tool.execute(statusOf(result.deliveryId), session), result)
})

test('批次全部先校验，重复目标目录或无效文件不触发上传或端点解析', async () => {
  let resolutions = 0
  const { tool, events } = batchHarness({ resolveTarget(...args) {
    resolutions++
    return resolveEndpoint(...args)
  } })
  for (const update of [
    (a) => { a.targets[1].target = '-invalid' },
    (a) => { a.targets[1].destination = '/srv/../etc' },
    (a) => { a.targets[1] = { ...a.targets[0], destination: `${a.targets[0].destination}/` } },
    (a) => { a.targets[1].files = [{ name: 'x.sh', body: '   ' }] },
    (a) => { a.targets[1].files = [{ name: '../x.sh', body: 'echo ok' }] },
    (a) => { a.targets[1].files.push({ name: 'VERIFY.sh', body: 'echo duplicate' }) },
    (a) => { a.verify = 'true' },
    (a) => { a.target = 'ops@extra' },
    (a) => { a.targets = [] },
  ]) {
    const invalid = batchInput()
    update(invalid)
    await assert.rejects(tool.execute(invalid, session))
  }
  assert.equal(events.length, 0)
  assert.equal(resolutions, 0)
})

test('按后端实际结果报告逐目标状态，遇回读错误不重试且继续下一目标', async () => {
  const { tool, events } = batchHarness({ transfer(target, args) {
    if (target === 'ops@alpha') return { destination: args.directory, files: [{ name: 'start.sh', sha256: 'wrong' }] }
    return receipt(args)
  } })
  const result = await tool.execute({ ...batchInput(), verify: true }, session)
  assert.equal(result.status, 'partial')
  assert.deepEqual(result.targets.map(({ status }) => status), ['failed', 'verified'])
  assert.match(result.targets[0].error, /回读.*可能已写入/)
  assert.equal(result.targets[0].files[0].sha256, undefined)
  assert.equal(result.targets[1].files[0].sha256, createHash('sha256').update('echo 昇腾\n').digest('hex'))
  assert.ok(result.targets[1].verifiedAt)
  assert.deepEqual(events.map(({ verify }) => verify), [true, true])
})

test('后端路径不一致或未报告完整清单不算成功', async () => {
  const { tool, events } = batchHarness({ transfer(target, args) {
    return target === 'ops@alpha' ? { ...receipt(args), files: [] } : { ...receipt(args), destination: '/wrong' }
  } })
  const result = await tool.execute(batchInput(), session)
  assert.equal(result.status, 'failed')
  assert.deepEqual(result.targets.map(({ status }) => status), ['failed', 'failed'])
  assert.match(result.targets[0].error, /完整的文件写入清单/)
  assert.match(result.targets[1].error, /写入路径/)
  assert.equal(events.length, 2)
})

test('批次最多并发 3 个 SSH 端点；同端点按提交顺序执行，回执保持清单顺序', { timeout: 2000 }, async () => {
  const targets = targetsFor('alias', 'machine', 'beta', 'gamma', 'delta', 'alias')
  targets[1].target = 'root@machine'
  targets[5].port = 2222
  const started = targets.map(() => Promise.withResolvers())
  const finish = targets.map(() => Promise.withResolvers())
  const active = new Set()
  const attempts = []
  const { tool } = batchHarness({
    resolveTarget(target, opts) {
      const resolved = resolveEndpoint(target, opts)
      if (resolved.hostname === 'alias') resolved.hostname = 'Machine.'
      return resolved
    },
    async transfer(_target, args) {
      const index = Number(args.directory.split('-').at(-1))
      attempts.push(index)
      active.add(index)
      started[index].resolve()
      await finish[index].promise
      active.delete(index)
      if (index === 3) throw new Error('network offline')
      return receipt(args)
    },
  })
  const delivery = tool.execute({ action: 'batch_upload', targets, verify: true }, session)
  await Promise.all([0, 2, 3].map((index) => started[index].promise))
  assert.deepEqual([...active], [0, 2, 3])
  finish[3].resolve()
  await started[4].promise
  assert.deepEqual([...active], [0, 2, 4])
  finish[4].resolve()
  await started[5].promise
  assert.deepEqual([...active], [0, 2, 5])
  finish[0].resolve()
  await started[1].promise
  assert.deepEqual([...active], [2, 5, 1])
  for (const index of [5, 1, 2]) finish[index].resolve()
  const result = await delivery
  assert.deepEqual(attempts, [0, 2, 3, 4, 5, 1])
  assert.equal(result.status, 'partial')
  assert.deepEqual(result.targets.map(({ target, destination, status }) => [target, destination, status]),
    targets.map(({ target, destination }, i) => [target, destination, i === 3 ? 'failed' : 'verified']))
  assert.equal(result.targets[1].files[0].sha256, digest)
  assert.match(result.targets[3].error, /network offline.*可能已写入/)
  assert.deepEqual(await tool.execute(statusOf(result.deliveryId), session), result)
})

test('本地端点解析全部先完成；不可解析的目标不上传且不影响其他目标', { timeout: 2000 }, async () => {
  const resolution = Promise.withResolvers()
  const resolving = Promise.withResolvers()
  const { tool, events } = batchHarness({ resolveTarget(target, options) {
    if (target === 'ops@beta') {
      resolving.resolve()
      return resolution.promise
    }
    return resolveEndpoint(target, options)
  } })
  const delivery = tool.execute(batchInput(), session)
  await resolving.promise
  assert.deepEqual(events, [])
  resolution.reject(new Error('invalid SSH endpoint'))
  const result = await delivery
  assert.deepEqual(events.map(({ target }) => target), ['ops@alpha'])
  assert.equal(result.status, 'partial')
  assert.deepEqual(result.targets.map(({ status }) => status), ['uploaded', 'failed'])
  assert.equal(result.targets[1].error, 'invalid SSH endpoint')
})

test('并发取消不访问后续目标，保留成功、失败和取消回执且不写入任务证据', { timeout: 2000 }, async () => {
  const controller = new AbortController()
  const args = { action: 'batch_upload', targets: targetsFor('alpha', 'beta', 'gamma', 'delta', 'alpha'), ...taskLink }
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  let attempts = 0
  let recorded = 0
  const { tool, events } = batchHarness({
    tasks: { assertRunning: () => approvedTask(args), recordDelivery: () => { recorded++ } },
    async transfer(target, upload, { signal }) {
      assert.equal(signal, controller.signal)
      if (++attempts === 3) started.resolve()
      await finish.promise
      if (target === 'ops@beta') signal.throwIfAborted()
      if (target === 'ops@gamma') throw new Error('not an abort error')
      return receipt(upload)
    },
  })
  const delivery = tool.execute(args, { ...session, signal: controller.signal })
  await started.promise
  controller.abort(new Error('stop uploads'))
  finish.resolve()
  const result = await delivery
  assert.equal(result.status, 'partial')
  assert.deepEqual(result.targets.map(({ status }) => status), ['uploaded', 'cancelled', 'failed', 'skipped', 'skipped'])
  assert.match(result.error, /未开始的目标已跳过/)
  assert.match(result.trackingError, /未同步已确认的分发回执/)
  assert.equal(events.length, 3)
  assert.equal(recorded, 0)
  assert.deepEqual(await tool.execute(statusOf(result.deliveryId), session), result)
})

test('已开始的目标全部取消且没有成功回执时，批次状态为取消', async () => {
  const controller = new AbortController()
  const { tool, events } = batchHarness({ transfer(_target, _upload, { signal }) {
    controller.abort()
    signal.throwIfAborted()
  } })
  const result = await tool.execute({ ...batchInput(), targets: [batchInput().targets[0]] }, { ...session, signal: controller.signal })
  assert.equal(result.status, 'cancelled')
  assert.equal(result.targets[0].status, 'cancelled')
  assert.match(result.error, /请核对逐目标回执和远端文件/)
  assert.doesNotMatch(result.error, /未开始的目标已跳过/)
  assert.equal(events.length, 1)
})

test('绑定任务允许已批准清单的子集，校验后直接分发并记录实际结果', async () => {
  const approved = approvedTask()
  approved.plan.distribution[0].files.push({ name: 'other.sh', sha256: digest })
  const controller = new AbortController()
  const calls = []
  const deploymentTask = { ...approved, status: 'distributed' }
  const { tool } = batchHarness({
    transfer: (_target, args) => (calls.push('upload'), receipt(args)),
    tasks: {
      assertRunning(owner, taskId, planVersion, signal) {
        assert.deepEqual([owner, taskId, planVersion, signal], ['test-session', taskLink.taskId, taskLink.planVersion, controller.signal])
        calls.push('assertRunning')
        return approved
      },
      recordDelivery(owner, record, signal) {
        assert.equal(owner, 'test-session')
        assert.equal(signal, controller.signal)
        assert.equal(record.status, 'uploaded')
        assert.equal(record.targets[0].files[0].sha256, digest)
        calls.push('recordDelivery')
        return deploymentTask
      },
    },
  })
  const args = { ...batchInput(), ...taskLink }
  args.targets.pop()
  args.targets[0].destination += '/'
  const result = await tool.execute(args, { ...session, signal: controller.signal })
  assert.deepEqual(calls, ['assertRunning', 'upload', 'recordDelivery'])
  assert.equal(result.taskId, taskLink.taskId)
  assert.equal(result.planVersion, taskLink.planVersion)
  assert.equal(result.targets[0].files[0].sha256, undefined)
  assert.deepEqual(result.deploymentTask, deploymentTask)
  assert.deepEqual(tool.output.presentationMeta(args, result), { modelDeploymentDelivery: result, modelDeploymentRealTask: deploymentTask })
  assert.deepEqual(await tool.execute(statusOf(result.deliveryId), session), result)
})

test('未取消的部分失败只提交一次完整任务回执，记录成功项的已批准哈希', async () => {
  const args = { ...batchInput(), ...taskLink }
  const tracked = []
  const { tool } = batchHarness({
    transfer(target, upload) {
      if (target === 'ops@beta') throw new Error('upload failed')
      return receipt(upload)
    },
    tasks: {
      assertRunning: () => approvedTask(args),
      recordDelivery(owner, record) { tracked.push({ owner, record }) },
    },
  })
  const result = await tool.execute(args, session)
  assert.equal(result.status, 'partial')
  assert.equal(tracked.length, 1)
  assert.equal(tracked[0].owner, session.agent.session.id)
  assert.deepEqual(tracked[0].record, {
    ...result, targets: [
      { ...result.targets[0], files: [{ ...result.targets[0].files[0], sha256: digest }] },
      result.targets[1],
    ],
  })
  assert.deepEqual(result.targets.map(({ status }) => status), ['uploaded', 'failed'])
  assert.equal(result.targets[0].files[0].sha256, undefined)
})

test('绑定任务时端口取自已确认方案的节点，计划外的端口不连接', async () => {
  const task = approvedTask()
  task.plan.nodes = [{ target: 'ops@alpha', role: 'prefill', port: 2222 }, { target: 'ops@beta', role: 'decode' }]
  const { tool, events } = batchHarness({ tasks: { assertRunning: () => task, recordDelivery: () => task } })
  const result = await tool.execute({ ...batchInput(), ...taskLink }, session)
  assert.deepEqual(events.map(({ target, port }) => [target, port]), [
    ['ops@alpha', 2222], ['ops@beta', undefined],
  ])
  assert.equal(result.targets[0].port, 2222)
  assert.equal(result.targets[1].port, undefined)

  const conflicting = batchInput()
  conflicting.targets[0].port = 22
  const { tool: rejected, events: rejectedEvents } = batchHarness({ tasks: { assertRunning: () => task } })
  await assert.rejects(rejected.execute({ ...conflicting, ...taskLink }, session), /使用 SSH 端口 2222，与指定的 22 不一致/)
  const undeclared = batchInput()
  undeclared.targets[1].port = 2222
  await assert.rejects(rejected.execute({ ...undeclared, ...taskLink }, session), /未登记 SSH 端口/)
  assert.deepEqual(rejectedEvents, [])
})

test('任务关联缺失参数、版本不符或清单内容不一致时不上传', async () => {
  const summary = approvedTask()
  const { tool, events } = batchHarness({ tasks: { assertRunning: () => summary } })
  for (const update of [
    (a) => { delete a.taskId },
    (a) => { delete a.planVersion },
    (a) => { a.planVersion++ },
    (a) => { a.targets[1].target = 'ops@unknown' },
    (a) => { a.targets[1].destination = '/unknown' },
    (a) => { a.targets[1].files[0].name = 'unsanctioned.sh' },
    (a) => { a.targets[1].files[0].body += 'x' },
  ]) {
    const invalid = { ...batchInput(), ...taskLink }
    update(invalid)
    await assert.rejects(tool.execute(invalid, session), /任务|授权/)
  }
  assert.deepEqual(events, [])
  const unconfigured = batchHarness()
  await assert.rejects(unconfigured.tool.execute({ ...batchInput(), ...taskLink }, session), /未启用/)
  assert.deepEqual(unconfigured.events, [])
})

test('任务未开始时整批不连接、不记录为已分发', async () => {
  let recordCalls = 0
  const { tool, events } = batchHarness({
    tasks: { assertRunning: () => { throw new Error('任务尚未开始。') }, recordDelivery: () => recordCalls++ },
  })
  await assert.rejects(tool.execute({ ...batchInput(), ...taskLink }, session), /任务尚未开始/)
  assert.deepEqual(events, [])
  assert.equal(recordCalls, 0)
})

test('已绑定单传记录失败不改写上传结论，仍可查询', async () => {
  const { tool } = batchHarness({ tasks: {
    assertRunning: () => approvedTask(),
    recordDelivery: () => { throw new Error('tracking offline') },
  } })
  const result = await tool.execute({ ...input, ...taskLink, target: 'ops@alpha' }, session)
  assert.equal(result.status, 'uploaded')
  assert.equal(result.target, 'ops@alpha')
  assert.equal(result.trackingError, 'tracking offline')
  assert.equal(result.deploymentTask, undefined)
  assert.deepEqual(await tool.execute(statusOf(result.deliveryId), session), result)
})

function sftpFixture(nodes) {
  const created = []
  const missing = () => Object.assign(new Error('no such file'), { code: 2 })
  return { created, sftp: {
    lstat(path, done) {
      const value = nodes.get(path)
      if (value === 'denied') return done(Object.assign(new Error('permission denied'), { code: 3 }))
      if (!value) return done(missing())
      done(null, { isDirectory: () => value === 'directory' })
    },
    realpath(path, done) { done(null, path) },
    mkdir(path, done) { created.push(path); nodes.set(path, 'directory'); done(null) },
  } }
}

test('SFTP 逐级创建缺失目录，已有路径不重复创建', async () => {
  const { created, sftp } = sftpFixture(new Map([['/opt', 'directory']]))
  assert.equal(await ensureSftpUploadDirectory(sftp, '/opt/deploy/scripts'), '/opt/deploy/scripts')
  await ensureSftpUploadDirectory(sftp, '/opt/deploy/scripts')
  assert.deepEqual(created, ['/opt/deploy', '/opt/deploy/scripts'])
})

test('批量分发沿用 SFTP 独占创建；同名文件保留原样且不重试、不执行', async () => {
  const writes = []
  const alpha = 'ops@alpha:/opt/deploy/scripts/start.sh'
  const beta = 'ops@beta:/srv/deploy/verify.sh'
  const existing = new Map([[alpha, 'original']])
  const { tool, events } = batchHarness({ transfer: (target, args, options) => {
    const { sftp } = sftpFixture(new Map())
    Object.assign(sftp, {
      end() {},
      writeFile(path, body, flags, done) {
        assert.deepEqual(flags, { flag: 'wx' })
        const key = `${target}:${path}`
        writes.push(key)
        if (existing.has(key)) return done(new Error('already exists'))
        existing.set(key, body)
        done(null)
      },
    })
    // No exec or readback capabilities are provided to the upload path.
    return uploadFiles(() => ({
      client: Promise.resolve({ sftp: (done) => done(null, sftp) }), release() {},
    }), args, options)
  } })
  const result = await tool.execute(batchInput(), session)
  assert.equal(result.status, 'partial')
  assert.deepEqual(result.targets.map(({ status }) => status), ['failed', 'uploaded'])
  assert.deepEqual(events.map(({ target }) => target), ['ops@alpha', 'ops@beta'])
  assert.deepEqual(writes.toSorted(), [alpha, beta])
  assert.equal(existing.get(alpha), 'original')
  assert.equal(existing.get(beta), 'echo 昇腾\n')
})

test('SFTP 遇到符号链接、文件或无权限时停止，不尝试创建子目录', async () => {
  for (const value of ['symlink', 'file', 'denied']) {
    const { created, sftp } = sftpFixture(new Map([['/opt', value]]))
    await assert.rejects(ensureSftpUploadDirectory(sftp, '/opt/deploy/scripts'), /无法准备上传目录 \/opt/)
    assert.deepEqual(created, [])
  }
})
