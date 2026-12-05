import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { readSshPassword, targetPasswordFile } from '../dsh/infrastructure/ssh/ssh-credentials.js'
import { createSshService } from '../dsh/infrastructure/ssh/ssh-service.js'
import { createSsh2Backend } from '../dsh/infrastructure/ssh/ssh2-backend.js'

const key = Buffer.concat([Buffer.from('\0\0\0\x0bssh-ed25519\0\0\0\x20'), Buffer.alloc(32, 1)])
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
    if (!this.options.hostVerifier || this.options.hostVerifier(key)) this.emit('ready')
    else this.emit('error', new Error('host verifier rejected key'))
  }
}

async function fixture(t, { getTargetPassword = () => null, ...options } = {}) {
  const clients = []
  const service = await createSshService({
    trust, configPath: null, knownHostsPath: null, available: async () => true, ...options,
    createBackend: () => createSsh2Backend({
      password: 'test-only',
      getTargetPassword,
      createClient: () => { const client = new Client(); clients.push(client); return client },
    }),
  })
  t.after(() => service.dispose())
  return { service, clients }
}

test('SSH2 operations reject missing or malformed trust without starting a connection', async (t) => {
  const { service, clients } = await fixture(t)
  await assert.rejects(service.run('unconfigured', ['hostname']), /可信指纹/)
  assert.throws(() => service.stream('unconfigured', 'hostname'), /可信指纹/)
  await assert.rejects(service.upload('unconfigured', {}), /可信指纹/)
  await assert.rejects(service.resolveTarget('unconfigured'), /可信指纹/)
  assert.equal(clients.length, 0)
  await assert.rejects(createSshService({ trust: '{', configPath: null }), /DSH_DEPLOY_SSH_TRUST/)
  await assert.rejects(createSshService({ trust: '{"node.test":{"allowUnverified":"true"}}', configPath: null }), /allowUnverified/)
  const empty = await createSshService({ trust: '{}', configPath: null, knownHostsPath: null })
  await assert.rejects(empty.run('unconfigured', ['hostname']), /可信指纹/)
  const missing = await createSshService({ trust, configPath: null, knownHostsPath: null, available: async () => false })
  await assert.rejects(missing.run('user@node.test', ['hostname']), /ssh2 不可用/)
})

test('configured direct targets use their own passwords and keep separate verified connections', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-ssh2-passwords-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const target = { hostname: '192.0.2.5', username: 'ops', port: 2222 }
  const passwordFor = (details) => targetPasswordFile(details, directory)
  const firstPasswordPath = passwordFor({ ...target, user: 'ops' })
  await mkdir(dirname(firstPasswordPath), { mode: 0o700 })
  await writeFile(firstPasswordPath, 'test-one', { mode: 0o600 })
  await writeFile(passwordFor({ ...target, port: 22, user: 'admin' }), 'test-two', { mode: 0o600 })
  const { service, clients } = await fixture(t, {
    trust: JSON.stringify({
      '192.0.2.5': { ...target, allowUnverified: true },
      other: { ...target, username: 'admin', port: 22, allowUnverified: true },
      pinned: { ...target, fingerprints: [pin], allowUnverified: true },
    }),
    getTargetPassword: (details) => readSshPassword(passwordFor(details)),
  })
  assert.deepEqual(await service.resolveTarget('ops@192.0.2.5'), {
    hostname: '192.0.2.5', user: 'ops', port: 2222, transport: 'ssh2',
  })
  const direct = service.run('ops@192.0.2.5', ['hostname'])
  const other = service.run('other', ['hostname'])
  const pinned = assert.rejects(service.run('pinned', ['hostname']), /主机密钥校验失败/)
  await Promise.resolve()
  assert.deepEqual(clients.map(({ options }) => [options.username, options.port, options.password]), [
    ['ops', 2222, 'test-one'], ['admin', 22, 'test-two'], ['ops', 2222, 'test-one'],
  ])
  for (const client of clients.slice(0, 2)) {
    assert.equal('hostVerifier' in client.options, false)
    client.ready()
  }
  assert.equal(clients[2].options.hostVerifier(Buffer.from('wrong key')), false)
  clients[2].emit('error', new Error('failure'))
  await Promise.all([direct, other, pinned])
})

test('configured aliases keep host, username, port and per-target trust', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-ssh2-trust-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const configPath = join(directory, 'ssh-trust.json')
  await writeFile(configPath, JSON.stringify({
    'NODE-A': { hostname: 'node.test', username: 'ops', port: 2222, fingerprints: [pin] },
    'node-b': { hostname: 'old.test', username: 'old', fingerprints: [pin] },
  }))
  const otherPin = 'SHA256:' + createHash('sha256').update('different host key').digest('base64').replace(/=+$/, '')
  const { service, clients } = await fixture(t, {
    configPath, trust: JSON.stringify({ 'node-b': { hostname: 'node.test', username: 'ops', port: 2222, fingerprints: [otherPin] } }),
  })
  assert.deepEqual(await service.resolveTarget('NODE-A'), { hostname: 'node.test', user: 'ops', port: 2222, transport: 'ssh2' })
  assert.equal((await service.resolveTarget('admin@node-b')).user, 'admin')
  const first = service.run('node-a', ['hostname'])
  await Promise.resolve()
  assert.equal(clients[0].options.host, 'node.test')
  assert.equal(clients[0].options.port, 2222)
  clients[0].ready()
  await first
  const other = assert.rejects(service.run('node-b', ['hostname']), /主机密钥校验失败/)
  await Promise.resolve()
  assert.equal(clients.length, 2)
  clients[1].ready()
  await other
})

test('reuses known_hosts keys for direct targets and configured endpoints', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-known-hosts-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const knownHostsPath = join(directory, 'known_hosts')
  const salt = Buffer.alloc(20, 2)
  const digest = createHmac('sha1', salt).update('[hidden.test]:2222').digest('base64')
  const publicKey = `ssh-ed25519 ${key.toString('base64')}`
  const otherKey = Buffer.from(key)
  otherKey[otherKey.length - 1] = 2
  const otherPin = `SHA256:${createHash('sha256').update(otherKey).digest('base64').replace(/=$/, '')}`
  await writeFile(knownHostsPath, [
    `NODE.test,192.0.2.5 ${publicKey} comment`,
    `|1|${salt.toString('base64')}|${digest} ${publicKey}`,
    `*.private.test,!excluded.private.test ${publicKey}`,
    `revoked.test ${publicKey}`,
    `@revoked revoked.?est ${publicKey}`,
    `@cert-authority cert.test ${publicKey}`,
    `malformed.test ssh-rsa ${key.toString('base64')}`,
  ].join('\r\n'))
  const { service, clients } = await fixture(t, {
    knownHostsPath,
    trust: JSON.stringify({
      alias: { hostname: 'hidden.test', username: 'ops', port: 2222 },
      pinned: { hostname: 'node.test', username: 'ops', fingerprints: [otherPin] },
      'revoked.test': { allowUnverified: true },
      'known-direct': { hostname: 'node.test', username: 'ops', allowUnverified: true },
    }),
  })
  for (const host of ['hidden.test', 'excluded.private.test', 'cert.test', 'malformed.test', 'unknown.test']) {
    await assert.rejects(service.run(`ops@${host}`, ['hostname']), /known_hosts/)
  }
  await assert.rejects(service.run('ops@revoked.test', ['hostname']), /主机密钥已撤销/)
  assert.equal(clients.length, 0)
  for (const host of ['192.0.2.5', 'worker.private.test']) {
    assert.equal((await service.resolveTarget(`ops@${host}`)).port, 22)
  }

  const direct = service.run('ops@NODE.test', ['hostname'])
  const known = service.run('known-direct', ['hostname'])
  const mapped = service.run('alias', ['hostname'])
  await Promise.resolve()
  assert.deepEqual(clients.map(({ options }) => [options.host, options.port, options.username]), [
    ['node.test', 22, 'ops'], ['hidden.test', 2222, 'ops'],
  ])
  assert.equal(typeof clients[0].options.hostVerifier, 'function')
  for (const client of clients) client.ready()
  await Promise.all([direct, known, mapped])

  const rejected = assert.rejects(service.run('pinned', ['hostname']), /主机密钥校验失败/)
  await Promise.resolve()
  assert.equal(clients.length, 3)
  clients[2].ready()
  await rejected
})

test('reuses concurrent handshakes with the configured port and never falls back on key mismatch', async (t) => {
  const { service, clients } = await fixture(t)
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

test('buffered commands and live stdout/stderr streams reuse one SSH2 connection', async (t) => {
  const { service, clients } = await fixture(t)
  const target = 'ops@node.test'
  const live = service.stream(target, ['tail', '-F', '/var/log/task.log'])
  const output = { stdout: '', stderr: '' }
  for (const name of ['stdout', 'stderr']) {
    live[name].setEncoding('utf8').on('data', (text) => { output[name] += text })
  }
  const closed = new Promise((resolve, reject) => {
    live.once('close', resolve)
    live.once('error', reject)
  })
  const buffered = service.run(target, ['hostname'])
  await Promise.resolve()
  assert.equal(clients.length, 1)
  const channels = new Map()
  clients[0].exec = (command, ready) => {
    const channel = new PassThrough()
    channel.stderr = new PassThrough()
    channel.end = () => {} // stdin is separate from stdout on an SSH exec channel.
    channel.close = () => channel.emit('close', null)
    channels.set(command, channel)
    ready(null, channel)
  }
  clients[0].ready()
  await new Promise((resolve) => setImmediate(resolve))
  const tail = channels.get('tail -F /var/log/task.log')
  tail.write('output before exit')
  tail.stderr.write('warning')
  assert.deepEqual(output, { stdout: 'output before exit', stderr: 'warning' })
  tail.emit('close', 0)
  const hostname = channels.get('hostname')
  const split = Buffer.from('昇腾')
  hostname.write(split.subarray(0, 1))
  hostname.write(split.subarray(1))
  hostname.emit('close', 0)
  assert.equal(await closed, 0)
  assert.equal(await buffered, '昇腾')
})

test('routes script upload through SFTP with exclusive writes and opt-in readback', async (t) => {
  const { service, clients } = await fixture(t)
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
})

test('SFTP transport accepts configuration bytes and closes channels opened after cancellation', async (t) => {
  const { service, clients } = await fixture(t)
  const target = 'ops@node.test'
  const directory = '/opt/config'
  const files = [{ name: 'server.json', body: new Uint8Array([123, 125]) }]
  const controller = new AbortController()
  const cancelled = service.upload(target, { directory, files }, { signal: controller.signal })
  await Promise.resolve()
  let callback
  clients[0].sftp = (open) => { callback = open }
  clients[0].ready()
  await new Promise((resolve) => setImmediate(resolve))
  controller.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  let ended = 0
  callback(null, { end() { ended++ } })
  assert.equal(ended, 1)
  clients[0].sftp = (open) => open(null, {
    lstat: (_path, done) => done(null, { isDirectory: () => true }),
    realpath: (path, done) => done(null, path),
    writeFile: (path, data, options, done) => {
      assert.equal(path, '/opt/config/server.json')
      assert.deepEqual(data, Buffer.from('{}'))
      assert.equal(options.flag, 'wx')
      done()
    },
    end() { ended++ },
  })
  await service.upload(target, { directory, files })
  assert.equal(ended, 2)
  assert.equal(clients.length, 1)
})
