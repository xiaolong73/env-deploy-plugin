import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { setTimeout as wait } from 'node:timers/promises'
import { test } from 'node:test'
import { createSsh2Backend } from '../dsh/infrastructure/ssh/ssh2-backend.js'
import { createSshService } from '../dsh/infrastructure/ssh/ssh-service.js'
import { createInferenceVerifier } from '../dsh/service/inference-verification.js'

const target = { hostname: 'node.test', user: 'ops', port: 2222 }
const request = { directory: '/opt', files: [{ name: 'script.sh', body: 'true' }] }
const pause = () => new Promise((resolve) => setImmediate(resolve))
const rejectedOpen = (reason = 1) => Object.assign(new Error('(SSH) Channel open failure: open failed'), { reason })

function fixture(t, { quota, onExec, onSftp } = {}) {
  const clients = []
  const backend = createSsh2Backend({
    quota, getTargetPassword: () => 'fixture', getDefaultPrivateKey: () => null,
    createClient() {
      const client = new EventEmitter()
      client.number = clients.push(client)
      client.connect = () => queueMicrotask(() => client.emit('ready'))
      client.destroy = () => { client.destroyed = true; client.emit('close') }
      client.execs = []
      client.uploads = []
      client.exec = (command, done) => {
        client.execs.push(command)
        onExec?.(client, command, done)
      }
      client.sftp = (done) => {
        client.uploads.push('sftp')
        onSftp?.(client, done)
      }
      return client
    },
  })
  t.after(() => backend.dispose())
  return { backend, clients }
}

function channel() {
  const ch = new PassThrough()
  ch.stderr = new PassThrough()
  ch.end = () => ch
  ch.close = () => { ch.closeRequested = true }
  ch.complete = (stdout = '', code = 0) => {
    if (stdout) ch.write(stdout)
    ch.emit('close', code)
  }
  return ch
}

function sftpChannel() {
  return Object.assign(new EventEmitter(), {
    lstat: (_path, done) => done(null, { isDirectory: () => true }),
    realpath: (path, done) => done(null, path),
    writeFile: (_path, _body, _options, done) => done(),
    rename: (_from, _to, done) => done(),
    end() { this.closeRequested = true },
  })
}

function follow(backend, command = 'log') {
  const handle = backend.stream(target, command, { purpose: 'log' })
  const outcome = new Promise((resolve) => {
    handle.on('error', resolve)
    handle.on('close', resolve)
  })
  return { handle, outcome }
}

test('log reservation, shared exec/SFTP accounting and confirmed close', async (t) => {
  const log = channel()
  const second = channel()
  const session = sftpChannel()
  const { backend, clients } = fixture(t, {
    quota: { maxChannels: 2, maxLogChannels: 1 },
    onExec(_client, name, done) {
      const ch = name === 'log' ? log : name === 'next-log' ? second : channel()
      done(null, ch)
      if (name === 'exec') ch.complete('ok')
    },
    onSftp: (_client, done) => done(null, session),
  })
  const first = follow(backend)
  const next = follow(backend, 'next-log')
  await backend.upload(target, request)
  assert.equal(session.closeRequested, true)
  const exec = backend.run(target, 'exec')
  await pause()
  assert.deepEqual(clients[0].execs, ['log'])
  session.emit('end') // EOF is not channel close.
  await pause()
  assert.deepEqual(clients[0].execs, ['log'])
  session.emit('close')
  assert.equal(await exec, 'ok')
  first.handle.kill()
  await first.outcome
  assert.equal(log.closeRequested, true)
  await pause()
  assert.deepEqual(clients[0].execs, ['log', 'exec'])
  log.emit('close')
  await pause()
  assert.deepEqual(clients[0].execs, ['log', 'exec', 'next-log'])
  next.handle.kill()
  second.emit('close')
})

test('in-flight opening survives abort until late confirmation and peer close', async (t) => {
  let openSftp
  const { backend, clients } = fixture(t, {
    quota: { maxChannels: 1 },
    onSftp: (_client, done) => { openSftp = done },
    onExec: (_client, _command, done) => { const ch = channel(); done(null, ch); ch.complete('safe') },
  })
  const controller = new AbortController()
  const upload = assert.rejects(backend.upload(target, request, { signal: controller.signal }), { name: 'AbortError' })
  await pause()
  controller.abort()
  await upload
  const exec = backend.run(target, 'exec')
  const sftp = sftpChannel()
  openSftp(null, sftp)
  await pause()
  assert.equal(sftp.closeRequested, true)
  assert.deepEqual(clients[0].execs, [])
  sftp.emit('close')
  assert.equal(await exec, 'safe')
})

test('log and normal queue limits reserve waiting capacity; abort and deadlines remove waiters', async (t) => {
  const log = channel()
  const hold = channel()
  const { backend, clients } = fixture(t, {
    quota: { maxChannels: 2, maxLogChannels: 1, maxQueued: 2, maxLogQueued: 1, queueTimeout: 35 },
    onExec: (_client, name, done) => done(null, name === 'log' ? log : hold),
  })
  const activeLog = follow(backend)
  const queuedLog = follow(backend, 'queued-log')
  const logOverflow = follow(backend, 'overflow-log')
  const activeNormal = backend.stream(target, 'hold')
  const control = new AbortController()
  const cancelled = assert.rejects(backend.run(target, 'cancelled', { signal: control.signal }), { name: 'AbortError' })
  const overflow = assert.rejects(backend.run(target, 'overflow'), { code: 'SSH_CHANNEL_QUEUE_FULL' })
  assert.equal((await logOverflow.outcome).code, 'SSH_CHANNEL_QUEUE_FULL')
  await overflow
  control.abort()
  await cancelled
  await assert.rejects(backend.run(target, 'queued-normal'), { code: 'SSH_CHANNEL_QUEUE_TIMEOUT' })
  assert.equal((await queuedLog.outcome).code, 'SSH_CHANNEL_QUEUE_TIMEOUT')
  assert.deepEqual(clients[0].execs, ['log', 'hold'])
  activeLog.handle.kill()
  activeNormal.kill()
  log.emit('close')
  hold.emit('close')
})

test('a stuck close retires only its generation and lets healthy channels drain', async (t) => {
  const bad = channel()
  const good = channel()
  const { backend, clients } = fixture(t, {
    quota: { maxChannels: 2, maxLogChannels: 1, closeTimeout: 20, drainTimeout: 200 },
    onExec(_client, name, done) {
      const ch = { bad, good }[name] ?? channel()
      done(null, ch)
      if (name === 'fresh') ch.complete('fresh')
    },
  })
  const retired = follow(backend, 'bad')
  const healthy = backend.run(target, 'good')
  const queued = assert.rejects(backend.run(target, 'queue'), { code: 'SSH_CHANNEL_CLOSE_TIMEOUT' })
  await pause()
  retired.handle.kill()
  await queued
  assert.equal(await backend.run(target, 'fresh'), 'fresh')
  assert.equal(clients.length, 2)
  assert.equal(clients[0].destroyed, undefined)
  good.complete('healthy')
  assert.equal(await healthy, 'healthy')
  assert.equal(clients[0].destroyed, true)
  assert.equal(clients[1].destroyed, undefined)
})

test('orphaned close forces bounded cleanup, not replacement or unrelated transports', async (t) => {
  const channels = []
  const { backend, clients } = fixture(t, {
    quota: { maxChannels: 2, maxLogChannels: 1, closeTimeout: 15, drainTimeout: 20 },
    onExec: (_client, _name, done) => { const ch = channel(); channels.push(ch); done(null, ch) },
  })
  const active = follow(backend)
  backend.stream(target, 'healthy-peer').on('error', () => {})
  backend.stream({ ...target, port: 2223 }, 'different-transport').on('error', () => {})
  await pause()
  active.handle.kill()
  await wait(50)
  assert.equal(clients[0].destroyed, true)
  assert.equal(clients[1].destroyed, undefined)
  assert.equal(backend.stats().connections, 1)
})

test('concurrent explicit rejection retries once on one fresh generation, then rate limits persistent refusal', async (t) => {
  const callbacks = []
  const { backend, clients } = fixture(t, {
    onExec(client, _command, done) {
      if (client.number === 1) callbacks.push(done)
      else done(rejectedOpen())
    },
    onSftp: (_client, done) => done(rejectedOpen(4)),
  })
  const first = assert.rejects(backend.run(target, 'first'), { code: 'SSH_CHANNEL_OPEN_REJECTED' })
  const second = assert.rejects(backend.run(target, 'second'), { code: 'SSH_CHANNEL_OPEN_REJECTED' })
  await pause()
  for (const done of callbacks) done(rejectedOpen())
  await Promise.all([first, second])
  assert.deepEqual(clients.map((client) => client.execs), [['first', 'second'], ['first', 'second']])
  await assert.rejects(backend.upload(target, request), { code: 'SSH_CHANNEL_OPEN_REJECTED' })
  assert.equal(clients.length, 2)
  assert.equal(clients[0].destroyed, true)
})

test('SFTP retries explicit pre-subsystem refusal but never retries an upload write failure', async (t) => {
  let writes = 0
  const { backend, clients } = fixture(t, {
    onSftp(client, done) {
      if (client.number === 1) return done(rejectedOpen(4))
      const session = sftpChannel()
      session.writeFile = (_path, _body, _options, cb) => { writes++; cb(new Error('write outcome unknown')) }
      done(null, session)
    },
  })
  await assert.rejects(backend.upload(target, request), /write outcome unknown/)
  assert.deepEqual(clients.map(({ uploads }) => uploads), [['sftp'], ['sftp']])
  assert.equal(writes, 1)
})

test('uncertain exec callback failures and accepted inference are never replayed', async (t) => {
  const { backend, clients } = fixture(t, {
    onExec(_client, command, done) {
      if (command === 'uncertain') return done(new Error('(SSH) Channel open failure: open failed'))
      const ch = channel()
      done(null, ch)
      ch.complete('', 52)
    },
  })
  await assert.rejects(backend.run(target, 'uncertain'), /Channel open failure/)
  const result = await backend.run(target, 'inference', { captureResult: true })
  assert.equal(result.exitCode, 52)
  assert.equal(clients.length, 1)
  assert.deepEqual(clients[0].execs, ['uncertain', 'inference'])
})

test('SSH-backed inference verifies health, models and exactly one POST with all log slots occupied', async (t) => {
  const logChannels = []
  const { backend, clients } = fixture(t, {
    onExec(_client, command, done) {
      const ch = channel()
      done(null, ch)
      if (command.startsWith('follow')) { logChannels.push(ch); return }
      if (command.includes('/v1/health')) ch.complete('\n200')
      else if (command.includes('/v1/models')) ch.complete('{"data":[{"id":"fixture"}]}\n200')
      else ch.complete('{"model":"fixture","choices":[{"message":{"content":"Hello"}}]}\n200')
    },
  })
  const service = await createSshService({
    trust: JSON.stringify({ alias: { hostname: 'node.test', username: 'ops', port: 2222 } }),
    configPath: null, available: async () => true, createBackend: () => backend,
  })
  assert.equal(service.targetKey('alias'), service.targetKey('ops@NODE.test', { port: 2222 }))
  assert.notEqual(service.targetKey('alias'), service.targetKey('alias', { port: 2223 }))
  const handles = Array.from({ length: 5 }, (_, index) => service.stream('alias', `follow ${index}`, { purpose: 'log' }))
  await pause()
  assert.equal(logChannels.length, 4)
  const verifier = createInferenceVerifier({ ssh: service, target: 'alias', baseUrl: 'http://127.0.0.1:8000', model: 'fixture' })
  assert.equal((await verifier.readiness()).status, 'ready')
  assert.equal((await verifier.infer()).status, 'verified')
  assert.equal(clients.length, 1)
  assert.equal(clients[0].execs.filter((command) => command.includes('--data-binary')).length, 1)
  assert.equal(clients[0].execs.filter((command) => command.startsWith('curl') && !command.includes('--data-binary')).length, 2)
  assert.equal(logChannels.length, 4)
  for (const handle of handles) handle.kill()
  for (const ch of logChannels) ch.emit('close')
})
