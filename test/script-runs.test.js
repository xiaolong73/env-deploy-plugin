import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createScriptRuns } from '../dsh/service/script-runs.js'
import { registerScriptRunTool } from '../dsh/tools/script-run-tool.js'

const user = { agent: { session: { id: 'alice' } }, callId: 'call' }
const input = { target: 'ops@node-01', path: '/opt/model ops/download.sh', kind: 'weights' }
function setup(t, outcome = 'allowed-once', deploymentTasks) {
  const launches = []
  const approvals = []
  const tracker = createScriptRuns({ launch(target, command, options) {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() {} })
    launches.push({ target, command, options, child })
    return child
  } })
  t.after(() => tracker.dispose())
  const ctx = { tools: { register: (tool) => tool }, approval: { request: async ({ reason }) => (approvals.push(reason), outcome) } }
  const tool = registerScriptRunTool(ctx, tracker, deploymentTasks)
  const response = (viewId) => tracker.response(new Request('http://localhost/runs', { headers: viewId ? { 'x-run-view': viewId } : undefined }))
  return { tool, launches, approvals, response }
}

test('脚本必须经审批，拒绝或不安全路径均不打开 SSH', async (t) => {
  const { tool, launches, approvals } = setup(t, 'denied')
  for (const path of ['download.sh', '/opt/../download.sh', '//opt/download.sh', '/opt/download.sh; id']) {
    await assert.rejects(tool.execute({ ...input, path }, user), /路径|目录/)
  }
  assert.equal(approvals.length, 0)
  await assert.rejects(tool.execute(input, user), /未获批准/)
  assert.equal(launches.length, 0)
})

test('准备输出实时可读，只有执行信号才转为运行中，退出码来自远端', async (t) => {
  const { tool, launches, response } = setup(t)
  const starting = await tool.execute(input, user)
  const { child, command, target } = launches[0]
  assert.equal(target, input.target)
  assert.ok(command.includes("'/opt/model ops/download.sh'"))
  assert.equal(starting.status, 'connecting')
  assert.equal(response().status, 404)
  const marker = command.at(-1).slice(1, -1)
  child.stdout.write(`${marker}\n`)
  child.stderr.write('Fetching files: 12%\rFetching files: 30%\r')
  child.stdout.write('token=hidden')
  let page = await response(starting.viewId).json()
  assert.equal(page.runs[0].status, 'running')
  assert.equal(page.runs[0].lastLog.message, 'Fetching files: 30%')
  assert.equal(page.logs.at(-1).componentId, starting.runId)
  assert.equal(page.logs.at(-1).source, '权重下载')
  child.emit('close', 3)
  page = await response(starting.viewId).json()
  assert.equal(page.runs[0].status, 'failed')
  assert.equal(page.runs[0].exitCode, 3)
  assert.match(page.runs[0].lastLog.message, /REDACTED/)
  assert.doesNotMatch(JSON.stringify(page), /hidden/)
  assert.ok(!tool.output.render(null, starting)[0].text.includes(starting.viewId))
})

test('并行脚本按机器区分；SSH 断线不会伪造远端退出结果', async (t) => {
  const { tool, launches, response } = setup(t)
  const one = await tool.execute(input, user)
  const two = await tool.execute({ ...input, target: 'ops@node-02', kind: 'image' }, user)
  assert.equal(one.viewId, two.viewId)
  launches[0].child.emit('close', 255)
  launches[1].child.stdout.write(`${launches[1].command.at(-1).slice(1, -1)}\n`)
  launches[1].child.emit('close', 0)
  const { runs } = await response(one.viewId).json()
  assert.deepEqual(runs.map(({ target, status, exitCode }) => [target, status, exitCode]), [
    ['ops@node-02', 'succeeded', 0], ['ops@node-01', 'disconnected', undefined],
  ])
  const other = await tool.execute(input, { agent: { session: { id: 'bob' } } })
  assert.notEqual(one.viewId, other.viewId)
})

test('关联任务时运行端口取自已确认方案的节点，计划外的端口不会进入审批', async (t) => {
  const tasks = {
    assertApproved: async () => ({ id: 'task-1', planVersion: 2, plan: { nodes: [{ target: input.target, role: 'prefill', port: 2222 }] } }),
  }
  const { tool, launches, approvals, response } = setup(t, 'allowed-once', tasks)
  const run = await tool.execute({ ...input, stage: 'prepare', taskId: 'task-1', planVersion: 2 }, user)
  assert.equal(run.status, 'connecting')
  assert.equal(launches[0].options.port, 2222)
  assert.match(approvals[0], /SSH 端口 2222/)
  const { runs: [{ stage, taskId, planVersion }] } = await response(run.viewId).json()
  assert.deepEqual({ stage, taskId, planVersion }, { stage: 'prepare', taskId: 'task-1', planVersion: 2 })
  launches[0].child.emit('close', 0)
  await assert.rejects(tool.execute({ ...input, target: 'ops@node-02', taskId: 'task-1', planVersion: 2, port: 22 }, user), /不在已确认部署节点中/)
  const undeclared = { assertApproved: async () => ({ id: 'task-1', planVersion: 2, plan: { nodes: [{ target: input.target, role: 'prefill' }] } }) }
  const plain = setup(t, 'allowed-once', undeclared)
  await assert.rejects(plain.tool.execute({ ...input, taskId: 'task-1', planVersion: 2, port: 2222 }, user), /未登记 SSH 端口/)
  assert.equal(approvals.length, 1)
  assert.equal(plain.approvals.length, 0)
})

test('重复调用不重复启动同一主机脚本，未收到启动信号不报成功', async (t) => {
  const { tool, launches, response } = setup(t)
  const run = await tool.execute(input, user)
  await assert.rejects(tool.execute(input, user), /请勿重复启动/)
  assert.equal(launches.length, 1)
  launches[0].child.emit('close', 0)
  assert.equal((await response(run.viewId).json()).runs[0].status, 'failed')
})

test('镜像输出按执行标识隔离，近期窗口固定为 60 行', async (t) => {
  const { tool, launches, response } = setup(t)
  const run = await tool.execute({ ...input, kind: 'image' }, user)
  const { child, command } = launches[0]
  child.stdout.write(`${command.at(-1).slice(1, -1)}\n`)
  for (let i = 0; i < 80; i++) child.stdout.write(`Layer progress ${i}\r`)
  const page = await response(run.viewId).json()
  assert.equal(page.logs.length, 60)
  assert.equal(page.logs[0].message, 'Layer progress 20')
  assert.equal(page.runs[0].lastLog.message, 'Layer progress 79')
  assert.ok(page.logs.every((log) => log.componentId === run.runId && log.source === '镜像拉取'))
})

test('终端输出保留空行、缩进、换行分隔和末行，并隔离宿主状态', async (t) => {
  const { tool, launches, response } = setup(t)
  const run = await tool.execute(input, user)
  const { child, command } = launches[0]
  child.stdout.write(`${command.at(-1).slice(1, -1)}\r`)
  child.stdout.write('\n  traceback:\r')
  child.stdout.write('\n\n\t  at run()\n')
  child.stderr.write('\u001b[31mtoken=secret\u001b[0m\r')
  child.stdout.write('done')
  child.emit('close', 0)
  const page = await response(run.viewId).json()
  const records = page.logs.filter(({ stream }) => stream)
  assert.deepEqual(records.map(({ stream, message, lineEnding }) => [stream, message, lineEnding]), [
    ['stdout', '  traceback:', '\r\n'], ['stdout', '', '\n'], ['stdout', '\t  at run()', '\n'],
    ['stderr', 'token=[REDACTED]', '\r'], ['stdout', 'done', ''],
  ])
  assert.doesNotMatch(JSON.stringify(page), /secret|DSH_SCRIPT_START/)
  assert.equal(page.runs[0].lastLog.message, 'done')
})

test('终端原文解码跨块 UTF-8，并跳过私钥块', async (t) => {
  const { tool, launches, response } = setup(t)
  const run = await tool.execute(input, user)
  const { child, command } = launches[0]
  child.stdout.write(`${command.at(-1).slice(1, -1)}\n`)
  child.stdout.write('-----BEGIN OPENSSH PRIVATE KEY-----\n\nprivate-material\n')
  child.stdout.write('-----END OPENSSH PRIVATE KEY-----\n')
  const bytes = Buffer.from('  中文\n')
  child.stdout.write(bytes.subarray(0, 3))
  child.stdout.write(bytes.subarray(3))
  const page = await response(run.viewId).json()
  assert.doesNotMatch(JSON.stringify(page), /private-material|PRIVATE KEY/)
  assert.deepEqual(page.logs.filter(({ stream }) => stream).map(({ message }) => message), ['  中文'])
})
