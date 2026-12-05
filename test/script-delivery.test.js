import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { registerScriptDeliveryTool } from '../dsh/tools/script-delivery.js'
import { ensureSftpUploadDirectory } from '../dsh/infrastructure/ssh/sftp-upload-directory.js'
import { uploadFiles } from '../dsh/infrastructure/ssh/ssh2-sftp.js'

const session = { agent: { session: { id: 'test-session' } } }
const input = { action: 'upload', target: 'ops@host', destination: '/opt/deploy/scripts', files: [{ name: 'start.sh', body: '#!/bin/sh\r\n' }] }
const digest = createHash('sha256').update('#!/bin/sh\n').digest('hex')

function harness({ approval = 'allowed-once', hash = digest } = {}) {
  const events = []
  const ssh = {
    async upload(target, args) {
      events.push({ target, ...args })
      return { destination: args.directory, files: [{ name: 'start.sh', sha256: hash }] }
    },
  }
  const ctx = {
    tools: { register: (tool) => tool },
    approval: { request: async ({ reason }) => (events.push(reason), approval) },
  }
  return { events, tool: registerScriptDeliveryTool(ctx, ssh) }
}

test('批准一次后只上传到指定目录，默认不要求回读', async () => {
  const { tool, events } = harness()
  const result = await tool.execute(input, session)
  assert.equal(result.status, 'uploaded')
  assert.equal(result.destination, input.destination)
  assert.equal(events.length, 2)
  assert.match(events[0], /ops@host:\/opt\/deploy\/scripts/)
  assert.deepEqual(events[1], { target: input.target, directory: input.destination, files: [{ name: 'start.sh', body: '#!/bin/sh\n' }], verify: false })
  assert.equal(result.files[0].sha256, undefined)
  assert.deepEqual(await tool.execute({ action: 'status', deliveryId: result.deliveryId }, session), result)
})

test('拒绝审批或目录无效时不会上传', async () => {
  const { tool, events } = harness({ approval: 'denied' })
  for (const destination of [undefined, 'scripts', '/opt/../root', '/opt//scripts', '/']) {
    await assert.rejects(tool.execute({ ...input, destination }, session), /目录/)
  }
  assert.deepEqual(events, [])
  assert.equal((await tool.execute(input, session)).status, 'cancelled')
  assert.equal(events.length, 1)
})

test('只有显式请求且回读一致时返回校验值', async () => {
  const { tool, events } = harness()
  const result = await tool.execute({ ...input, verify: true }, session)
  assert.equal(result.status, 'verified')
  assert.equal(events[1].verify, true)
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

function batchHarness({ approve = () => 'allowed-once', transfer = (_target, args) => receipt(args), tasks } = {}) {
  const events = []
  const tool = registerScriptDeliveryTool({
    tools: { register: (tool) => tool },
    approval: { request: async (args) => (events.push({ kind: 'approval', ...args }), approve(args)) },
  }, { upload: async (target, args, options) => (events.push({ kind: 'upload', target, ...args, ...options }), transfer(target, args, options)) }, tasks)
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

test('批次只审批一次并绑定私有清单，查询对会话隔离且不泄露脚本正文', async () => {
  const args = batchInput()
  const { tool, events } = batchHarness({ approve({ reason }) {
    assert.match(reason, /ops@alpha:\/opt\/deploy\/scripts/)
    assert.match(reason, /ops@beta:\/srv\/deploy/)
    assert.ok(reason.includes(digest))
    args.targets[1].target = 'ops@other'
    args.targets[0].destination = '/wrong'
    args.targets[0].files[0].body = 'changed'
    return 'allowed-once'
  } })
  const result = await tool.execute(args, session)
  assert.deepEqual(events.map((e) => e.kind), ['approval', 'upload', 'upload'])
  assert.deepEqual(events.slice(1).map(({ target, directory, files, verify }) => ({ target, directory, files, verify })), [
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

test('批次全部先校验，拒绝重复目标目录和无效文件；拒绝审批则零上传', async () => {
  const { tool, events } = batchHarness({ approve: () => 'denied' })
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
  const result = await tool.execute(batchInput(), session)
  assert.equal(result.status, 'cancelled')
  assert.equal(result.approval, 'denied')
  assert.deepEqual(result.targets.map(({ status }) => status), ['cancelled', 'cancelled'])
  assert.deepEqual(events.map(({ kind }) => kind), ['approval'])
  assert.deepEqual(await tool.execute(statusOf(result.deliveryId), session), result)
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
  assert.deepEqual(events.map(({ kind }) => kind), ['approval', 'upload', 'upload'])
  assert.equal(events[1].verify, true)
  assert.equal(events[2].verify, true)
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
  assert.equal(events.length, 3)
})

test('可查询进行中的目标；取消不访问后续目标且保留已确认结果', async () => {
  const controller = new AbortController()
  let deliveryId
  const { tool, events } = batchHarness({ approve: async ({ reason }) => {
    deliveryId = reason.match(/（([a-f0-9-]+)）/)[1]
    assert.equal((await tool.execute(statusOf(deliveryId), session)).status, 'pending')
    return 'allowed-once'
  }, transfer: async (_target, args, { signal }) => {
    assert.equal(signal, controller.signal)
    const current = await tool.execute(statusOf(deliveryId), session)
    assert.equal(current.status, 'uploading')
    assert.deepEqual(current.targets.map(({ status }) => status), ['uploading', 'pending'])
    controller.abort()
    return receipt(args)
  } })
  const result = await tool.execute(batchInput(), { ...session, signal: controller.signal })
  assert.equal(result.status, 'partial')
  assert.deepEqual(result.targets.map(({ status }) => status), ['uploaded', 'skipped'])
  assert.equal(events.length, 2)
})

test('绑定任务允许已批准清单的子集，使用同一会话、版本和取消信号两次校验，并记录实际结果', async () => {
  const approved = approvedTask()
  approved.plan.distribution[0].files.push({ name: 'other.sh', sha256: digest })
  const controller = new AbortController()
  const calls = []
  const deploymentTask = { ...approved, status: 'distributed' }
  const { tool } = batchHarness({
    approve: () => (calls.push('approval'), 'allowed-once'),
    transfer: (_target, args) => (calls.push('upload'), receipt(args)),
    tasks: {
      assertApproved(owner, taskId, planVersion, signal) {
        assert.deepEqual([owner, taskId, planVersion, signal], ['test-session', taskLink.taskId, taskLink.planVersion, controller.signal])
        calls.push('assertApproved')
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
  assert.deepEqual(calls, ['assertApproved', 'approval', 'assertApproved', 'upload', 'recordDelivery'])
  assert.equal(result.taskId, taskLink.taskId)
  assert.equal(result.planVersion, taskLink.planVersion)
  assert.equal(result.targets[0].files[0].sha256, undefined)
  assert.deepEqual(result.deploymentTask, deploymentTask)
  assert.deepEqual(tool.output.presentationMeta(args, result), { modelDeploymentDelivery: result, modelDeploymentRealTask: deploymentTask })
  assert.deepEqual(await tool.execute(statusOf(result.deliveryId), session), result)
})

test('绑定任务时端口取自已确认方案的节点，计划外的端口不会进入审批', async () => {
  const task = approvedTask()
  task.plan.nodes = [{ target: 'ops@alpha', role: 'prefill', port: 2222 }, { target: 'ops@beta', role: 'decode' }]
  const { tool, events } = batchHarness({ tasks: { assertApproved: () => task, recordDelivery: () => task } })
  const result = await tool.execute({ ...batchInput(), ...taskLink }, session)
  assert.deepEqual(events.filter(({ kind }) => kind === 'upload').map(({ target, port }) => [target, port]), [
    ['ops@alpha', 2222], ['ops@beta', undefined],
  ])
  assert.equal(result.targets[0].port, 2222)
  assert.equal(result.targets[1].port, undefined)
  assert.match(events.find(({ kind }) => kind === 'approval').reason, /ops@alpha \(SSH 端口 2222\)/)

  const conflicting = batchInput()
  conflicting.targets[0].port = 22
  const { tool: rejected, events: rejectedEvents } = batchHarness({ tasks: { assertApproved: () => task } })
  await assert.rejects(rejected.execute({ ...conflicting, ...taskLink }, session), /使用 SSH 端口 2222，与指定的 22 不一致/)
  const undeclared = batchInput()
  undeclared.targets[1].port = 2222
  await assert.rejects(rejected.execute({ ...undeclared, ...taskLink }, session), /未登记 SSH 端口/)
  assert.deepEqual(rejectedEvents, [])
})

test('任务关联缺失参数、版本不符或清单内容不一致时不请求审批', async () => {
  const summary = approvedTask()
  const { tool, events } = batchHarness({ tasks: { assertApproved: () => summary } })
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

test('审批后任务授权失效则整批跳过、不连接、不记录为已分发', async () => {
  const summary = approvedTask()
  let recordCalls = 0
  const { tool, events } = batchHarness({
    approve: () => (summary.plan.distribution.pop(), 'allowed-once'),
    tasks: { assertApproved: () => summary, recordDelivery: () => recordCalls++ },
  })
  const result = await tool.execute({ ...batchInput(), ...taskLink }, session)
  assert.equal(result.status, 'failed')
  assert.deepEqual(result.targets.map(({ status }) => status), ['skipped', 'skipped'])
  assert.deepEqual(events.map(({ kind }) => kind), ['approval'])
  assert.equal(recordCalls, 0)
})

test('已绑定单传记录失败不改写上传结论，仍可查询', async () => {
  const { tool } = batchHarness({ tasks: {
    assertApproved: () => approvedTask(),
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
  const existing = new Map([['ops@alpha:/opt/deploy/scripts/start.sh', 'original']])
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
  assert.deepEqual(events.map(({ kind }) => kind), ['approval', 'upload', 'upload'])
  assert.deepEqual(writes, ['ops@alpha:/opt/deploy/scripts/start.sh', 'ops@beta:/srv/deploy/verify.sh'])
  assert.equal(existing.get(writes[0]), 'original')
  assert.equal(existing.get(writes[1]), 'echo 昇腾\n')
})

test('SFTP 遇到符号链接、文件或无权限时停止，不尝试创建子目录', async () => {
  for (const value of ['symlink', 'file', 'denied']) {
    const { created, sftp } = sftpFixture(new Map([['/opt', value]]))
    await assert.rejects(ensureSftpUploadDirectory(sftp, '/opt/deploy/scripts'), /无法准备上传目录 \/opt/)
    assert.deepEqual(created, [])
  }
})
