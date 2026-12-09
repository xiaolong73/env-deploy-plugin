import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createScriptRuns, MAX_ACTIVE_SCRIPT_RUNS } from '../dsh/service/script-runs.js'
import { registerScriptRunTool } from '../dsh/tools/script-run-tool.js'

const caller = (id = 'alice', signal) => ({ agent: { session: { id } }, signal })
const first = { target: 'ops@one', path: '/opt/service/start.sh', kind: 'script' }
const second = { ...first, target: 'ops@two' }
const batch = { action: 'batch', taskId: 'task-1', planVersion: 2, requestId: 'rank-group', stage: 'start', runs: [first, second] }
const complete = ({ child, command }, code = 0, marker = true) => {
  if (marker) child.stdout.write(`${command.at(-1).slice(1, -1)}\n`)
  child.emit('close', code)
}

function setup(t, { resolveTarget, assertRunning, failLaunch,
  nodes = [{ target: first.target, port: 2222 }, { target: second.target }] } = {}) {
  const launches = []
  const assertions = []
  const tracker = createScriptRuns({ launch(target, command, options) {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() {} })
    launches.push({ target, command, options, child })
    if (failLaunch?.(target)) throw new Error('test transport failure')
    return child
  } })
  t.after(() => tracker.dispose())
  const tool = registerScriptRunTool({ tools: { register: (definition) => definition } }, tracker, {
    async assertRunning(owner, taskId, planVersion, signal, stage) {
      assertions.push({ owner, taskId, planVersion, stage })
      await assertRunning?.({ owner, taskId, planVersion, signal, stage })
      return { id: taskId, planVersion, plan: { nodes } }
    },
  }, resolveTarget)
  return { tool, launches, assertions, submit: (input = batch, context = caller()) => tool.execute(input, context),
    status: (requestId, context = caller()) => tool.execute({ action: 'status', requestId }, context) }
}

test('one explicit batch launches every node before any exit and returns owner-scoped script status', async (t) => {
  const { tool, submit, status, launches, assertions } = setup(t)
  const receipt = await submit()
  assert.equal(receipt.requestId, batch.requestId)
  assert.deepEqual(receipt.runs.map(({ target, status }) => [target, status]), [[first.target, 'connecting'], [second.target, 'connecting']])
  assert.deepEqual(launches.map(({ target, options }) => [target, options.port]), [[first.target, 2222], [second.target, undefined]])
  assert.deepEqual(assertions, [{ owner: 'alice', taskId: 'task-1', planVersion: 2, stage: 'start' }])
  assert.ok(!tool.output.render(null, receipt)[0].text.includes(receipt.viewId))
  launches[0].child.stdout.write(`${launches[0].command.at(-1).slice(1, -1)}\n`)
  assert.equal((await status(batch.requestId)).runs[0].status, 'running')
  complete(launches[0])
  complete(launches[1], 255)
  const runIds = receipt.runs.map(({ runId }) => runId)
  const byRun = await submit({ action: 'status', runIds })
  assert.deepEqual(byRun.runs.map(({ status, exitCode }) => [status, exitCode]), [['succeeded', 0], ['disconnected', undefined]])
  assert.deepEqual((await submit({ action: 'status', runIds }, caller('bob'))).runs, runIds.map((runId) => ({ runId, status: 'unavailable' })))
  await assert.rejects(status(batch.requestId, caller('bob')), /不可用/)
})

test('only explicit same-version dependencies gate waves; pending never queues a delayed start', async (t) => {
  const { submit, launches } = setup(t)
  const proxy = { ...batch, requestId: 'proxy', after: [batch.requestId], runs: [{ ...first, path: '/opt/service/proxy.sh' }] }
  await assert.rejects(submit(proxy), /不属于当前会话/)
  await submit()
  await assert.rejects(submit(proxy), /未全部成功退出/)
  const independent = { ...batch, requestId: 'no-dependency', runs: [{ ...second, path: '/opt/service/independent.sh' }] }
  await submit(independent)
  assert.equal(launches.length, 3)
  complete(launches[0])
  complete(launches[1])
  assert.equal(launches.length, 3, 'no queued side effect after dependencies succeed')
  await assert.rejects(submit({ ...proxy, planVersion: 3 }), /不属于当前会话/)
  await submit(proxy)
  assert.equal(launches.length, 4)
})

test('failed, disconnected or markerless prerequisites never authorize the dependent batch', async (t) => {
  const { submit, launches } = setup(t)
  const states = [[7, true], [255, true], [0, false]]
  for (const [index, [code, marker]] of states.entries()) {
    const prerequisite = { ...batch, requestId: `prerequisite-${index}`, runs: [{ ...first, path: `/opt/service/prerequisite-${index}.sh` }] }
    await submit(prerequisite)
    complete(launches[index], code, marker)
    const proxy = { ...batch, requestId: `proxy-${index}`, after: [prerequisite.requestId], runs: [second] }
    await assert.rejects(submit(proxy), /未全部成功退出/)
  }
  assert.equal(launches.length, states.length)
})

test('batch preflights all paths, nodes, ports, alias identities, and phase without launch', async (t) => {
  const { submit, launches } = setup(t, { resolveTarget: async (target) => ({ hostname: target === first.target ? 'Machine.Example' : 'machine.example.' }) })
  for (const [overrides, expected] of [
    [{ runs: [first, { ...second, path: '/opt/../bad.sh' }] }, /路径|目录/],
    [{ runs: [first, { ...second, target: 'outside-plan' }] }, /不在已确认部署节点中/],
    [{ runs: [first, { ...second, port: 2223 }] }, /未登记 SSH 端口/],
    [{ runs: [first, { ...second, kind: 'image' }] }, /属于资源准备阶段/],
    [{ stage: 'verify' }, /仅支持 prepare 或 start/],
    [{ runs: Array(MAX_ACTIVE_SCRIPT_RUNS + 1).fill(first) }, /条脚本/],
    [{ after: [batch.requestId] }, /不能依赖自身/],
    [{}, /同一主机/],
  ]) await assert.rejects(submit({ ...batch, ...overrides }), expected)
  assert.equal(launches.length, 0)
})

test('concurrent replays use one launch per node, even after completion or an unknown outcome', async (t) => {
  const { submit, launches } = setup(t, { failLaunch: (target) => target === first.target })
  const [one, two] = await Promise.all([submit(), submit()])
  assert.deepEqual(one, two)
  assert.deepEqual(one.runs.map(({ status }) => status), ['disconnected', 'connecting'])
  complete(launches[1])
  assert.deepEqual((await submit()).runs.map(({ status }) => status), ['disconnected', 'succeeded'])
  await assert.rejects(submit({ ...batch, runs: [second] }), /绑定到另一批/)
  await assert.rejects(submit({ ...batch, requestId: 'not-a-retry' }), /已提交过同一主机/)
  assert.equal(launches.length, 2)
})

test('capacity failure leaves the whole batch unstarted and after a free slot caller may submit again', async (t) => {
  const { submit, launches } = setup(t)
  for (let i = 0; i < MAX_ACTIVE_SCRIPT_RUNS - 1; i++) await submit({ ...first, target: `legacy-${i}` })
  await assert.rejects(submit(), /本批次未启动/)
  assert.equal(launches.length, MAX_ACTIVE_SCRIPT_RUNS - 1)
  complete(launches[0])
  await submit()
  assert.equal(launches.length, MAX_ACTIVE_SCRIPT_RUNS + 1)
})

test('a full coordinated group uses the tracker bound without a hidden smaller chunk size', async (t) => {
  const runs = Array.from({ length: MAX_ACTIVE_SCRIPT_RUNS }, (_, i) => ({ ...first, target: `node-${i}` }))
  const { submit, launches } = setup(t, { nodes: runs.map(({ target }) => ({ target })) })
  const receipt = await submit({ ...batch, runs })
  assert.equal(launches.length, MAX_ACTIVE_SCRIPT_RUNS)
  assert.ok(receipt.runs.every(({ status }) => status === 'connecting'))
  assert.deepEqual(receipt.runs.map(({ target }) => target), runs.map(({ target }) => target))
})

test('cancellation before wave admission does not open any SSH streams', async (t) => {
  const cancellation = new AbortController()
  const { submit, launches } = setup(t, { resolveTarget: async () => { cancellation.abort(); return undefined } })
  await assert.rejects(submit(batch, caller('alice', cancellation.signal)), { name: 'AbortError' })
  assert.equal(launches.length, 0)
})

test('compact receipts and dependency outcomes survive eviction from the workbench recent-run list', async (t) => {
  const { submit, status, launches } = setup(t)
  const receipt = await submit()
  complete(launches[0])
  complete(launches[1])
  for (let i = 0; i < MAX_ACTIVE_SCRIPT_RUNS; i++) {
    await submit({ ...first, target: `legacy-${i}` })
    complete(launches.at(-1))
  }
  assert.deepEqual((await status(batch.requestId)).runs.map(({ status }) => status), ['succeeded', 'succeeded'])
  assert.equal((await submit({ action: 'status', runIds: [receipt.runs[0].runId] })).runs[0].status, 'succeeded')
  await submit({ ...batch, requestId: 'proxy', after: [batch.requestId], runs: [{ ...second, path: '/opt/service/proxy.sh' }] })
  assert.equal(launches.length, MAX_ACTIVE_SCRIPT_RUNS + 3)
})
