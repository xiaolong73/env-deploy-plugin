import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { createSshService } from '../dsh/infrastructure/ssh/ssh-service.js'
import { createSsh2Backend } from '../dsh/infrastructure/ssh/ssh2-backend.js'

const key = Buffer.from('test-only host key bytes')
const pin = `SHA256:${createHash('sha256').update(key).digest('base64url').replace(/-/g, '+').replace(/_/g, '/')}`
const trust = JSON.stringify({ 'node.test': { port: 2222, fingerprints: [pin] } })

class Client extends EventEmitter {
  connect(options) { this.options = options }
  destroy() { this.destroyed = true; this.emit('close') }
  exec(_command, callback) {
    const channel = new PassThrough()
    channel.stderr = new PassThrough()
    channel.close = () => channel.emit('close', null)
    callback(null, channel)
    queueMicrotask(() => channel.emit('close', 0))
  }
  ready() {
    if (this.options.hostVerifier(key)) this.emit('ready')
    else this.emit('error', new Error('host verifier rejected key'))
  }
}

async function fixture(t, overrides = {}) {
  const clients = []
  let cliCalls = 0
  const cli = {
    kind: 'ssh-cli',
    run: async () => { cliCalls++; return 'cli' },
    effective: async (target) => ({ hostname: target, user: null, port: 2200 }),
    upload: async (_target, { directory }) => { cliCalls++; return { destination: directory, files: [] } },
  }
  const service = await createSshService({
    trust, mode: 'auto', cli, available: async () => true,
    createBackend: (options) => createSsh2Backend({
      ...options, password: 'test-only', ...overrides,
      createClient: () => { const client = new Client(); clients.push(client); return client },
    }),
  })
  t.after(() => service.dispose())
  return { service, clients, cli, cliCalls: () => cliCalls }
}

test('uses OpenSSH for aliases and explicit CLI mode; rejects malformed trust', async (t) => {
  const { service, cli, clients } = await fixture(t)
  assert.equal(await service.run('local-alias', ['hostname']), 'cli')
  assert.deepEqual(await service.resolveTarget('local-alias'), {
    hostname: 'local-alias', user: null, port: 2200, transport: 'ssh-cli',
  })
  assert.equal(clients.length, 0)
  assert.equal('backendFor' in service, false)
  await assert.rejects(createSshService({ mode: 'auto', trust: '{' }), /DSH_DEPLOY_SSH_TRUST/)
  const forced = await createSshService({ mode: 'cli', trust: '{', cli })
  t.after(() => forced.dispose())
  assert.equal(await forced.run('user@node.test', ['hostname']), 'cli')
  const missing = await createSshService({ mode: 'auto', trust, cli, available: async () => false })
  t.after(() => missing.dispose())
  await assert.rejects(missing.run('user@node.test', ['hostname']), /ssh2 不可用/)
})

test('reuses concurrent handshakes with the configured port and never falls back on key mismatch', async (t) => {
  const { service, clients, cliCalls } = await fixture(t)
  const first = service.run('ops@node.test', ['hostname'])
  const second = service.run('ops@NODE.test', ['hostname'])
  await Promise.resolve()
  assert.equal(clients.length, 1)
  assert.equal(clients[0].options.port, 2222)
  assert.equal(clients[0].options.username, 'ops')
  assert.deepEqual(await service.resolveTarget('ops@node.test'), { hostname: 'node.test', user: 'ops', port: 2222, transport: 'ssh2' })
  clients[0].ready()
  await Promise.all([first, second])
  clients[0].destroy()
  const rejected = assert.rejects(service.run('ops@node.test', ['hostname']), /主机密钥校验失败/)
  await Promise.resolve()
  assert.equal(clients[1].options.hostVerifier(Buffer.from('wrong key')), false)
  clients[1].emit('error', new Error('failure'))
  await rejected
  assert.equal(cliCalls(), 0)
})

test('disposal releases both ready and handshaking clients and refuses new work', async (t) => {
  const { service, clients } = await fixture(t)
  const ready = service.run('ops@node.test', ['hostname'])
  await Promise.resolve()
  clients[0].ready()
  await ready
  const pending = assert.rejects(service.run('other@node.test', ['hostname']), /已停止/)
  await Promise.resolve()
  service.dispose()
  await pending
  assert.equal(clients.length, 2)
  assert.ok(clients.every((client) => client.destroyed))
  await assert.rejects(service.run('ops@node.test', ['hostname']), /已停止/)
})

test('aborting one handshake waiter does not cancel a shared connection', async (t) => {
  const { service, clients } = await fixture(t)
  const abort = new AbortController()
  const cancelled = assert.rejects(service.run('ops@node.test', ['hostname'], { signal: abort.signal }), { name: 'AbortError' })
  const ready = service.run('ops@node.test', ['hostname'])
  abort.abort()
  await cancelled
  assert.equal(clients.length, 1)
  assert.equal(clients[0].destroyed, undefined)
  clients[0].ready()
  await ready
})


test('SSH2 stream startup failure reports no remote exit code', async (t) => {
  const { service, clients } = await fixture(t)
  const stream = service.stream('ops@node.test', ['hostname'])
  const failed = new Promise((resolve) => stream.once('error', resolve))
  const closed = new Promise((resolve) => stream.once('close', resolve))
  await Promise.resolve()
  assert.equal(clients[0].options.hostVerifier(Buffer.from('wrong key')), false)
  clients[0].emit('error', new Error('failure'))
  assert.match((await failed).message, /主机密钥校验失败/)
  assert.equal(await closed, null)
})


test('routes script upload through SFTP with exclusive writes and opt-in readback', async (t) => {
  const { service, clients, cliCalls } = await fixture(t)
  const calls = []
  const directory = '/opt/scripts'
  const files = [{ name: 'start.sh', body: '#!/bin/sh\n' }]
  const pending = service.upload('ops@node.test', { directory, files, verify: true })
  await Promise.resolve()
  clients[0].sftp = (callback) => callback(null, {
    lstat: (_path, done) => done(null, { isDirectory: () => true }),
    realpath: (path, done) => done(null, path),
    writeFile: (path, body, options, done) => { calls.push(['write', path, body, options.flag]); done() },
    readFile: (path, done) => { calls.push(['read', path]); done(null, Buffer.from(files[0].body)) },
    end: () => calls.push(['end']),
  })
  clients[0].ready()
  const result = await pending
  const sha256 = createHash('sha256').update(files[0].body).digest('hex')
  assert.deepEqual(result, { destination: directory, files: [{ name: 'start.sh', sha256 }] })
  assert.deepEqual(calls, [['write', '/opt/scripts/start.sh', files[0].body, 'wx'], ['read', '/opt/scripts/start.sh'], ['end']])
  calls.length = 0
  await service.upload('ops@node.test', { directory, files })
  assert.deepEqual(calls, [['write', '/opt/scripts/start.sh', files[0].body, 'wx'], ['end']])
  assert.equal(clients.length, 1)
  assert.equal(cliCalls(), 0)
  assert.equal((await service.upload('local-alias', { directory, files })).destination, directory)
  assert.equal(cliCalls(), 1)
})
