import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createTaskRuntime } from '../dsh/infrastructure/http/task-service.js'
import { openTaskStore } from '../dsh/infrastructure/storage/task-store.js'
import { createLogCollectors } from '../dsh/service/log-watch.js'

const early = '2026-01-01T00:00:00.000000000Z'
const later = '2026-01-01T00:00:01.000000000Z'
const endpoint = (target, { port = 22 }) => `${['host-a', 'host-b'].includes(target) ? 'account-1' : 'account-2'}@ssh-host:${port}`
const docker = { kind: 'docker', name: 'app', target: 'host-a' }
const journal = { ...docker, kind: 'systemd', name: 'app.service' }
const file = { ...docker, kind: 'file', name: '/var/log/app.log' }

function transport() {
  const follows = []
  function stream(target, args, options) {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), kills: 0,
      kill() { this.kills++; this.emit('close', null, 'stopped') },
    })
    follows.push({ target, args, options, child })
    return child
  }
  return { follows, stream }
}

function fixture(t, resolve = endpoint) {
  const checkpoints = new Map()
  const records = new Map()
  const { follows, stream } = transport()
  const key = (task, source) => JSON.stringify([task, source])
  const collectors = createLogCollectors({
    logCheckpoint(task, source) { return checkpoints.get(key(task, source)) },
    appendLogRecord(task, record, source, position) {
      if (!records.has(task)) records.set(task, [])
      records.get(task).push(record)
      if (position) checkpoints.set(key(task, source), position)
    },
  }, stream, resolve)
  t.after(() => collectors.close())
  function start(task, source, position) {
    if (position) checkpoints.set(key(task, source), position)
    collectors.start({ taskId: task, sources: [source] })
  }
  const messages = (task) => (records.get(task) ?? []).filter((record) => record.stream).map((record) => record.message)
  return { follows, start, messages, records, checkpoints, key, stop: collectors.stop }
}

function emit(follow, messages, { value = early, pipe = 'stdout' } = {}) {
  for (const message of messages) follow.child[pipe].write(`${value} ${message}\n`)
}

function journalEntry(follow, cursor, message) {
  follow.child.stdout.write(JSON.stringify({ __CURSOR: cursor, __REALTIME_TIMESTAMP: '1767225600000000', MESSAGE: message }) + '\n')
}

test('matching resolved endpoints share forward-only records with independent metadata and final close', (t) => {
  const { follows, start, messages, records, stop } = fixture(t)
  start('a', { ...docker, machineId: 'A', componentId: 'prefill' })
  emit(follows[0], ['INFO before join', '-----BEGIN PRIVATE KEY-----'])
  follows[0].child.stdout.write(`${early} unfinished`)
  start('b', { ...docker, target: 'host-b', port: 22, machineId: 'B', componentId: 'decode' })
  assert.equal(follows.length, 1)
  assert.deepEqual(follows[0].options, { port: undefined, purpose: 'log' })
  assert.deepEqual(messages('b'), [])
  follows[0].child.stdout.write(' private material\n')
  emit(follows[0], ['sensitive body', '-----END PRIVATE KEY-----', 'WARN request_id=req-7 token=mysecret'])
  assert.deepEqual(messages('b'), ['[REDACTED PRIVATE KEY]', '[REDACTED PRIVATE KEY]', 'WARN request_id=req-7 token=[REDACTED]'])
  assert.deepEqual(records.get('b').at(-1), {
    machineId: 'B', componentId: 'decode', message: 'WARN request_id=req-7 token=[REDACTED]',
    time: '2026-01-01T00:00:00.000Z', level: 'WARN', requestId: 'req-7', stream: 'stdout', source: '容器',
  })
  assert.equal(records.get('a').at(-1).machineId, 'A')
  const count = records.get('a').length
  stop('a')
  assert.equal(follows[0].child.kills, 0)
  emit(follows[0], ['B stays attached'])
  assert.equal(records.get('a').length, count)
  assert.equal(messages('b').at(-1), 'B stays attached')
  stop('b')
  stop('b')
  assert.equal(follows[0].child.kills, 1)
  follows[0].child.emit('error', Error('old follower should not reach any task'))
  assert.equal(records.get('b').at(-1).message, 'B stays attached')
  start('c', docker)
  assert.equal(follows.length, 2)
})

test('credential, port, and source differences never share; fallback uses exact target and port', (t) => {
  const shared = fixture(t)
  shared.start('baseline', docker)
  shared.start('different credential', { ...docker, target: 'host-c' })
  shared.start('different port', { ...docker, port: 2200 })
  shared.start('different container', { ...docker, name: 'other' })
  shared.start('different kind', { ...docker, kind: 'systemd' })
  assert.equal(shared.follows.length, 5)
  const fallback = fixture(t, () => { throw Error('not found') })
  fallback.start('first', docker)
  fallback.start('same', docker)
  fallback.start('other port', { ...docker, port: 22 })
  fallback.start('other name', { ...docker, target: 'host-b' })
  assert.equal(fallback.follows.length, 3)
})

test('disconnect reconnects compatible tasks once and filters Docker replay including same timestamp and stderr', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { follows, start, messages, records, checkpoints, key, stop } = fixture(t)
  start('a', docker)
  emit(follows[0], ['existing stdout 1', 'existing stdout 2'])
  emit(follows[0], ['existing stderr 1'], { pipe: 'stderr' })
  start('b', { ...docker, target: 'host-b' })
  start('stopped', docker)
  assert.equal(follows.length, 1)
  assert(!checkpoints.has(key('b', { ...docker, target: 'host-b' })))
  follows[0].child.emit('error', Error('connection lost; password=private'))
  follows[0].child.emit('close', 255, null)
  stop('stopped')
  t.mock.timers.tick(1000)
  assert.equal(follows.length, 2)
  assert.deepEqual(follows[1].args, ['docker', 'logs', '--follow', '--timestamps', '--since', early, 'app'])
  emit(follows[1], ['existing stdout 1', 'existing stdout 2', 'new stdout'])
  start('late fresh', docker)
  assert.equal(follows.length, 2, 'fresh reader attaches to a running resumed follow')
  emit(follows[1], ['existing stderr 1', 'new stderr'], { pipe: 'stderr' })
  assert.deepEqual(messages('a'), ['existing stdout 1', 'existing stdout 2', 'existing stderr 1', 'new stdout', 'new stderr'])
  assert.deepEqual(messages('b'), ['new stdout', 'new stderr'])
  assert.deepEqual(messages('late fresh'), ['new stderr'])
  assert.deepEqual(messages('stopped'), [])
  for (const task of ['a', 'b']) {
    assert.deepEqual(records.get(task).filter((record) => !record.stream).map((record) => record.level), ['ERROR', 'WARN'])
    assert.match(records.get(task).find((record) => record.level === 'ERROR').message, /password=\[REDACTED\]/)
  }
  assert.deepEqual(checkpoints.get(key('b', { ...docker, target: 'host-b' })), {
    stdout: { value: early, count: 3 }, stderr: { value: early, count: 2 },
  })
  assert.equal(follows[0].child.kills, 0)
})

test('different Docker replay counts and journal cursors have isolated streams', (t) => {
  const { follows, start, messages } = fixture(t)
  start('a', docker, { stdout: { value: early, count: 1 }, stderr: { value: early, count: 2 } })
  start('b', docker, { stderr: { value: early, count: 2 }, stdout: { value: early, count: 1 } })
  start('c', docker, { stdout: { value: early, count: 2 }, stderr: { value: early, count: 2 } })
  assert.equal(follows.length, 2)
  assert.deepEqual(follows[0].args, follows[1].args)
  emit(follows[0], ['one', 'two', 'three'])
  emit(follows[1], ['one', 'two', 'three'])
  assert.deepEqual(messages('a'), ['two', 'three'])
  assert.deepEqual(messages('b'), ['two', 'three'])
  assert.deepEqual(messages('c'), ['three'])
  start('late restored', docker, { stdout: { value: early, count: 1 }, stderr: { value: early, count: 2 } })
  assert.equal(follows.length, 3, 'a late restored reader needs the whole requested replay')
  start('journal A', journal, { value: 's=A;i=1' })
  start('journal B', journal, { value: 's=A;i=2' })
  assert(follows[3].args.includes("'s=A;i=1'"))
  assert(follows[4].args.includes("'s=A;i=2'"))
  journalEntry(follows[3], 's=A;i=2', 'A only')
  journalEntry(follows[4], 's=A;i=3', 'B only')
  assert.deepEqual(messages('journal A'), ['A only'])
  assert.deepEqual(messages('journal B'), ['B only'])
})

test('file watchers distinguish fresh tail from restored tail and flush trailing records before reconnect', (t) => {
  const { follows, start, messages, records } = fixture(t)
  start('fresh', file)
  start('restored', file, { value: 'started' })
  assert.deepEqual(follows[0].args, ['tail', '-n', '100', '-F', '--', file.name])
  assert.deepEqual(follows[1].args, ['tail', '-n', '0', '-F', '--', file.name])
  follows[1].child.stdout.write('complete\nunterminated')
  start('second restored', file, { value: 'started' })
  assert.equal(follows.length, 2)
  follows[1].child.emit('close', 255, null)
  assert.deepEqual(messages('restored'), ['complete', 'unterminated'])
  assert.deepEqual(messages('second restored'), [])
  assert.match(records.get('second restored').at(-1).message, /中断期间可能缺失记录/)
  assert.deepEqual(messages('fresh'), [])
})

test('runtime restores separate sessions via the same shared path, without archive or ownership leakage', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'log-sharing-'))
  const { follows, stream } = transport()
  let store, runtime
  const dispatch = async (url, body, headers = {}) => {
    const response = await runtime.dispatch({
      method: body === undefined ? 'GET' : 'POST', url, headers: new Headers(headers),
      body: body === undefined ? undefined : [Buffer.from(JSON.stringify(body))],
    })
    return { status: response.status, body: await response.json() }
  }
  function open() {
    store = openTaskStore({ directory })
    runtime = createTaskRuntime({ store, stream, targetKey: endpoint })
    runtime.resume()
  }
  try {
    open()
    const a = await dispatch('/log-watches', { model: 'm', owner: 'session-a', sources: [{ ...docker, componentId: 'A' }] })
    const b = await dispatch('/log-watches', { model: 'm', owner: 'session-b', sources: [{ ...docker, target: 'host-b', componentId: 'B' }] })
    assert.equal(a.status, 201)
    assert.equal(b.status, 201)
    assert.notEqual(a.body.taskId, b.body.taskId)
    assert.notEqual(a.body.viewKey, b.body.viewKey)
    assert.equal(follows.length, 1)
    emit(follows[0], ['first live record'])
    await runtime.close()
    assert.equal(follows[0].child.kills, 1)
    store.close()
    open()
    assert.equal(follows.length, 2)
    assert(follows[1].args.includes('--since'))
    emit(follows[1], ['first live record'])
    emit(follows[1], ['after restoration'], { value: later })
    for (const [label, view] of [['A', a.body], ['B', b.body]]) {
      const logs = await dispatch(`/tasks/${view.taskId}/logs`, undefined, { 'x-log-view': view.viewKey })
      assert.deepEqual(logs.body.logs.map(({ componentId, message }) => [componentId, message]), [[label, 'first live record'], [label, 'after restoration']])
    }
    assert.equal((await dispatch(`/tasks/${a.body.taskId}/logs`, undefined, { 'x-log-view': b.body.viewKey })).status, 404)
    assert.equal((await dispatch(`/tasks/${a.body.taskId}/stop-log-watch`, { owner: 'session-b' })).status, 404)
    assert.equal((await dispatch(`/tasks/${a.body.taskId}/stop-log-watch`, { owner: 'session-a' })).status, 200)
    assert.equal(follows[1].child.kills, 0)
    assert.equal((await dispatch(`/tasks/${b.body.taskId}/stop-log-watch`, { owner: 'session-b' })).status, 200)
    assert.equal(follows[1].child.kills, 1)
  } finally {
    await runtime?.close()
    store?.close()
    await rm(directory, { recursive: true, force: true })
  }
})
